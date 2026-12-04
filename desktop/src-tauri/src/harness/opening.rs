//! Opens a file of a chat in the program the system opens its kind with (CHT-U05, ADR-143), from
//! a copy in the temporary folder: what the user changes in it is not what the agent reads, and
//! the lock file an editor puts beside a file it opens stays out of the conversation's folder.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use sha2::{Digest, Sha256};

use super::{AgentError, Result, manager::attachment_name};

/// The kinds of file a chat message takes (`ATTACHABLE` in `desktop/src/ai/attachments.ts`, its
/// pictures by name), by extension. No other file is handed to the system, whatever reached a
/// conversation's folder: the program that opens a kind of file is the system's choice.
const OPENABLE: &[&str] = &[
    "pdf", "md", "txt", "docx", "pptx", "xlsx", "html", "htm", "csv", "json", "png", "jpg", "jpeg",
    "jfif", "gif", "webp", "svg", "bmp", "avif", "ico", "tif", "tiff", "heic", "heif",
];

/// The folder of the copies, in the system's temporary folder.
const FOLDER: &str = "slidr-chat-files";

/// How long a copy is kept after it was made: the program it was opened in has read it by then.
const KEPT: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Puts a copy of the file `name` with `bytes` under `temp`, to open, and returns its path. A
/// kind of file a message does not take is refused.
pub fn copy(temp: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf> {
    let name = attachment_name(name);
    let openable = name
        .rsplit_once('.')
        .is_some_and(|(_, extension)| OPENABLE.contains(&extension.to_lowercase().as_str()));
    if !openable {
        return Err(AgentError::invalid_input(format!(
            "{name:?} is not a kind of file the chat opens"
        )));
    }
    let root = temp.join(FOLDER);
    forget_old(&root, SystemTime::now());
    // A folder for each content: the same file opened again is the same copy, and two files of
    // one name do not take each other's place.
    let digest = format!("{:x}", Sha256::digest(bytes));
    let dir = root.join(&digest[..16]);
    fs::create_dir_all(&dir)
        .map_err(|e| AgentError::io("create the folder of files to open", &e))?;
    let path = dir.join(&name);
    if !fs::read(&path).is_ok_and(|existing| existing == bytes)
        && let Err(error) = fs::write(&path, bytes)
    {
        // A copy the user changed and still has open is locked: it is opened as it is.
        if !path.is_file() {
            return Err(AgentError::io("write the file to open", &error));
        }
    }
    Ok(path)
}

/// Removes the copies older than `KEPT`. One still open in its program cannot go, and stays.
fn forget_old(root: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age > KEPT));
        if old {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::AgentErrorKind;

    type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn a_file_is_copied_once_under_its_name_and_its_content() -> TestResult {
        let temp = tempfile::tempdir()?;
        let first = copy(temp.path(), "C:\\Users\\me\\תדריך.DOCX", b"brief")?;
        assert_eq!(
            first.file_name().and_then(|n| n.to_str()),
            Some("תדריך.DOCX")
        );
        assert_eq!(fs::read(&first)?, b"brief");
        assert!(first.starts_with(temp.path().join(FOLDER)));
        // The same file again is the same copy; another file of the same name is another.
        assert_eq!(copy(temp.path(), "תדריך.DOCX", b"brief")?, first);
        let other = copy(temp.path(), "תדריך.DOCX", b"another brief")?;
        assert_ne!(other, first);
        assert_eq!(fs::read(&first)?, b"brief");
        // A copy the user changed is put back as the file was sent.
        fs::write(&first, b"changed")?;
        assert_eq!(copy(temp.path(), "תדריך.DOCX", b"brief")?, first);
        assert_eq!(fs::read(&first)?, b"brief");
        Ok(())
    }

    #[test]
    fn only_the_kinds_of_file_a_message_takes_are_opened() -> TestResult {
        let temp = tempfile::tempdir()?;
        for name in [
            "setup.exe",
            "run.bat",
            "macro.docm",
            "link.lnk",
            "no-extension",
            "..exe",
        ] {
            assert_eq!(
                copy(temp.path(), name, b"x").err().map(|e| e.kind),
                Some(AgentErrorKind::InvalidInput),
                "{name}"
            );
        }
        // A name cannot carry the copy out of its folder.
        let path = copy(temp.path(), "../../escape.pdf", b"x")?;
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some("escape.pdf")
        );
        assert!(path.starts_with(temp.path().join(FOLDER)));
        Ok(())
    }

    #[test]
    fn copies_older_than_a_week_go() -> TestResult {
        let temp = tempfile::tempdir()?;
        let old = copy(temp.path(), "old.pdf", b"old")?;
        let new = copy(temp.path(), "new.pdf", b"new")?;
        let root = temp.path().join(FOLDER);
        forget_old(&root, SystemTime::now() + KEPT + Duration::from_secs(60));
        assert!(!old.exists() && !new.exists());
        let kept = copy(temp.path(), "kept.pdf", b"kept")?;
        forget_old(&root, SystemTime::now());
        assert!(kept.exists());
        Ok(())
    }
}
