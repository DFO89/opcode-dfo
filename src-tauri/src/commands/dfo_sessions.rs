//! DFO fork additions for the chat list:
//!
//! * Chat titles that follow renames made in Claude Code.
//! * Safe, permanent deletion of a chat (session) from `~/.claude/projects`.
//!
//! How Claude Code 2.1.x stores titles inside a session `.jsonl` file (one
//! JSON object per line, discriminated by the top-level `type` field):
//!
//! * `{"type":"custom-title","customTitle":...,"sessionId":...}` is written
//!   when the user renames a chat (`/rename`). A matching
//!   `{"type":"agent-name","agentName":...}` line is written alongside it.
//! * `{"type":"ai-title","aiTitle":...,"sessionId":...}` is the title Claude
//!   Code generates automatically.
//! * `{"type":"summary","summary":...}` is the legacy (pre 2.x) summary line.
//!
//! These lines are appended (and re-appended) near the end of the file, so the
//! last occurrence is the most recent one and the file tail is enough to find
//! them, which is also how Claude Code itself reads them.

use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use crate::process::ProcessRegistryState;

/// Bytes read from the end of a session file when looking for titles.
/// Real files keep their title lines within the last ~32 KB.
const TITLE_TAIL_BYTES: u64 = 512 * 1024;

/// Title lines are tiny; anything longer is a message and is never parsed.
const MAX_TITLE_LINE_BYTES: usize = 64 * 1024;

/// Titles longer than this are cut (they are display strings only).
const MAX_TITLE_CHARS: usize = 200;

type TitleCacheMap = HashMap<PathBuf, (u64, Option<SystemTime>, Option<String>)>;

fn title_cache() -> &'static Mutex<TitleCacheMap> {
    static CACHE: OnceLock<Mutex<TitleCacheMap>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Titles found while scanning a file, in file order (later lines win).
#[derive(Default)]
struct TitleScan {
    custom: Option<String>,
    ai: Option<String>,
    summary: Option<String>,
}

impl TitleScan {
    fn feed_line(&mut self, line: &str) {
        // Cheap substring gates first, so ordinary message lines are never parsed.
        let maybe_custom = line.contains("\"custom-title\"");
        let maybe_ai = line.contains("\"ai-title\"");
        let maybe_summary = line.contains("\"summary\"");
        if !(maybe_custom || maybe_ai || maybe_summary) {
            return;
        }

        let value: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return,
        };
        let entry_type = value.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let (slot, key) = match entry_type {
            "custom-title" => (&mut self.custom, "customTitle"),
            "ai-title" => (&mut self.ai, "aiTitle"),
            "summary" => (&mut self.summary, "summary"),
            _ => return,
        };
        if let Some(title) = value.get(key).and_then(|t| t.as_str()).and_then(clean_title) {
            *slot = Some(title);
        }
    }

    /// Preference: user-set title, then AI title, then legacy summary.
    fn best(self) -> Option<String> {
        self.custom.or(self.ai).or(self.summary)
    }
}

/// Collapses whitespace and trims a title; `None` when nothing is left.
fn clean_title(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() > MAX_TITLE_CHARS {
        let cut: String = collapsed.chars().take(MAX_TITLE_CHARS).collect();
        return Some(format!("{}...", cut.trim_end()));
    }
    Some(collapsed)
}

/// Returns the best title of a session file. The tail is read first; when it
/// holds no rename or AI title, the whole file is read, so a title written
/// long ago (and never re-appended) still counts.
fn scan_session_title(path: &Path) -> Option<String> {
    let (tail, started_mid_file) = scan_titles_from(path, Some(TITLE_TAIL_BYTES))?;
    if tail.custom.is_some() || tail.ai.is_some() || !started_mid_file {
        return tail.best();
    }
    let (full, _) = scan_titles_from(path, None)?;
    full.best()
}

/// `true` when the chat has a rename or an AI title anywhere in its file.
pub(crate) fn session_has_name(path: &Path) -> bool {
    match scan_titles_from(path, None) {
        Some((scan, _)) => scan.custom.is_some() || scan.ai.is_some(),
        None => false,
    }
}

/// Scans the last `tail_bytes` of a file (whole file for `None`). Also says
/// whether the scan started partway into the file.
fn scan_titles_from(path: &Path, tail_bytes: Option<u64>) -> Option<(TitleScan, bool)> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = tail_bytes.map_or(0, |t| len.saturating_sub(t));
    file.seek(SeekFrom::Start(start)).ok()?;

    let mut reader = BufReader::new(file);
    let mut buf: Vec<u8> = Vec::new();

    // When starting mid-file, drop the partial first line.
    if start > 0 && reader.read_until(b'\n', &mut buf).is_err() {
        return None;
    }

    let mut scan = TitleScan::default();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if buf.len() > MAX_TITLE_LINE_BYTES {
            continue;
        }
        if let Ok(line) = std::str::from_utf8(&buf) {
            scan.feed_line(line.trim_end());
        }
    }
    Some((scan, start > 0))
}

