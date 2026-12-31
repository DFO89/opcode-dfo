//! DFO fork (12.31.26): the one write check every plug calls.
//!
//! Rule (ported from `~\.codex\hooks\vault_guard.py`, the Codex guard, which
//! stays as it is): the notes vault (Bastion_R) is read-only content.
//! Functionality files may change only on DFO's explicit yes, with a backup
//! first: `.obsidian\` config, a NEW plugin `.js` inside `.obsidian\`,
//! `Command Center.md` at the vault root, dashboard notes (name ends in
//! "Chart", "Word Count" or "Tracker" AND holding a live query block),
//! `6 - Templates\`, `7 - Bases\` and `.base` files. Deletes are never
//! allowed. Anything unexpected fails closed (blocked).
//!
//! Outside the notes vault: writes inside the chat's project folder or the
//! work vault go through; anything else asks DFO (Proposed, mirrors the Codex
//! sandbox's write folders).
//!
//! Honest gap: this only sees writes an agent asks Opcode to make (ACP's
//! fs/write_text_file, and Codex's approval cards). An agent with its own
//! built-in file tools can write without asking Opcode. The Windows
//! permissions on Bastion_R and each tool's own sandbox stay as the backstop.
//!
//! Not ported: the guard's skill-location rule (personal skills only inside
//! the vault). It's about where skills live, not about Bastion.

use regex::Regex;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WriteOp {
    /// Create or overwrite a file
    Write,
    Delete,
    Move,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// Go ahead, no question
    Allow,
    /// Ask DFO first. `backup` = a notes-vault functionality file that
    /// exists, so it must be backed up before the write
    Ask { reason: String, backup: bool },
    /// Never
    Block(String),
}

const FUNCTION_FOLDERS: [&str; 3] = [".obsidian", "6 - templates", "7 - bases"];
const JS_SUFFIXES: [&str; 3] = [".js", ".mjs", ".cjs"];

fn dashboard_name() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)(chart|word count|word counter chart|tracker)$").unwrap())
}

