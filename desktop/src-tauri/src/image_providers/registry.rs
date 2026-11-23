//! The built-in image providers: the one place outside a provider's own file that names concrete
//! providers.

use std::sync::Arc;

use super::{ImageProvider, mock::MockProvider};
use crate::{
    custom_agents::CustomAgents, harness::AgentCli, secrets::Secrets, settings::Settings,
    system_settings::Policy,
};

// Declared here rather than in `mod.rs`, so the generic layer does not name them.
#[path = "codex_cli.rs"]
mod codex_cli;
#[path = "custom_cli.rs"]
mod custom_cli;
#[path = "openai_api.rs"]
mod openai_api;

pub(crate) fn codex_executable() -> std::result::Result<std::path::PathBuf, String> {
    codex_cli::CodexCli::executable()
}

/// Set to offer the mock provider in a release build (end-to-end tests).
const MOCK_ENV: &str = "SLIDR_IMAGE_MOCK";

/// The providers the app offers, in display order: first the one that needs no key (ADR-004).
/// None is the default: the user chooses in the chat's setup or in Settings (ADR-140). The mock
/// is offered in debug builds, or in any build when `SLIDR_IMAGE_MOCK` is set.
///
/// `secrets` and `settings` are for the providers that are web APIs: the user's key, and the
/// options of the `images` section.
pub fn builtin(secrets: &Arc<Secrets>, settings: &Arc<Settings>) -> Vec<Arc<dyn ImageProvider>> {
    let mut providers: Vec<Arc<dyn ImageProvider>> = vec![
        Arc::new(codex_cli::CodexCli::new()),
        Arc::new(openai_api::OpenAiApi::new(
            Arc::clone(secrets),
            Arc::clone(settings),
        )),
    ];
    if cfg!(debug_assertions) || std::env::var_os(MOCK_ENV).is_some() {
        providers.push(Arc::new(MockProvider::builtin()));
    }
    providers
}

/// The providers of the agents of the organization's own that its settings offer for images too
/// (`images: true`, ADR-144), in their order: each runs its agent's CLI, from the folder of
/// `packages` for one that comes as a package of the library (ADR-130). None without settings.
pub fn custom(
    policy: Option<&Policy>,
    packages: &Arc<CustomAgents>,
    settings: &Arc<Settings>,
) -> Vec<Arc<dyn ImageProvider>> {
    policy
        .into_iter()
        .flat_map(|policy| &policy.agents.custom)
        .filter(|agent| agent.images)
        .map(|agent| {
            let cli = AgentCli::new(agent.clone(), Arc::clone(packages));
            Arc::new(custom_cli::CustomCliImages::new(cli, Arc::clone(settings)))
                as Arc<dyn ImageProvider>
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn an_agent_of_the_organization_makes_images_when_its_settings_say_so() -> std::io::Result<()> {
        let root = tempfile::tempdir()?;
        let settings = Arc::new(Settings::open(root.path().join("settings.json")));
        let packages = CustomAgents::new(std::path::PathBuf::new(), None);
        let policy = Policy::parse(&json!({
            "version": 1,
            "agents": {
                "custom": [
                    { "id": "chat", "name": "Chat", "command": "chat.exe" },
                    { "id": "acme", "name": "Acme", "command": "acme.exe", "images": true }
                ]
            }
        }));
        let providers = custom(policy.as_ref(), &packages, &settings);
        let descriptors: Vec<_> = providers.iter().map(|p| p.descriptor()).collect();
        assert_eq!(
            descriptors
                .iter()
                .map(|d| (d.id.as_str(), d.name.as_str(), d.harness.as_deref()))
                .collect::<Vec<_>>(),
            [("acme", "Acme", Some("acme"))]
        );
        assert!(custom(None, &packages, &settings).is_empty());
        Ok(())
    }
}