/// Returns the display title of a session file: the most recent custom
/// (renamed) title, else the AI title, else the legacy summary. Results are
/// cached per file and refreshed whenever the file's size or mtime changes.
pub(crate) fn read_session_title(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let len = meta.len();
    let modified = meta.modified().ok();

    if let Ok(cache) = title_cache().lock() {
        if let Some((cached_len, cached_mtime, title)) = cache.get(path) {
            if *cached_len == len && *cached_mtime == modified {
                return title.clone();
            }
        }
    }

    let title = scan_session_title(path);
    if let Ok(mut cache) = title_cache().lock() {
        cache.insert(path.to_path_buf(), (len, modified, title.clone()));
    }
    title
}

/// `true` for a canonical 8-4-4-4-12 hex UUID, which is how Claude Code names
/// session files.
pub(crate) fn is_valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

/// A project id is a single folder name inside `~/.claude/projects`.
pub(crate) fn is_valid_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 255
        && id != "."
        && id != ".."
        && !id
            .chars()
            .any(|c| c == '/' || c == '\\' || c == ':' || c.is_control())
}

fn claude_projects_dir() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
    Ok(home.join(".claude").join("projects"))
}

/// Summary of what a delete removed.
#[derive(Debug, Clone, Serialize)]
pub struct DeleteSessionResult {
    pub session_id: String,
    /// The `<session_id>/` folder next to the `.jsonl` file was removed.
    pub removed_companion_dir: bool,
    /// Opcode's own checkpoint folder (`.timelines/<session_id>/`) was removed.
    pub removed_checkpoints: bool,
}

/// Checks an optional folder that belongs to the session. Returns its
/// canonical path when it exists and sits directly inside `parent_canon`.
/// Links are refused, so a delete can never follow them out of the tree.
fn check_optional_dir(parent_canon: &Path, candidate: &Path) -> Result<Option<PathBuf>, String> {
    let meta = match fs::symlink_metadata(candidate) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not inspect {}: {}", candidate.display(), e)),
    };
    if meta.file_type().is_symlink() {
        return Err(format!(
            "Refusing to delete: {} is a link, not a folder",
            candidate.display()
        ));
    }
    if !meta.is_dir() {
        // Not ours to touch (some unrelated file with the same name).
        return Ok(None);
    }
    let canon = candidate
        .canonicalize()
        .map_err(|e| format!("Could not resolve {}: {}", candidate.display(), e))?;
    if canon.parent() != Some(parent_canon) {
        return Err(format!(
            "Refusing to delete: {} resolves outside its project folder",
            candidate.display()
        ));
    }
    Ok(Some(canon))
}

