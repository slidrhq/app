//! Images made by an agent of the organization's own (ADR-144): the image half of the custom agent
//! protocol (docs/custom-agent-cli.md §7), for an agent the organization's system settings offer
//! for images too (`images: true`). One `slidr image` process per image, as each of its turns is a
//! process of its own: the request on standard input, one result line on standard output, and the
//! image in an empty folder of the run's own, removed once the image is read, however the run
//! ended.
//!
//! ```text
//! <cli> slidr image     cwd: outputDir (empty)     stdin: the request, then end of file
//!                       stdout: {"type":"image","file":"image.png",...} or {"type":"error",...}
//! ```
//!
//! What it can do of images (edit, mask, quality, how many at once), its CLI says (`slidr
//! describe`, §5.1): asked before the provider is first listed or used ([`prepare`]), and asked
//! again so while its CLI is not installed, which costs nothing until it is; and whenever it is
//! probed, since its CLI may have been brought up to date since. Until it has answered, it is
//! taken to edit nothing, one image at a time. It is installed and signed
//! in as its agent is: the descriptor names the agent as its harness, as Codex's names Codex.
//!
//! [`prepare`]: ImageProvider::prepare

use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::ChildStderr,
    time::timeout,
};

use crate::{
    harness::{AgentCli, AgentError, AgentErrorKind},
    image_providers::{
        Aspect, Cancel, Capabilities, EditRequest, EditSupport, GenerateRequest, GeneratedImage,
        ImageError, ImageErrorKind, ImageProvider, ProviderDescriptor, ProviderState,
        ProviderStatus, Result,
    },
    settings::Settings,
};

/// How long an image may take, or the run is ended (§7.3).
const RUN_TIMEOUT: Duration = Duration::from_secs(240);
/// The longest prompt or instruction sent (§7.2).
const MAX_PROMPT_CHARS: usize = 8000;
/// The largest image taken (§7.3).
const MOST_BYTES: u64 = 20 * 1024 * 1024;
/// The most images a CLI may make at once (§5.1).
const MOST_PARALLEL: u64 = 8;
/// The quality asked for until the settings say otherwise, as for the OpenAI API.
const QUALITY: &str = "medium";
/// How long the rest of standard error is waited for once the process has ended.
const STDERR_GRACE: Duration = Duration::from_secs(2);
/// Standard error lines kept for the message of a run that failed without saying why (§4).
const STDERR_LINES: usize = 20;
/// Length of the CLI's own words in an error message, in characters.
const SAID_CHARS: usize = 400;

/// What its CLI said of images when it was last asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Known {
    /// Not asked yet in this run, or it could not answer: not installed, or failed.
    Unknown,
    /// It makes no images: `images` is null.
    NoImages,
    Images(Capabilities),
}

/// The capabilities `images` of a `slidr describe` answer names (§5.1); none when it makes no
/// images, or speaks another version of the protocol.
fn images_of(described: &Value) -> Known {
    if !AgentCli::speaks(described) {
        return Known::Unknown;
    }
    let images = &described["images"];
    if !images.is_object() {
        return Known::NoImages;
    }
    let edit = match images["edit"].as_str() {
        Some("regenerate") => EditSupport::Regenerate,
        Some("exact") => EditSupport::Exact,
        _ => EditSupport::None,
    };
    Known::Images(Capabilities {
        edit,
        // Only an exact edit can keep what is outside a mask.
        mask: edit == EditSupport::Exact && images["mask"] == true,
        // The app cuts the subject out itself (§5.1).
        transparent: false,
        max_parallel: images["maxParallel"]
            .as_u64()
            .map_or(1, |most| most.clamp(1, MOST_PARALLEL)) as u32,
        quality: images["quality"] == true,
    })
}

/// What a provider takes to be the case until its CLI says: no edit, one image at a time.
const UNKNOWN: Capabilities = Capabilities {
    edit: EditSupport::None,
    mask: false,
    transparent: false,
    max_parallel: 1,
    quality: false,
};

/// The part of the `images` settings section this provider reads.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Options {
    /// `low`, `medium`, `high` or `auto` (Settings → Media).
    quality: Option<String>,
}