fn query_block() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?m)^```(dataviewjs|dataview|base|tasks)\b").unwrap())
}

/// Lowercase, forward slashes, no `\\?\` prefix, no trailing slash
fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s.strip_prefix("//?/UNC/").map(|r| format!("//{}", r)).unwrap_or(s);
    let s = s.strip_prefix("//?/").map(|r| r.to_string()).unwrap_or(s);
    s.trim_end_matches('/').to_lowercase()
}

/// Resolve a path the way the file system will: `..` removed, links and
/// junctions followed for the part that exists (a new file's folders may
/// not exist yet). Relative paths are refused.
pub fn resolve(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("the path is not absolute".into());
    }
    // Lexical clean first, so `a\..\b` can't hide where it lands
    let mut clean = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                if !clean.pop() {
                    return Err("the path climbs above its drive".into());
                }
            }
            Component::CurDir => {}
            other => clean.push(other.as_os_str()),
        }
    }
    // Canonicalize the deepest part that exists, then add the rest back
    let mut existing = clean.clone();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if existing.exists() {
            break;
        }
        match (existing.file_name().map(|n| n.to_os_string()), existing.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let mut out = std::fs::canonicalize(&existing).unwrap_or(existing);
    for name in rest.into_iter().rev() {
        out.push(name);
    }
    Ok(out)
}

fn canon_root(p: &Path) -> String {
    norm(&std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()))
}

/// The path relative to `root`, as lowercase parts, if inside it
fn rel_parts(path: &str, root: &str) -> Option<Vec<String>> {
    if path == root {
        return Some(vec![]);
    }
    let rest = path.strip_prefix(root)?.strip_prefix('/')?;
    Some(rest.split('/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect())
}

pub struct Roots<'a> {
    /// The read-only notes vault (Bastion_R)
    pub notes_vault: &'a Path,
    /// The work vault (ClaudeVault, later CairnVault); also holds the backups
    pub work_vault: Option<&'a Path>,
    /// The chat's project folder
    pub project: Option<&'a Path>,
}

/// The one check. `new_content` is the text an agent wants to write (used to
/// tell a dashboard note from a plain note when the file is new).
pub fn check_write(roots: &Roots, path: &Path, new_content: Option<&str>, op: WriteOp) -> Verdict {
    let resolved = match resolve(path) {
        Ok(p) => p,
        Err(e) => return Verdict::Block(format!("could not check this path ({})", e)),
    };
    let p = norm(&resolved);
    let notes_root = canon_root(roots.notes_vault);
    let notes_name = roots
        .notes_vault
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    let Some(parts) = rel_parts(&p, &notes_root) else {
        // Outside the notes vault. A path that names it but lands elsewhere
        // is odd enough to refuse (vault_guard does the same).
        let raw = norm(path);
        if !notes_name.is_empty() && raw.contains(&notes_name) {
            return Verdict::Block(format!("the path mentions {} but lands outside it", roots.notes_vault.display()));
        }
        if op == WriteOp::Delete {
            return Verdict::Ask { reason: "this deletes a file".into(), backup: false };
        }
        let inside_any = [roots.project, roots.work_vault]
            .iter()
            .flatten()
            .any(|root| rel_parts(&p, &canon_root(root)).is_some());
        return if inside_any {
            Verdict::Allow
        } else {
            Verdict::Ask { reason: "this is outside the project and the work vault".into(), backup: false }
        };
    };

    // Inside the notes vault
    if op == WriteOp::Delete {
        return Verdict::Block("deleting in the notes vault is never allowed. DFO deletes by hand".into());
    }
    if parts.is_empty() {
        return Verdict::Block("that is the notes vault folder itself".into());
    }
    let name = parts.last().cloned().unwrap_or_default();
    let exists = resolved.exists();
    let functionality = if JS_SUFFIXES.iter().any(|s| name.ends_with(s)) {
        if parts[0] == ".obsidian" && !exists && op != WriteOp::Move {
            true
        } else {
            return Verdict::Block(
                "an existing plugin .js is never edited (a plugin update would overwrite it). Add a new file instead".into(),
            );
        }
    } else if FUNCTION_FOLDERS.contains(&parts[0].as_str()) {
        true
    } else if name.ends_with(".base") {
        true
    } else if parts.len() == 1 && name == "command center.md" {
        true
    } else if name.ends_with(".md") && dashboard_name().is_match(name.trim_end_matches(".md")) {
        let text = if exists {
            match std::fs::read_to_string(&resolved) {
                Ok(t) => Some(t),
                Err(_) => return Verdict::Block("could not read the dashboard note to check it".into()),
            }
        } else {
            new_content.map(|s| s.to_string())
        };
        text.map_or(false, |t| query_block().is_match(&t))
    } else {
        false
    };
    if !functionality {
        return Verdict::Block("this is notes-vault content, and content is read-only".into());
    }
    Verdict::Ask {
        reason: "this is a notes-vault functionality file. Change it only if you asked for it".into(),
        backup: exists,
    }
}

/// Copy an existing notes-vault file to `<work vault>\.bastion-backups\<time>\<same path>`
/// before it changes. Any failure means the write must not happen.
pub fn backup(roots: &Roots, path: &Path) -> Result<PathBuf, String> {
    let work = roots.work_vault.ok_or("no work vault is set, so there is nowhere to back up to")?;
    let resolved = resolve(path)?;
    let notes = std::fs::canonicalize(roots.notes_vault).map_err(|e| format!("notes vault not found: {}", e))?;
    let rel = resolved
        .strip_prefix(&notes)
        .map_err(|_| "the file is not inside the notes vault".to_string())?
        .to_path_buf();
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M%S").to_string();
    let dest = work.join(".bastion-backups").join(stamp).join(&rel);
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("backup folder: {}", e))?;
    }
    std::fs::copy(&resolved, &dest).map_err(|e| format!("backup copy: {}", e))?;
    Ok(dest)
}

/// The message an agent gets back when a write is refused
pub fn refusal(reason: &str) -> String {
    format!(
        "BLOCKED by Opcode: {}. The notes vault (Bastion_R) is read-only content. Functionality files \
         (.obsidian config, new plugin .js, Command Center.md, dashboard notes, 6 - Templates, .base) change \
         only on DFO's yes. Save anything else to the work vault, or draft it and let DFO make the edit.",
        reason
    )
}


// ---------------------------------------------------------------------------
// Approval cards (Codex now, ACP agents too): check before DFO sees the card
// ---------------------------------------------------------------------------

use serde_json::Value;

#[derive(Debug)]
pub enum CardGuard {
    /// Refused without asking DFO (the reason goes in the chat)
    Refuse(String),
    /// Show the card (maybe with a warning note added); back these files up
    /// before the change is let through
    Show { card: Value, backups: Vec<PathBuf> },
}

fn added_text(diff: &str) -> String {
    diff.lines()
        .filter(|l| l.starts_with('+') && !l.starts_with("+++"))
        .map(|l| &l[1..])
        .collect::<Vec<_>>()
        .join("\n")
}

fn absolute(p: &str, cwd: &str) -> PathBuf {
    let path = PathBuf::from(p);
    if path.is_absolute() {
        path
    } else {
        Path::new(cwd).join(path)
    }
}

/// Does `text` name the notes vault (its folder name, any case)?
pub fn mentions_notes_vault(roots: &Roots, text: &str) -> bool {
    let name = roots
        .notes_vault
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    !name.is_empty() && text.replace('\\', "/").to_lowercase().contains(&name)
}

/// Check an approval card. `card` has `kind` "fileChange" (`changes:
/// [{path, kind: add|update|delete, diff}]`, optional `grant_root`) or
/// "commandExecution" (`command`, `cwd`). Anything else is refused.
pub fn guard_card(card: &Value, roots: &Roots, cwd: &str) -> CardGuard {
    let kind = card.get("kind").and_then(|k| k.as_str()).unwrap_or("");
    match kind {
        "fileChange" => {
            // A request to make a whole folder writable
            if let Some(root) = card.get("grant_root").and_then(|g| g.as_str()).filter(|g| !g.is_empty()) {
                let g = norm(&resolve(&absolute(root, cwd)).unwrap_or_else(|_| PathBuf::from(root)));
                let n = canon_root(roots.notes_vault);
                if rel_parts(&g, &n).is_some() || rel_parts(&n, &g).is_some() {
                    return CardGuard::Refuse("it asked for write access to a folder that holds the notes vault".into());
                }
            }
            let changes = card.get("changes").and_then(|c| c.as_array()).cloned().unwrap_or_default();
            let mut notes = Vec::new();
            let mut backups = Vec::new();
            for c in &changes {
                let p = c.get("path").and_then(|x| x.as_str()).unwrap_or("");
                if p.is_empty() {
                    if mentions_notes_vault(roots, &c.to_string()) {
                        return CardGuard::Refuse("a change with no file path mentions the notes vault".into());
                    }
                    continue;
                }
                let op = match c.get("kind").and_then(|k| k.as_str()).unwrap_or("update") {
                    "delete" => WriteOp::Delete,
                    _ => WriteOp::Write,
                };
                let diff = c.get("diff").and_then(|d| d.as_str()).unwrap_or("");
                let path = absolute(p, cwd);
                match check_write(roots, &path, Some(&added_text(diff)), op) {
                    Verdict::Block(r) => return CardGuard::Refuse(format!("{} ({})", r, p)),
                    Verdict::Ask { reason, backup } => {
                        if mentions_notes_vault(roots, &path.to_string_lossy()) || backup {
                            notes.push(format!("{}: {}", p, reason));
                        }
                        if backup {
                            backups.push(path);
                        }
                    }
                    Verdict::Allow => {}
                }
            }
            let mut out = card.clone();
            if !notes.is_empty() {
                out["guard_note"] = Value::String(format!(
                    "Notes vault: {}. If you say yes, Opcode backs the file up to the work vault first.",
                    notes.join("; ")
                ));
            }
            CardGuard::Show { card: out, backups }
        }
        "commandExecution" => {
            let cmd = card.get("command").and_then(|c| c.as_str()).unwrap_or("");
            let ccwd = card.get("cwd").and_then(|c| c.as_str()).unwrap_or("");
            let in_notes = !ccwd.is_empty()
                && rel_parts(&norm(&absolute(ccwd, cwd)), &canon_root(roots.notes_vault)).is_some();
            if mentions_notes_vault(roots, cmd) || in_notes {
                return CardGuard::Refuse(
                    "a command that needs approval and touches the notes vault could write there. Read-only \
                     commands there don't need approval"
                        .into(),
                );
            }
            CardGuard::Show { card: card.clone(), backups: vec![] }
        }
        _ => CardGuard::Refuse("Opcode couldn't read this request".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway notes vault + work vault + project, never the real ones
    struct Fake {
        _dir: tempfile::TempDir,
        notes: PathBuf,
        work: PathBuf,
        project: PathBuf,
    }

    fn fake() -> Fake {
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("Bastion_R_Local");
        let work = dir.path().join("WorkVault");
        let project = dir.path().join("proj");
        for d in [&notes, &work, &project] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::create_dir_all(notes.join(".obsidian/plugins/old")).unwrap();
        std::fs::write(notes.join(".obsidian/plugins/old/main.js"), "x").unwrap();
        std::fs::create_dir_all(notes.join("3 - Primary Notes")).unwrap();
        std::fs::write(notes.join("3 - Primary Notes/Journal.md"), "my words").unwrap();
        std::fs::write(notes.join("3 - Primary Notes/Word Count Chart.md"), "```dataviewjs\n1\n```").unwrap();
        std::fs::write(notes.join("Command Center.md"), "cc").unwrap();
        Fake { _dir: dir, notes, work, project }
    }

    fn roots(f: &Fake) -> Roots<'_> {
        Roots { notes_vault: &f.notes, work_vault: Some(&f.work), project: Some(&f.project) }
    }

    fn is_block(v: &Verdict) -> bool {
        matches!(v, Verdict::Block(_))
    }
    fn is_ask(v: &Verdict) -> bool {
        matches!(v, Verdict::Ask { .. })
    }

    #[test]
    fn content_is_refused() {
        let f = fake();
        let r = roots(&f);
        let w = WriteOp::Write;
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/Journal.md"), Some("x"), w)));
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/new.md"), Some("x"), w)));
        assert!(is_block(&check_write(&r, &f.notes.join("pic.png"), None, w)));
        // a journal is content even with a query block in it
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/Journal.md"), Some("```dataview"), w)));
        // `..` from elsewhere into the vault
        let sneaky = f.project.join("..").join("Bastion_R_Local").join("x.md");
        assert!(is_block(&check_write(&r, &sneaky, Some("x"), w)));
        // case games
        let upper = PathBuf::from(f.notes.to_string_lossy().to_uppercase()).join("X.MD");
        assert!(is_block(&check_write(&r, &upper, Some("x"), w)));
        // the vault folder itself
        assert!(is_block(&check_write(&r, &f.notes, None, w)));
    }

    #[test]
    fn deletes_never() {
        let f = fake();
        let r = roots(&f);
        assert!(is_block(&check_write(&r, &f.notes.join(".obsidian/app.json"), None, WriteOp::Delete)));
        assert!(is_block(&check_write(&r, &f.notes.join("Command Center.md"), None, WriteOp::Delete)));
    }

    #[test]
    fn functionality_asks_first() {
        let f = fake();
        let r = roots(&f);
        let w = WriteOp::Write;
        assert!(is_ask(&check_write(&r, &f.notes.join(".obsidian/snippets/new.css"), Some("x"), w)));
        assert!(is_ask(&check_write(&r, &f.notes.join(".obsidian/plugins/mine/new.js"), Some("x"), w)));
        assert!(is_ask(&check_write(&r, &f.notes.join("6 - Templates/T.md"), Some("x"), w)));
        assert!(is_ask(&check_write(&r, &f.notes.join("Books.base"), Some("x"), w)));
        assert_eq!(
            check_write(&r, &f.notes.join("Command Center.md"), Some("x"), w),
            Verdict::Ask { reason: "this is a notes-vault functionality file. Change it only if you asked for it".into(), backup: true }
        );
        assert!(is_ask(&check_write(&r, &f.notes.join("3 - Primary Notes/Word Count Chart.md"), Some("x"), w)));
        assert!(is_ask(&check_write(&r, &f.notes.join("3 - Primary Notes/Sleep Tracker.md"), Some("```dataview\n"), w)));
        // dashboard name without a query block = content
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/Sleep Tracker.md"), Some("plain"), w)));
        // Command Center only at the root
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/Command Center.md"), Some("x"), w)));
    }

    #[test]
    fn existing_plugin_js_never() {
        let f = fake();
        let r = roots(&f);
        assert!(is_block(&check_write(&r, &f.notes.join(".obsidian/plugins/old/main.js"), Some("x"), WriteOp::Write)));
        assert!(is_block(&check_write(&r, &f.notes.join("3 - Primary Notes/new.js"), Some("x"), WriteOp::Write)));
        assert!(is_block(&check_write(&r, &f.notes.join(".obsidian/plugins/m/new.js"), Some("x"), WriteOp::Move)));
    }

    #[test]
    fn outside_the_notes_vault() {
        let f = fake();
        let r = roots(&f);
        let w = WriteOp::Write;
        assert_eq!(check_write(&r, &f.project.join("src/a.rs"), Some("x"), w), Verdict::Allow);
        assert_eq!(check_write(&r, &f.work.join("3 - All Notes/n.md"), Some("x"), w), Verdict::Allow);
        assert!(is_ask(&check_write(&r, &f._dir.path().join("elsewhere.txt"), Some("x"), w)));
        assert!(is_ask(&check_write(&r, &f.project.join("a.rs"), None, WriteOp::Delete)));
        // names the notes vault but lands elsewhere
        assert!(is_block(&check_write(&r, &f.project.join("Bastion_R_Local-copy.md"), Some("x"), w)));
        // relative paths are refused
        assert!(is_block(&check_write(&r, Path::new("x.md"), Some("x"), w)));
    }

    #[test]
    fn backup_copies_into_the_work_vault() {
        let f = fake();
        let r = roots(&f);
        let dest = backup(&r, &f.notes.join("Command Center.md")).unwrap();
        assert!(dest.starts_with(f.work.join(".bastion-backups")));
        assert!(dest.ends_with("Command Center.md"));
        assert_eq!(std::fs::read_to_string(dest).unwrap(), "cc");
        // no work vault = no backup = no write
        let r2 = Roots { notes_vault: &f.notes, work_vault: None, project: None };
        assert!(backup(&r2, &f.notes.join("Command Center.md")).is_err());
    }

    #[test]
    fn cards_are_checked_before_dfo_sees_them() {
        use serde_json::json;
        let f = fake();
        let r = roots(&f);
        let cwd = f.project.to_string_lossy().to_string();
        let card = |path: &std::path::Path, kind: &str, diff: &str| json!({
            "type": "codex_approval", "kind": "fileChange",
            "changes": [{ "path": path.to_string_lossy(), "kind": kind, "diff": diff }]
        });
        // content: refused, DFO never sees a card
        assert!(matches!(guard_card(&card(&f.notes.join("3 - Primary Notes/Journal.md"), "update", "+x"), &r, &cwd), CardGuard::Refuse(_)));
        // delete in the notes vault: refused
        assert!(matches!(guard_card(&card(&f.notes.join("Command Center.md"), "delete", ""), &r, &cwd), CardGuard::Refuse(_)));
        // functionality: shown with a note, backup queued for an existing file
        match guard_card(&card(&f.notes.join("Command Center.md"), "update", "-a\n+b"), &r, &cwd) {
            CardGuard::Show { card, backups } => {
                assert!(card["guard_note"].as_str().unwrap().contains("backs the file up"));
                assert_eq!(backups.len(), 1);
            }
            other => panic!("expected Show, got {:?}", other),
        }
        // new dashboard note: the added text decides
        assert!(matches!(guard_card(&card(&f.notes.join("x/Sleep Tracker.md"), "add", "+```dataview\n+x"), &r, &cwd), CardGuard::Show { .. }));
        assert!(matches!(guard_card(&card(&f.notes.join("x/Sleep Tracker.md"), "add", "+plain"), &r, &cwd), CardGuard::Refuse(_)));
        // ordinary file elsewhere: shown as is
        match guard_card(&card(&f._dir.path().join("Documents/a.txt"), "add", "+hi"), &r, &cwd) {
            CardGuard::Show { card, backups } => {
                assert!(card.get("guard_note").is_none());
                assert!(backups.is_empty());
            }
            other => panic!("expected Show, got {:?}", other),
        }
        // grant_root over the notes vault: refused
        let g = json!({ "kind": "fileChange", "changes": [], "grant_root": f._dir.path().to_string_lossy() });
        assert!(matches!(guard_card(&g, &r, &cwd), CardGuard::Refuse(_)));
        // commands naming the notes vault: refused; others shown
        let c = json!({ "kind": "commandExecution", "command": format!("type \"{}\\x.md\"", f.notes.display()) });
        assert!(matches!(guard_card(&c, &r, &cwd), CardGuard::Refuse(_)));
        let c = json!({ "kind": "commandExecution", "command": "dir", "cwd": f.notes.to_string_lossy() });
        assert!(matches!(guard_card(&c, &r, &cwd), CardGuard::Refuse(_)));
        let c = json!({ "kind": "commandExecution", "command": "dir" });
        assert!(matches!(guard_card(&c, &r, &cwd), CardGuard::Show { .. }));
        // unknown card kind: refused
        assert!(matches!(guard_card(&json!({ "kind": "x" }), &r, &cwd), CardGuard::Refuse(_)));
    }

    /// Live, real vault paths, read-only: nothing is written anywhere.
    /// `cargo test --bin opcode live_real_vaults -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_real_vaults() {
        let home = dirs::home_dir().unwrap();
        let notes = home.join(super::super::dfo_engines::DEFAULT_NOTES_FOLDER);
        let work = home.join(super::super::dfo_engines::DEFAULT_VAULT_FOLDER);
        assert!(notes.is_dir() && work.is_dir());
        let r = Roots { notes_vault: &notes, work_vault: Some(&work), project: Some(&work) };
        let content = notes.join("3 - Primary Notes").join("__opcode_guard_test__.md");
        let v = check_write(&r, &content, Some("test"), WriteOp::Write);
        println!("content note -> {:?}", v);
        assert!(matches!(v, Verdict::Block(_)));
        assert!(!content.exists());
        let cc = notes.join("Command Center.md");
        let v = check_write(&r, &cc, Some("x"), WriteOp::Write);
        println!("Command Center.md -> {:?}", v);
        assert!(matches!(v, Verdict::Ask { backup: true, .. }));
        let v = check_write(&r, &notes.join(".obsidian").join("snippets").join("__opcode_test__.css"), Some("x"), WriteOp::Write);
        println!("new snippet -> {:?}", v);
        assert!(matches!(v, Verdict::Ask { backup: false, .. }));
        let v = check_write(&r, &work.join("3 - All Notes").join("__opcode_guard_test__.md"), Some("x"), WriteOp::Write);
        println!("work vault note -> {:?}", v);
        assert_eq!(v, Verdict::Allow);
    }
}