/// Deletes `<projects_root>/<project_id>/<session_id>.jsonl`, the companion
/// `<session_id>/` folder next to it (if any), and Opcode's checkpoint folder
/// for the session (if any). Every path is validated before anything is
/// removed: ids are checked, paths are canonicalized, and nothing outside
/// `projects_root/<project_id>` is ever touched.
pub(crate) fn delete_session_files(
    projects_root: &Path,
    project_id: &str,
    session_id: &str,
) -> Result<DeleteSessionResult, String> {
    if !is_valid_session_id(session_id) {
        return Err("Refusing to delete: the chat id is not a valid UUID".to_string());
    }
    if !is_valid_project_id(project_id) {
        return Err("Refusing to delete: the project id is not a plain folder name".to_string());
    }

    let root = projects_root
        .canonicalize()
        .map_err(|e| format!("Could not resolve the Claude projects folder: {}", e))?;

    let project_dir = root
        .join(project_id)
        .canonicalize()
        .map_err(|_| format!("Project folder not found: {}", project_id))?;
    if project_dir.parent() != Some(root.as_path()) || !project_dir.is_dir() {
        return Err(
            "Refusing to delete: the project folder is not directly inside ~/.claude/projects"
                .to_string(),
        );
    }

    let jsonl = project_dir.join(format!("{}.jsonl", session_id));
    let jsonl_meta =
        fs::symlink_metadata(&jsonl).map_err(|_| "Chat file not found (already deleted?)".to_string())?;
    if !jsonl_meta.file_type().is_file() {
        return Err("Refusing to delete: the chat file is not a regular file".to_string());
    }
    let jsonl_canon = jsonl
        .canonicalize()
        .map_err(|e| format!("Could not resolve the chat file: {}", e))?;
    if jsonl_canon.parent() != Some(project_dir.as_path()) {
        return Err("Refusing to delete: the chat file resolves outside its project folder".to_string());
    }

    // Validate every optional folder before deleting anything.
    let companion_dir = check_optional_dir(&project_dir, &project_dir.join(session_id))?;
    let timelines = project_dir.join(".timelines");
    let checkpoint_dir = match check_optional_dir(&project_dir, &timelines)? {
        Some(timelines_canon) => check_optional_dir(&timelines_canon, &timelines_canon.join(session_id))?,
        None => None,
    };

    // The .jsonl is what `claude --resume` lists, so it goes first.
    fs::remove_file(&jsonl_canon).map_err(|e| format!("Could not delete the chat file: {}", e))?;
    if let Ok(mut cache) = title_cache().lock() {
        cache.remove(&jsonl);
        cache.remove(&jsonl_canon);
    }

    let mut removed_companion_dir = false;
    if let Some(dir) = companion_dir {
        fs::remove_dir_all(&dir).map_err(|e| {
            format!(
                "The chat was deleted, but its companion folder could not be removed: {}",
                e
            )
        })?;
        removed_companion_dir = true;
    }

    let mut removed_checkpoints = false;
    if let Some(dir) = checkpoint_dir {
        match fs::remove_dir_all(&dir) {
            Ok(()) => removed_checkpoints = true,
            Err(e) => log::warn!("Could not remove Opcode checkpoints for {}: {}", session_id, e),
        }
    }

    log::info!(
        "Deleted session {} in project {} (companion dir: {}, checkpoints: {})",
        session_id,
        project_id,
        removed_companion_dir,
        removed_checkpoints
    );

    Ok(DeleteSessionResult {
        session_id: session_id.to_string(),
        removed_companion_dir,
        removed_checkpoints,
    })
}

/// Permanently deletes a chat. Refuses while the chat is running in Opcode.
#[tauri::command]
pub async fn delete_session(
    registry: tauri::State<'_, ProcessRegistryState>,
    project_id: String,
    session_id: String,
) -> Result<DeleteSessionResult, String> {
    if !is_valid_session_id(&session_id) {
        return Err("Refusing to delete: the chat id is not a valid UUID".to_string());
    }
    if registry.0.get_claude_session_by_id(&session_id)?.is_some() {
        return Err("This chat is running in Opcode right now. Stop it first, then delete it.".to_string());
    }

    let projects_root = claude_projects_dir()?;
    tokio::task::spawn_blocking(move || delete_session_files(&projects_root, &project_id, &session_id))
        .await
        .map_err(|e| format!("Delete task failed: {}", e))?
}