impl Options {
    fn quality(&self) -> &str {
        match self.quality.as_deref() {
            Some(quality @ ("low" | "medium" | "high" | "auto")) => quality,
            _ => QUALITY,
        }
    }
}

/// The image provider of one agent of the organization's own.
pub struct CustomCliImages {
    cli: AgentCli,
    /// The `images` section of the settings, for the quality.
    settings: Arc<Settings>,
    known: Mutex<Known>,
    /// Whether [`ImageProvider::prepare`] is to ask the CLI what it is: until it has answered, or
    /// has failed otherwise than by not being installed.
    unasked: AtomicBool,
    /// One `slidr describe` of `prepare` at a time: those that wait for it go by its answer.
    asking: tokio::sync::Mutex<()>,
    timeout: Duration,
}

impl CustomCliImages {
    pub fn new(cli: AgentCli, settings: Arc<Settings>) -> Self {
        Self {
            cli,
            settings,
            known: Mutex::new(Known::Unknown),
            unasked: AtomicBool::new(true),
            asking: tokio::sync::Mutex::new(()),
            timeout: RUN_TIMEOUT,
        }
    }

    fn name(&self) -> &str {
        &self.cli.agent().name
    }

    fn known(&self) -> Known {
        *self.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Asks the CLI what it is, and keeps what it says of images. A CLI that cannot answer keeps
    /// what it said before.
    async fn describe(&self) -> std::result::Result<Value, AgentError> {
        let answer = self.cli.describe().await;
        match &answer {
            Ok(described) => {
                let known = images_of(described);
                if known != Known::Unknown {
                    *self.known.lock().unwrap_or_else(PoisonError::into_inner) = known;
                }
                self.unasked.store(false, Ordering::SeqCst);
            }
            // Not installed, it is asked again as it is listed: it may be by then.
            Err(error) if error.kind == AgentErrorKind::NotInstalled => {}
            Err(_) => self.unasked.store(false, Ordering::SeqCst),
        }
        answer
    }

    /// What the CLI can do of images, refused when it said it makes none.
    fn can(&self) -> Result<Capabilities> {
        match self.known() {
            Known::NoImages => Err(ImageError::new(
                ImageErrorKind::Unsupported,
                format!(
                    "{} offers no images. Choose another image provider in Settings, under Media.",
                    self.name()
                ),
            )),
            Known::Images(capabilities) => Ok(capabilities),
            Known::Unknown => Ok(UNKNOWN),
        }
    }

    /// The request's text, checked: at most [`MAX_PROMPT_CHARS`] characters.
    fn text(text: &str) -> Result<&str> {
        let text = text.trim();
        if text.chars().count() > MAX_PROMPT_CHARS {
            return Err(ImageError::invalid_input(format!(
                "the prompt must be at most {MAX_PROMPT_CHARS} characters"
            )));
        }
        Ok(text)
    }

    /// The fields every request has, the quality among them when the CLI reads it (§7.2).
    fn request(&self, operation: &str, aspect: Aspect, capabilities: Capabilities) -> Value {
        let mut request = json!({
            "protocol": AgentCli::PROTOCOL,
            "operation": operation,
            "aspect": aspect,
        });
        if capabilities.quality {
            request["quality"] = json!(self.settings.read::<Options>("images").quality());
        }
        request
    }

    /// One `slidr image`, from the start of its process to the picture in memory and nothing of
    /// it left behind.
    async fn run(&self, mut request: Value, mut cancel: Cancel) -> Result<GeneratedImage> {
        let mut command = self.cli.start("image").map_err(from_agent)?;
        let output = OutputDir::create().map_err(|error| {
            ImageError::io(format!("create a folder for {}", self.name()), &error)
        })?;
        request["outputDir"] = json!(output.0);
        let request = serde_json::to_vec(&request).map_err(ImageError::internal)?;
        command
            .current_dir(&output.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => ImageError::new(
                ImageErrorKind::NotInstalled,
                format!("{} is not installed on this computer.", self.name()),
            ),
            _ => ImageError::io(format!("start {}", self.name()), &error),
        })?;
        let (Some(mut stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(ImageError::internal("the CLI's pipes were not captured"));
        };
        let stderr = tokio::spawn(tail(stderr));
        let mut answer: Option<Value> = None;
        let ended = {
            let finish = async {
                // End of file: the CLI never waits for more (§4). A CLI that ends without reading
                // it says why on its standard output or error.
                if stdin.write_all(&request).await.is_ok() {
                    let _ = stdin.shutdown().await;
                }
                drop(stdin);
                let mut lines = BufReader::new(stdout).lines();
                loop {
                    match lines.next_line().await {
                        Ok(Some(line)) => {
                            // The result is the last line that is one (§7.3); anything else that
                            // is not one is ignored (§4).
                            if let Ok(value) = serde_json::from_str::<Value>(&line)
                                && matches!(value["type"].as_str(), Some("image" | "error"))
                            {
                                answer = Some(value);
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
                        Ok(None) | Err(_) => break,
                    }
                }
                child.wait().await
            };
            tokio::select! {
                status = finish => Ok(status),
                () = cancel.cancelled() => Err(ImageError::cancelled()),
                () = tokio::time::sleep(self.timeout) => Err(ImageError::new(
                    ImageErrorKind::Timeout,
                    format!(
                        "{} did not finish the image within {} seconds and was stopped",
                        self.name(),
                        self.timeout.as_secs()
                    ),
                )),
            }
        };
        if ended.is_err() {
            // Ends the process and waits for it to be gone: a run cancelled or hung leaves
            // nothing running by the time this call returns.
            let _ = child.kill().await;
        }
        let stderr = timeout(STDERR_GRACE, stderr)
            .await
            .ok()
            .and_then(|tail| tail.ok())
            .unwrap_or_default();
        let image = match ended {
            Err(stopped) => Err(stopped),
            Ok(Err(error)) => Err(ImageError::io(format!("wait for {}", self.name()), &error)),
            Ok(Ok(status)) => match answer {
                Some(error) if error["type"] == "error" => Err(self.failure(&error)),
                Some(image) if status.success() => self.read(&output.0, &image).await,
                _ if !status.success() => Err(ImageError::new(
                    ImageErrorKind::GenerationFailed,
                    format!(
                        "{} could not make the image: {}",
                        self.name(),
                        said(&self.cli.failed(&status, &stderr))
                    ),
                )),
                _ => Err(ImageError::new(
                    ImageErrorKind::GenerationFailed,
                    format!("{} finished without making an image.", self.name()),
                )),
            },
        };
        drop(output);
        image
    }

    /// The error a CLI reported (§7.5), in words that say whose it is.
    fn failure(&self, error: &Value) -> ImageError {
        let name = self.name();
        let message = said(error["message"].as_str().unwrap_or(""));
        let (kind, message) = match error["kind"].as_str() {
            Some("not_logged_in") => (
                ImageErrorKind::NotLoggedIn,
                format!(
                    "{name} is not signed in. The user signs in to it in Settings, under Media. It said: {message}"
                ),
            ),
            Some("quota") => (
                ImageErrorKind::Quota,
                format!("{name} reached a usage limit. It said: {message}"),
            ),
            Some("invalid_input") => (
                ImageErrorKind::InvalidInput,
                format!("{name} could not take the request: {message}"),
            ),
            Some("unsupported") => (
                ImageErrorKind::Unsupported,
                format!("{name} cannot do this: {message}"),
            ),
            _ => (
                ImageErrorKind::GenerationFailed,
                format!("{name} could not make the image: {message}"),
            ),
        };
        ImageError::new(kind, message)
    }

    /// The image a run says it made: a file of its folder, by a name and nothing else.
    async fn read(&self, folder: &Path, answer: &Value) -> Result<GeneratedImage> {
        let failed = |why: &str| {
            ImageError::new(
                ImageErrorKind::GenerationFailed,
                format!("{} made no usable image: {why}", self.name()),
            )
        };
        let name = answer["file"].as_str().unwrap_or("");
        let plain = !name.is_empty()
            && name != "."
            && name != ".."
            && !name.contains(['/', '\\', ':', '\0']);
        if !plain {
            return Err(failed("it named no file of its folder"));
        }
        let file = folder.join(name);
        // A file of the folder itself, not a link that leads out of it.
        let meta = tokio::fs::symlink_metadata(&file)
            .await
            .map_err(|_| failed("the file it named is not there"))?;
        if !meta.is_file() {
            return Err(failed("what it named is not a file"));
        }
        if meta.len() > MOST_BYTES {
            return Err(failed("the image is larger than 20 MB"));
        }
        let bytes = tokio::fs::read(&file)
            .await
            .map_err(|error| ImageError::io("read the image", &error))?;
        Ok(GeneratedImage { bytes })
    }
}

/// The app's kind of an error of the CLI's setup, as an image's.
fn from_agent(error: AgentError) -> ImageError {
    let kind = match error.kind {
        AgentErrorKind::NotInstalled => ImageErrorKind::NotInstalled,
        AgentErrorKind::NotLoggedIn => ImageErrorKind::NotLoggedIn,
        AgentErrorKind::Quota => ImageErrorKind::Quota,
        AgentErrorKind::InvalidInput => ImageErrorKind::InvalidInput,
        AgentErrorKind::Io => ImageErrorKind::Io,
        AgentErrorKind::Internal => ImageErrorKind::Internal,
        _ => ImageErrorKind::GenerationFailed,
    };
    ImageError::new(kind, error.message)
}

/// The CLI's own words, cut to a length a tool's result can carry.
fn said(text: &str) -> String {
    let text = text.trim();
    let mut said: String = text.chars().take(SAID_CHARS).collect();
    if said.len() < text.len() {
        said.push('…');
    }
    said
}

/// The shape of the five closest to an image's.
fn nearest(width: usize, height: usize) -> Aspect {
    let ratio = (width.max(1) as f64 / height.max(1) as f64).ln();
    [
        Aspect::Wide,
        Aspect::Landscape,
        Aspect::Square,
        Aspect::Portrait,
        Aspect::Tall,
    ]
    .into_iter()
    .min_by(|a, b| {
        let off = |aspect: &Aspect| {
            let (w, h) = aspect.ratio();
            (f64::from(w) / f64::from(h)).ln() - ratio
        };
        off(a).abs().total_cmp(&off(b).abs())
    })
    .unwrap_or(Aspect::Square)
}

#[async_trait]
impl ImageProvider for CustomCliImages {
    fn descriptor(&self) -> ProviderDescriptor {
        let agent = self.cli.agent();
        ProviderDescriptor {
            id: agent.id.clone(),
            name: agent.name.clone(),
            capabilities: match self.known() {
                Known::Images(capabilities) => capabilities,
                Known::Unknown | Known::NoImages => UNKNOWN,
            },
            key: None,
            // Installed and signed in as its agent is, by the same CLI.
            harness: Some(agent.id.clone()),
        }
    }

    async fn prepare(&self) {
        if !self.unasked.load(Ordering::SeqCst) {
            return;
        }
        let _asking = self.asking.lock().await;
        if self.unasked.load(Ordering::SeqCst) {
            let _ = self.describe().await;
        }
    }

    /// `slidr describe` and `slidr status`, as its agent's probe asks them.
    async fn probe(&self) -> ProviderStatus {
        let status = |state, version: Option<String>, account, detail| ProviderStatus {
            state,
            version,
            account,
            detail,
        };
        self.cli.keep_up_to_date();
        let described = match self.describe().await {
            Ok(described) => described,
            Err(error) => {
                let state = match error.kind {
                    AgentErrorKind::NotInstalled => ProviderState::NotInstalled,
                    _ => ProviderState::Unavailable,
                };
                return status(state, None, None, Some(error.message));
            }
        };
        let version = described["version"].as_str().map(str::to_owned);
        if !AgentCli::speaks(&described) {
            return status(
                ProviderState::Unavailable,
                version,
                None,
                Some(self.cli.unspoken()),
            );
        }
        if self.known() == Known::NoImages {
            return status(
                ProviderState::Unavailable,
                version,
                None,
                Some(format!("{} offers no images.", self.name())),
            );
        }
        match self.cli.status().await {
            Ok(answer) => {
                let text = |key: &str| answer[key].as_str().map(str::to_owned);
                let state = match answer["state"].as_str() {
                    Some("ready") => ProviderState::Ready,
                    Some("not_logged_in") => ProviderState::NotLoggedIn,
                    _ => ProviderState::Unavailable,
                };
                status(state, version, text("account"), text("detail"))
            }
            Err(error) => status(
                ProviderState::Unavailable,
                version,
                None,
                Some(error.message),
            ),
        }
    }

    async fn generate(&self, request: &GenerateRequest, cancel: Cancel) -> Result<GeneratedImage> {
        self.prepare().await;
        let capabilities = self.can()?;
        let prompt = Self::text(&request.prompt)?;
        let mut sent = self.request("generate", request.aspect, capabilities);
        sent["prompt"] = json!(prompt);
        self.run(sent, cancel).await
    }

    async fn edit(&self, request: &EditRequest, cancel: Cancel) -> Result<GeneratedImage> {
        self.prepare().await;
        let capabilities = self.can()?;
        if capabilities.edit == EditSupport::None {
            return Err(ImageError::new(
                ImageErrorKind::Unsupported,
                format!("{} cannot edit images", self.name()),
            ));
        }
        let instruction = Self::text(&request.instruction)?;
        // The source keeps its shape; the CLI is told which of the five it is closest to.
        let source = request.source.clone();
        let aspect = tokio::task::spawn_blocking(move || imagesize::size(&source))
            .await
            .ok()
            .and_then(|size| size.ok())
            .map_or(Aspect::Square, |size| nearest(size.width, size.height));
        let mut sent = self.request("edit", aspect, capabilities);
        sent["instruction"] = json!(instruction);
        sent["source"] = json!(request.source);
        if capabilities.mask
            && let Some(mask) = &request.mask
        {
            sent["mask"] = json!(mask);
        }
        self.run(sent, cancel).await
    }
}

/// The empty folder a run writes its image to, and works in. Removed with it.
struct OutputDir(PathBuf);

impl OutputDir {
    fn create() -> io::Result<Self> {
        let name = format!("slidr-image-{}", uuid::Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for OutputDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The last lines of standard error, for the message of a run that failed without saying why.
async fn tail(stderr: ChildStderr) -> String {
    let mut last = VecDeque::with_capacity(STDERR_LINES);
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if last.len() == STDERR_LINES {
            last.pop_front();
        }
        last.push_back(line);
    }
    Vec::from(last).join("\n")
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, fs};

    use super::*;
    use crate::{custom_agents::CustomAgents, system_settings::CustomAgent};

    type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;
    type TestResultOf<T> = std::result::Result<T, Box<dyn std::error::Error>>;

    /// The protocol's stand-in, which the agent harness's tests run too.
    const FAKE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/harness/custom_cli/fake-cli.mjs"
    );

    /// What the stand-in says of images: it redraws, takes a quality, and makes three at once.
    const REDRAWS: &str = r#"{"edit":"regenerate","mask":true,"quality":true,"maxParallel":3}"#;

    /// The stand-in, run by Node.js as an organization registers a Node.js CLI, with what it
    /// records in `store`; `images` is what it says of images.
    fn agent(store: &Path, state: &str, images: Option<&str>) -> CustomAgent {
        let mut env = BTreeMap::from([
            ("ACME_REGION".into(), "eu-test".into()),
            ("FAKE_STORE".into(), store.to_string_lossy().into_owned()),
            ("FAKE_STATE".into(), state.into()),
        ]);
        if let Some(images) = images {
            env.insert("FAKE_IMAGES".into(), images.into());
        }
        CustomAgent {
            id: "acme".into(),
            name: "Acme Agent".into(),
            glyph: None,
            tone: None,
            command: "node".into(),
            args: vec![FAKE.into()],
            env,
            install: None,
            images: true,
        }
    }

    struct Bench {
        store: tempfile::TempDir,
        settings: Arc<Settings>,
    }

    fn bench() -> TestResultOf<Bench> {
        let store = tempfile::tempdir()?;
        let settings = Arc::new(Settings::open(store.path().join("settings.json")));
        Ok(Bench { store, settings })
    }

    impl Bench {
        fn provider(&self, state: &str, images: Option<&str>) -> CustomCliImages {
            self.of(agent(self.store.path(), state, images))
        }

        fn of(&self, agent: CustomAgent) -> CustomCliImages {
            let cli = AgentCli::new(agent, CustomAgents::new(PathBuf::new(), None));
            CustomCliImages::new(cli, Arc::clone(&self.settings))
        }

        /// What the stand-in was given for its last image.
        fn given(&self) -> TestResultOf<Value> {
            Ok(serde_json::from_slice(&fs::read(
                self.store.path().join("image.json"),
            )?)?)
        }
    }

    fn wide(prompt: &str) -> GenerateRequest {
        GenerateRequest {
            prompt: prompt.into(),
            aspect: Aspect::Wide,
        }
    }

    fn size(image: &GeneratedImage) -> TestResultOf<(usize, usize)> {
        let size = imagesize::blob_size(&image.bytes)?;
        Ok((size.width, size.height))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_cli_says_what_it_makes_and_signs_in_as_its_agent() -> TestResult {
        let bench = bench()?;
        let provider = bench.provider("ready", Some(REDRAWS));
        let descriptor = provider.descriptor();
        assert_eq!(
            (descriptor.id.as_str(), descriptor.name.as_str()),
            ("acme", "Acme Agent")
        );
        // Installed and signed in through its agent's entry, as Codex is.
        assert_eq!(descriptor.harness.as_deref(), Some("acme"));
        assert_eq!(descriptor.key, None);
        // Until its CLI says, it edits nothing, one image at a time.
        assert_eq!(descriptor.capabilities, UNKNOWN);

        provider.prepare().await;
        let capabilities = provider.descriptor().capabilities;
        assert_eq!(capabilities.edit, EditSupport::Regenerate);
        assert_eq!(capabilities.max_parallel, 3);
        assert!(capabilities.quality && !capabilities.transparent);
        // A mask is only for an exact edit.
        assert!(!capabilities.mask);

        let status = provider.probe().await;
        assert_eq!(status.state, ProviderState::Ready, "{:?}", status.detail);
        assert_eq!(status.version.as_deref(), Some("0.4.2"));
        assert_eq!(status.account.as_deref(), Some("Acme Pro"));

        let signed_out = bench.provider("not_logged_in", Some(REDRAWS));
        assert_eq!(signed_out.probe().await.state, ProviderState::NotLoggedIn);

        // What a CLI says it can do, as far as it holds.
        let Known::Images(exact) = images_of(&json!({
            "protocol": [1],
            "images": { "edit": "exact", "mask": true, "maxParallel": 40 }
        })) else {
            return Err("no images".into());
        };
        assert!(exact.mask && !exact.quality);
        assert_eq!((exact.edit, exact.max_parallel), (EditSupport::Exact, 8));
        assert_eq!(
            images_of(&json!({ "protocol": [1], "images": null })),
            Known::NoImages
        );
        assert_eq!(
            images_of(&json!({ "protocol": [2], "images": {} })),
            Known::Unknown
        );
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_image_is_one_process_with_the_request_on_its_input() -> TestResult {
        let bench = bench()?;
        bench
            .settings
            .write("images", json!({ "quality": "high" }))?;
        let provider = bench.provider("ready", Some(REDRAWS));
        let (_job, cancel) = Cancel::new();
        let prompt = "A rooftop solar array at dawn, עם שמש נמוכה";
        let image = provider.generate(&wide(prompt), cancel).await?;
        assert_eq!(size(&image)?, (1600, 900));

        let given = bench.given()?;
        let request = &given["request"];
        assert_eq!(request["protocol"], 1);
        assert_eq!(request["operation"], "generate");
        assert_eq!(request["prompt"], prompt);
        assert_eq!(request["aspect"], "16:9");
        assert_eq!(request["quality"], "high");
        // It ran in its output folder, empty, which is gone now.
        let folder = request["outputDir"].as_str().ok_or("no outputDir")?;
        assert_eq!(
            given["cwd"].as_str().map(PathBuf::from),
            Some(PathBuf::from(folder))
        );
        assert_eq!(given["files"], json!([]));
        assert!(!Path::new(folder).exists());
        // The protocol's arguments, its environment, and no token of the agent's tools.
        assert_eq!(given["argv"], json!(["slidr", "image"]));
        assert_eq!(given["protocol"], "1");
        assert_eq!(given["region"], "eu-test");
        assert_eq!(given["token"], Value::Null);

        // An edit keeps the shape of its source, and is told which it is.
        let source = bench.store.path().join("source.png");
        fs::write(&source, crate::assets::tiny_png(800, 600))?;
        let (_job, cancel) = Cancel::new();
        let edit = EditRequest {
            source: source.clone(),
            mask: Some(source.clone()),
            instruction: "make it night".into(),
        };
        let image = provider.edit(&edit, cancel).await?;
        assert_eq!(size(&image)?, (1600, 1200));
        let given = bench.given()?;
        let request = &given["request"];
        assert_eq!(request["operation"], "edit");
        assert_eq!(request["instruction"], "make it night");
        assert_eq!(request["aspect"], "4:3");
        assert_eq!(request["source"].as_str().map(PathBuf::from), Some(source));
        // It takes no mask: none is sent.
        assert_eq!(request.get("mask"), None);
        assert_eq!(request.get("prompt"), None);

        // A CLI that reads no quality is sent none, and one that does not edit is not asked to.
        let plain = bench.provider("ready", Some(r#"{"edit":"none"}"#));
        let (_job, cancel) = Cancel::new();
        plain.generate(&wide("a red barn"), cancel.clone()).await?;
        assert_eq!(bench.given()?["request"].get("quality"), None);
        let refused = plain.edit(&edit, cancel).await;
        assert_eq!(
            refused.err().map(|error| error.kind),
            Some(ImageErrorKind::Unsupported)
        );
        Ok(())
    }

    /// The error of a run that was to make no image.
    async fn failed(provider: &CustomCliImages, prompt: &str) -> TestResultOf<ImageError> {
        let (_job, cancel) = Cancel::new();
        match provider.generate(&wide(prompt), cancel).await {
            Ok(_) => Err(format!("{prompt}: an image was made").into()),
            Err(error) => Ok(error),
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_a_run_reports_comes_back_as_a_typed_error() -> TestResult {
        let bench = bench()?;
        let provider = bench.provider("ready", Some(REDRAWS));
        let refused = failed(&provider, "refuse").await?;
        assert_eq!(refused.kind, ImageErrorKind::GenerationFailed);
        assert!(
            refused
                .message
                .starts_with("Acme Agent could not make the image:")
                && refused.message.contains("content policy"),
            "{}",
            refused.message
        );
        let crashed = failed(&provider, "crash").await?;
        assert_eq!(crashed.kind, ImageErrorKind::GenerationFailed);
        assert!(
            crashed.message.contains("the image model went away"),
            "{}",
            crashed.message
        );
        let nothing = failed(&provider, "nothing").await?;
        assert!(
            nothing.message.contains("finished without making an image"),
            "{}",
            nothing.message
        );
        // A file outside its folder is not taken, whatever it names.
        let escaped = failed(&provider, "escape").await?;
        assert_eq!(escaped.kind, ImageErrorKind::GenerationFailed);
        assert!(
            escaped.message.contains("named no file of its folder"),
            "{}",
            escaped.message
        );
        let signed_out = bench.provider("not_logged_in", Some(REDRAWS));
        assert_eq!(
            failed(&signed_out, "a red barn").await?.kind,
            ImageErrorKind::NotLoggedIn
        );
        // Before any process: a prompt longer than the protocol takes.
        assert_eq!(
            failed(&provider, &"x".repeat(MAX_PROMPT_CHARS + 1))
                .await?
                .kind,
            ImageErrorKind::InvalidInput
        );

        // A CLI that offers no images says so, and is not run for one.
        let none = bench.provider("ready", None);
        let status = none.probe().await;
        assert_eq!(status.state, ProviderState::Unavailable);
        assert_eq!(
            status.detail.as_deref(),
            Some("Acme Agent offers no images.")
        );
        assert_eq!(
            failed(&none, "a red barn").await?.kind,
            ImageErrorKind::Unsupported
        );

        // One that is not there is not installed.
        let mut missing = agent(bench.store.path(), "ready", Some(REDRAWS));
        missing.command = "C:\\Nowhere\\acme-agent-that-is-not-there.exe".into();
        let missing = bench.of(missing);
        assert_eq!(missing.probe().await.state, ProviderState::NotInstalled);
        assert_eq!(
            failed(&missing, "a red barn").await?.kind,
            ImageErrorKind::NotInstalled
        );
        Ok(())
    }

    /// Whether the stand-in's `hang` run is still alive: it appends to a file while it is.
    async fn still_beating(store: &Path) -> bool {
        let beat = store.join("image.beat");
        let size = || fs::metadata(&beat).map(|meta| meta.len()).unwrap_or(0);
        let before = size();
        tokio::time::sleep(Duration::from_millis(400)).await;
        size() > before
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_run_cancelled_or_too_long_is_ended_and_leaves_nothing() -> TestResult {
        let bench = bench()?;
        let provider = Arc::new(bench.provider("ready", Some(REDRAWS)));
        let (job, cancel) = Cancel::new();
        let run = tokio::spawn({
            let provider = Arc::clone(&provider);
            async move { provider.generate(&wide("hang"), cancel).await }
        });
        let mut started = false;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if still_beating(bench.store.path()).await {
                started = true;
                break;
            }
        }
        assert!(started, "the stand-in never started");
        job.send_replace(true);
        assert_eq!(
            run.await?.err().map(|error| error.kind),
            Some(ImageErrorKind::Cancelled)
        );
        // The call returned once the process was gone, and its folder with it.
        assert!(!still_beating(bench.store.path()).await);
        let folder = bench.given()?["request"]["outputDir"]
            .as_str()
            .map(PathBuf::from)
            .ok_or("no outputDir")?;
        assert!(!folder.exists());

        let mut hurried = bench.provider("ready", Some(REDRAWS));
        hurried.timeout = Duration::from_secs(3);
        let error = failed(&hurried, "hang").await?;
        assert_eq!(error.kind, ImageErrorKind::Timeout);
        assert!(
            error.message.contains("within 3 seconds"),
            "{}",
            error.message
        );
        assert!(!still_beating(bench.store.path()).await);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_cli_is_asked_once_and_again_while_it_is_not_installed() -> TestResult {
        let bench = bench()?;
        let asked = || {
            fs::read(bench.store.path().join("describes.log"))
                .map(|log| log.len())
                .unwrap_or(0)
        };
        let provider = bench.provider("ready", Some(REDRAWS));
        // However many images of a job ask at once, the CLI is asked once.
        tokio::join!(provider.prepare(), provider.prepare(), provider.prepare());
        provider.prepare().await;
        assert_eq!(asked(), 1);
        assert_eq!(provider.descriptor().capabilities.max_parallel, 3);
        // A probe asks again.
        provider.probe().await;
        assert_eq!(asked(), 2);

        // Not installed, it is asked again as it is listed, until it is.
        let mut missing = agent(bench.store.path(), "ready", Some(REDRAWS));
        missing.command = "C:\\Nowhere\\acme-agent-that-is-not-there.exe".into();
        let missing = bench.of(missing);
        missing.prepare().await;
        assert!(missing.unasked.load(Ordering::SeqCst));
        assert_eq!(missing.descriptor().capabilities, UNKNOWN);
        // One that failed otherwise is left to its probes.
        let broken = bench.provider("ready", Some("not json"));
        broken.prepare().await;
        assert!(!broken.unasked.load(Ordering::SeqCst));
        assert_eq!(broken.descriptor().capabilities, UNKNOWN);
        Ok(())
    }

    #[test]
    fn an_edit_is_told_the_shape_nearest_its_source() {
        assert_eq!(nearest(1672, 941), Aspect::Wide);
        assert_eq!(nearest(1024, 768), Aspect::Landscape);
        assert_eq!(nearest(1000, 1100), Aspect::Square);
        assert_eq!(nearest(768, 1024), Aspect::Portrait);
        assert_eq!(nearest(1080, 1920), Aspect::Tall);
        assert_eq!(nearest(0, 0), Aspect::Square);
    }
}
