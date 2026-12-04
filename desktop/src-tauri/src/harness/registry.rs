//! The built-in harnesses: the one place outside an adapter's own file that names concrete
//! adapters; and the agents of the organization's own, which its system settings name (AGT-04,
//! ADR-117).

use std::sync::Arc;

use super::{AgentHarness, mock::MockHarness};
use crate::{custom_agents::CustomAgents, system_settings::Policy};

// Declared here rather than in `mod.rs`, so the generic layer does not name it.
#[path = "claude_code.rs"]
mod claude_code;
#[path = "custom_cli.rs"]
mod custom_cli;
#[path = "one_shot.rs"]
pub(super) mod one_shot;

/// How the CLI of an agent of the organization's own is started, for what else runs it: its
/// image provider (ADR-144).
pub(crate) use custom_cli::AgentCli;

/// Set to offer the scripted mock harness in a release build (end-to-end tests).
const MOCK_ENV: &str = "SLIDR_AGENT_MOCK";

/// The harnesses the app offers, in display order. The mock is offered in debug builds, or in
/// any build when `SLIDR_AGENT_MOCK` is set.
pub fn builtin() -> Vec<Arc<dyn AgentHarness>> {
    let mut harnesses: Vec<Arc<dyn AgentHarness>> =
        vec![Arc::new(claude_code::ClaudeCodeHarness::new())];
    harnesses.push(Arc::new(one_shot::OneShotHarness::codex()));
    harnesses.push(Arc::new(one_shot::OneShotHarness::copilot()));
    harnesses.push(Arc::new(one_shot::OneShotHarness::gemini()));
    harnesses.push(Arc::new(one_shot::OneShotHarness::grok()));
    if cfg!(debug_assertions) || std::env::var_os(MOCK_ENV).is_some() {
        harnesses.push(Arc::new(MockHarness::builtin()));
    }
    harnesses
}

/// The harnesses the organization's settings offer: the built-in ones and its own agents, after
/// them, those it offers alone, its default first. Without settings, the built-in ones. The mock
/// is offered whatever they say, as it is for the tests alone. An agent of its own that comes as a
/// package of its library is installed into the folders of `packages` (ADR-130).
pub fn offered(
    policy: Option<&Policy>,
    packages: &Arc<CustomAgents>,
) -> Vec<Arc<dyn AgentHarness>> {
    let harnesses = every(policy, packages);
    let Some(policy) = policy else {
        return harnesses;
    };
    policy.agents.offer.arrange(
        harnesses,
        |harness| harness.descriptor().id,
        |harness| harness.descriptor().id == "mock",
    )
}

/// The harnesses whose CLI an image provider offered runs (`needed`, by their ids) that the
/// organization does not offer as agents (ADR-144): set up for that provider, its CLI installed
/// and signed in, and offered for nothing else. An agent of its own may be offered for images
/// alone.
pub fn supporting(
    policy: Option<&Policy>,
    packages: &Arc<CustomAgents>,
    needed: &[String],
) -> Vec<Arc<dyn AgentHarness>> {
    let offered: Vec<String> = offered(policy, packages)
        .iter()
        .map(|harness| harness.descriptor().id)
        .collect();
    every(policy, packages)
        .into_iter()
        .filter(|harness| {
            let id = harness.descriptor().id;
            needed.contains(&id) && !offered.contains(&id)
        })
        .collect()
}

/// The built-in harnesses, and after them the organization's own agents, whatever it offers.
fn every(policy: Option<&Policy>, packages: &Arc<CustomAgents>) -> Vec<Arc<dyn AgentHarness>> {
    let mut harnesses = builtin();
    harnesses.extend(policy.into_iter().flat_map(|policy| {
        policy.agents.custom.iter().map(|agent| {
            Arc::new(custom_cli::CustomCliHarness::new(
                agent.clone(),
                Arc::clone(packages),
            )) as Arc<dyn AgentHarness>
        })
    }));
    harnesses
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn offered(policy: Option<&Policy>) -> Vec<Arc<dyn AgentHarness>> {
        super::offered(policy, &CustomAgents::new(std::path::PathBuf::new(), None))
    }

    fn ids(harnesses: &[Arc<dyn AgentHarness>]) -> Vec<String> {
        harnesses
            .iter()
            .map(|harness| harness.descriptor().id)
            .filter(|id| id != "mock")
            .collect()
    }

    #[test]
    fn the_organization_offers_its_agents_and_its_default_first() {
        assert_eq!(
            ids(&offered(None)),
            [
                "claude-code",
                "codex-cli",
                "copilot-cli",
                "gemini-cli",
                "grok-cli"
            ]
        );
        let policy = Policy::parse(&json!({
            "version": 1,
            "agents": {
                "offered": ["codex-cli", "acme", "claude-code"],
                "default": "acme",
                "custom": [{ "id": "acme", "name": "Acme", "command": "acme.exe" }]
            }
        }));
        assert_eq!(
            ids(&offered(policy.as_ref())),
            ["acme", "claude-code", "codex-cli"]
        );
        let named = offered(policy.as_ref());
        let acme = named
            .iter()
            .find(|harness| harness.descriptor().id == "acme");
        assert_eq!(
            acme.map(|harness| harness.descriptor().name).as_deref(),
            Some("Acme")
        );
        // None offered: all of them, its own after the app's.
        let every = Policy::parse(&json!({
            "version": 1,
            "agents": { "custom": [{ "id": "acme", "name": "Acme", "command": "acme.exe" }] }
        }));
        assert_eq!(
            ids(&offered(every.as_ref())).last().map(String::as_str),
            Some("acme")
        );
    }

    #[test]
    fn an_agent_offered_for_images_alone_is_set_up_for_them() {
        let packages = CustomAgents::new(std::path::PathBuf::new(), None);
        let policy = Policy::parse(&json!({
            "version": 1,
            "agents": {
                "offered": ["claude-code"],
                "custom": [
                    { "id": "acme", "name": "Acme", "command": "acme.exe", "images": true },
                    { "id": "chat", "name": "Chat", "command": "chat.exe" }
                ]
            }
        }));
        let needed = [
            "acme".to_owned(),
            "codex-cli".to_owned(),
            "claude-code".to_owned(),
        ];
        // Those an image provider runs and that are not offered as agents: not Claude, which is.
        assert_eq!(
            ids(&supporting(policy.as_ref(), &packages, &needed)),
            ["codex-cli", "acme"]
        );
        // None is needed: none is set up besides the agents.
        assert!(supporting(policy.as_ref(), &packages, &[]).is_empty());
        // Without settings every one is offered as an agent already.
        assert!(supporting(None, &packages, &needed).is_empty());
    }
}