/// Returns the current display title of one chat (custom title, else AI
/// title, else legacy summary), or `None` when it has none.
#[tauri::command]
pub async fn get_session_title(
    project_id: String,
    session_id: String,
) -> Result<Option<String>, String> {
    if !is_valid_session_id(&session_id) || !is_valid_project_id(&project_id) {
        return Ok(None);
    }
    let path = claude_projects_dir()?
        .join(&project_id)
        .join(format!("{}.jsonl", session_id));
    tokio::task::spawn_blocking(move || read_session_title(&path))
        .await
        .map_err(|e| format!("Title lookup failed: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const SID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    fn write_lines(path: &Path, lines: &[&str]) {
        let mut f = fs::File::create(path).unwrap();
        for l in lines {
            writeln!(f, "{}", l).unwrap();
        }
    }

    #[test]
    fn uuid_validation() {
        assert!(is_valid_session_id(SID));
        assert!(!is_valid_session_id("../../etc"));
        assert!(!is_valid_session_id("0f8fad5b-d9cb-469f-a165-70867728950"));
        assert!(!is_valid_session_id("0f8fad5bxd9cb-469f-a165-70867728950e"));
        assert!(!is_valid_session_id("0f8fad5b-d9cb-469f-a165-70867728950g"));
    }

    #[test]
    fn project_id_validation() {
        assert!(is_valid_project_id("C--Users-someone-project"));
        assert!(!is_valid_project_id(".."));
        assert!(!is_valid_project_id("a/b"));
        assert!(!is_valid_project_id("a\\b"));
        assert!(!is_valid_project_id("C:"));
        assert!(!is_valid_project_id(""));
    }

    #[test]
    fn title_preference_and_recency() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join(format!("{}.jsonl", SID));
        write_lines(
            &p,
            &[
                r#"{"type":"user","message":{"role":"user","content":"mentions \"custom-title\" in text"}}"#,
                r#"{"type":"ai-title","aiTitle":"AI one","sessionId":"x"}"#,
                r#"{"type":"custom-title","customTitle":"First name","sessionId":"x"}"#,
                r#"{"type":"custom-title","customTitle":"  Renamed   chat ","sessionId":"x"}"#,
                r#"{"type":"ai-title","aiTitle":"AI two","sessionId":"x"}"#,
            ],
        );
        assert_eq!(scan_session_title(&p).as_deref(), Some("Renamed chat"));

        write_lines(
            &p,
            &[
                r#"{"type":"summary","summary":"Old summary","leafUuid":"y"}"#,
                r#"{"type":"ai-title","aiTitle":"AI only","sessionId":"x"}"#,
            ],
        );
        assert_eq!(scan_session_title(&p).as_deref(), Some("AI only"));

        write_lines(&p, &[r#"{"type":"summary","summary":"Old summary","leafUuid":"y"}"#]);
        assert_eq!(scan_session_title(&p).as_deref(), Some("Old summary"));

        write_lines(&p, &[r#"{"type":"user","message":{"role":"user","content":"hi"}}"#]);
        assert_eq!(scan_session_title(&p), None);
    }

    #[test]
    fn delete_refuses_bad_input_in_temp_root() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        fs::create_dir(&project).unwrap();
        write_lines(&project.join(format!("{}.jsonl", SID)), &["{}"]);

        assert!(delete_session_files(root.path(), "proj", "not-a-uuid").is_err());
        assert!(delete_session_files(root.path(), "..", SID).is_err());
        assert!(delete_session_files(root.path(), "proj/..", SID).is_err());
        assert!(delete_session_files(root.path(), "missing", SID).is_err());
        // Nothing was removed by the refused calls.
        assert!(project.join(format!("{}.jsonl", SID)).exists());

        let res = delete_session_files(root.path(), "proj", SID).unwrap();
        assert!(!res.removed_companion_dir);
        assert!(!project.join(format!("{}.jsonl", SID)).exists());
        // Second delete reports the file is gone.
        assert!(delete_session_files(root.path(), "proj", SID).is_err());
    }

    /// Exercises the real `~/.claude/projects` folder using ONLY a dummy
    /// project folder created (and removed) by this test. Ignored by default
    /// so a plain `cargo test` never touches the home directory:
    /// `cargo test --lib dfo_sessions -- --ignored`
    #[test]
    #[ignore]
    fn delete_in_real_projects_dir_dummy_only() {
        let projects_root = claude_projects_dir().unwrap();
        assert!(projects_root.is_dir(), "~/.claude/projects must exist");
        let dummy = projects_root.join("zz-opcode-delete-test");
        assert!(!dummy.exists(), "dummy folder already exists; remove it first");
        fs::create_dir(&dummy).unwrap();

        let result = std::panic::catch_unwind(|| {
            let jsonl = dummy.join(format!("{}.jsonl", SID));
            write_lines(
                &jsonl,
                &[
                    r#"{"type":"user","message":{"role":"user","content":"dummy"}}"#,
                    r#"{"type":"custom-title","customTitle":"Dummy chat","sessionId":"x"}"#,
                ],
            );
            let companion = dummy.join(SID);
            fs::create_dir_all(companion.join("subagents")).unwrap();
            write_lines(&companion.join("subagents").join("a.jsonl"), &["{}"]);
            let checkpoints = dummy.join(".timelines").join(SID);
            fs::create_dir_all(&checkpoints).unwrap();
            write_lines(&checkpoints.join("timeline.json"), &["{}"]);
            // A sibling chat that must survive.
            let other = dummy.join("11111111-2222-3333-4444-555555555555.jsonl");
            write_lines(&other, &["{}"]);

            assert_eq!(read_session_title(&jsonl).as_deref(), Some("Dummy chat"));
            assert!(delete_session_files(&projects_root, "zz-opcode-delete-test", "bad").is_err());
            assert!(jsonl.exists());

            let res = delete_session_files(&projects_root, "zz-opcode-delete-test", SID).unwrap();
            assert!(res.removed_companion_dir);
            assert!(res.removed_checkpoints);
            assert!(!jsonl.exists());
            assert!(!companion.exists());
            assert!(!checkpoints.exists());
            assert!(other.exists(), "sibling chat must not be touched");
        });

        fs::remove_dir_all(&dummy).unwrap();
        assert!(!dummy.exists());
        if let Err(e) = result {
            std::panic::resume_unwind(e);
        }
    }
}
