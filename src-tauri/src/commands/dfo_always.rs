//! DFO fork (12.31.26): Settings > Always allowed.
//!
//! The Always button on a Codex command card saves a rule in
//! `~\.codex\rules\default.rules`, one line each, like
//! `prefix_rule(pattern=["rg", "--files"], decision="allow")`.
//! This lists those allow rules in plain words and removes one on request.
//!
//! Codex's file stores no label or date, so Opcode keeps its own record in
//! `always-allowed.json` in its app data folder, written when DFO clicks
//! Always. Rules without a record (older ones, or made in terminal Codex)
//! still list, with a fallback label.
//!
//! Safety: only `decision="allow"` lines are listed or removed. A removal
//! deletes exactly one matching line and keeps every other byte of the file.
//! The file is backed up once per day before the first removal.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const RECORD_FILE: &str = "always-allowed.json";

/// Serializes reads and writes of the rules file and the record
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Record {
    pub rule: Vec<String>,
    pub label: String,
    /// m.d.yy
    pub added: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct AllowedRule {
    pub rule: Vec<String>,
    /// The rule as one line of text, for the small gray line
    pub command: String,
    pub label: String,
    /// m.d.yy, or None when Opcode has no record of it
    pub added: Option<String>,
}

fn rules_path() -> Result<PathBuf, String> {
    Ok(dirs::home_dir()
        .ok_or("No home folder")?
        .join(".codex")
        .join("rules")
        .join("default.rules"))
}

fn record_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data folder: {}", e))?
        .join(RECORD_FILE))
}

/// Today as m.d.yy (DFO's date format), local time
pub fn today() -> String {
    let d = chrono::Local::now();
    use chrono::Datelike;
    format!("{}.{}.{}", d.month(), d.day(), d.year() % 100)
}

/// The rule of one `prefix_rule(...)` line, if it's a single-line allow rule.
pub fn parse_allow_line(line: &str) -> Option<Vec<String>> {
    let t = line.trim();
    if !t.starts_with("prefix_rule(") || t.starts_with('#') {
        return None;
    }
    if !t.contains("decision=\"allow\"") {
        return None;
    }
    let start = t.find("pattern=")? + "pattern=".len();
    let rest = &t[start..];
    if !rest.starts_with('[') {
        return None;
    }
    // Find the matching ] outside quoted strings
    let mut in_str = false;
    let mut escaped = false;
    let mut end = None;
    for (i, c) in rest.char_indices() {
        if in_str {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
        } else if c == '"' {
            in_str = true;
        } else if c == ']' {
            end = Some(i);
            break;
        }
    }
    let arr = &rest[..=end?];
    let v: Vec<String> = serde_json::from_str(arr).ok()?;
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

/// Plain label for a rule Opcode has no record of
pub fn fallback_label(rule: &[String]) -> String {
    let joined = rule.join(" ");
    if joined.contains("bridge.ps1") {
        return "Start or stop the Perplexity bridge".into();
    }
    format!("Run: {}", short(&joined))
}

fn short(s: &str) -> String {
    let one_line: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() > 70 {
        format!("{}...", one_line.chars().take(70).collect::<String>())
    } else {
        one_line
    }
}

/// Plain label from the approval card: Codex's parsed actions first
/// (listFiles / read / search), else the fallback.
pub fn label_from_card(card: &Value, rule: &[String]) -> String {
    let joined = rule.join(" ");
    if joined.contains("bridge.ps1") {
        return "Start or stop the Perplexity bridge".into();
    }
    let kinds: Vec<&str> = card
        .get("actions")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|x| x.get("type").and_then(|t| t.as_str())).collect())
        .unwrap_or_default();
    let label = match kinds.as_slice() {
        [k, ..] if kinds.iter().all(|x| x == k) => match *k {
            "listFiles" => Some("List files in a folder"),
            "read" => Some("Read files"),
            "search" => Some("Search inside files"),
            _ => None,
        },
        _ => None,
    };
    match label {
        Some(l) => l.to_string(),
        None => fallback_label(rule),
    }
}

/// Every single-line allow rule in the file text, in file order
pub fn allow_rules_in(text: &str) -> Vec<Vec<String>> {
    text.lines().filter_map(parse_allow_line).collect()
}

/// The file text with exactly the first line whose allow rule equals `rule`
/// removed (its line ending too). Every other byte is kept. None = no match.
pub fn remove_rule_from(text: &str, rule: &[String]) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut removed = false;
    for piece in text.split_inclusive('\n') {
        let line = piece.trim_end_matches(['\n', '\r']);
        if !removed && parse_allow_line(line).as_deref() == Some(rule) {
            removed = true;
            continue;
        }
        out.push_str(piece);
    }
    removed.then_some(out)
}

fn read_records(path: &Path) -> Vec<Record> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_records(path: &Path, records: &[Record]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(records).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("Couldn't save the Always record: {}", e))
}

/// Called when DFO clicks Always: remember the rule's plain label and date.
pub fn remember(app: &AppHandle, rule: &[String], label: String) {
    let _g = LOCK.lock().unwrap();
    let Ok(path) = record_path(app) else { return };
    let mut records = read_records(&path);
    records.retain(|r| r.rule != rule);
    records.push(Record { rule: rule.to_vec(), label, added: today() });
    if let Err(e) = write_records(&path, &records) {
        log::warn!("{}", e);
    }
}

pub fn list_with(text: &str, records: &[Record]) -> Vec<AllowedRule> {
    allow_rules_in(text)
        .into_iter()
        .map(|rule| {
            let rec = records.iter().find(|r| r.rule == rule);
            AllowedRule {
                command: rule.join(" "),
                label: rec.map(|r| r.label.clone()).unwrap_or_else(|| fallback_label(&rule)),
                added: rec.map(|r| r.added.clone()),
                rule,
            }
        })
        .collect()
}

/// Settings > Always allowed: the list
#[tauri::command]
pub async fn always_allowed_list(app: AppHandle) -> Result<Vec<AllowedRule>, String> {
    let _g = LOCK.lock().unwrap();
    let text = match std::fs::read_to_string(rules_path()?) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("Couldn't read Codex's rules: {}", e)),
    };
    let records = record_path(&app).map(|p| read_records(&p)).unwrap_or_default();
    Ok(list_with(&text, &records))
}

/// Settings > Always allowed: Remove. The window names the rule; Opcode
/// finds that exact allow line and deletes only it.
#[tauri::command]
pub async fn always_allowed_remove(app: AppHandle, rule: Vec<String>) -> Result<(), String> {
    if rule.is_empty() {
        return Err("No rule given".into());
    }
    let _g = LOCK.lock().unwrap();
    let path = rules_path()?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("Couldn't read Codex's rules: {}", e))?;
    let new_text = remove_rule_from(&text, &rule).ok_or("That rule isn't in Codex's file anymore")?;
    // Back up once a day, before the first removal
    let backup = path.with_file_name(format!("default.rules.bak-{}", today()));
    if !backup.exists() {
        std::fs::copy(&path, &backup).map_err(|e| format!("The backup failed, so nothing was removed: {}", e))?;
    }
    std::fs::write(&path, new_text).map_err(|e| format!("Couldn't save Codex's rules: {}", e))?;
    if let Ok(rp) = record_path(&app) {
        let mut records = read_records(&rp);
        let before = records.len();
        records.retain(|r| r.rule != rule);
        if records.len() != before {
            let _ = write_records(&rp, &records);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const FILE: &str = "# my rules\r\nprefix_rule(pattern=[\"rg\", \"--files\"], decision=\"allow\")\r\n\r\nprefix_rule(pattern=[\"git\", \"push\"], decision=\"forbidden\")\r\nprefix_rule(pattern=[\"pwsh.exe\", \"-Command\", \"$p = \\\"a`nb\\\"; & $exe\"], decision=\"allow\")\r\nprefix_rule(pattern=[\"ls\", \"-la\"], decision=\"allow\")";

    #[test]
    fn reads_only_allow_rules() {
        let rules = allow_rules_in(FILE);
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[0], vec!["rg", "--files"]);
        assert_eq!(rules[1][2], "$p = \"a`nb\"; & $exe");
        assert_eq!(rules[2], vec!["ls", "-la"]);
        assert!(parse_allow_line("# prefix_rule(pattern=[\"x\", \"y\"], decision=\"allow\")").is_none());
        assert!(parse_allow_line("prefix_rule(pattern=[\"x\"], decision=\"prompt\")").is_none());
    }

    #[test]
    fn removes_exactly_one_line_and_keeps_the_rest() {
        let out = remove_rule_from(FILE, &["rg".to_string(), "--files".to_string()]).unwrap();
        assert_eq!(
            out,
            "# my rules\r\n\r\nprefix_rule(pattern=[\"git\", \"push\"], decision=\"forbidden\")\r\nprefix_rule(pattern=[\"pwsh.exe\", \"-Command\", \"$p = \\\"a`nb\\\"; & $exe\"], decision=\"allow\")\r\nprefix_rule(pattern=[\"ls\", \"-la\"], decision=\"allow\")"
        );
        // Last line, no trailing newline
        let out = remove_rule_from(FILE, &["ls".to_string(), "-la".to_string()]).unwrap();
        assert!(out.ends_with("decision=\"allow\")\r\n") && !out.contains("\"-la\""));
        // A forbidden rule is never removed; an unknown rule is no match
        assert!(remove_rule_from(FILE, &["git".to_string(), "push".to_string()]).is_none());
        assert!(remove_rule_from(FILE, &["rg".to_string()]).is_none());
    }

    #[test]
    fn labels_are_plain() {
        let rule = vec!["rg".to_string(), "--files".to_string()];
        assert_eq!(label_from_card(&json!({ "actions": [{ "type": "listFiles" }] }), &rule), "List files in a folder");
        assert_eq!(label_from_card(&json!({ "actions": [{ "type": "read" }, { "type": "read" }] }), &rule), "Read files");
        assert_eq!(label_from_card(&json!({ "actions": [{ "type": "read" }, { "type": "search" }] }), &rule), "Run: rg --files");
        assert_eq!(label_from_card(&json!({}), &rule), "Run: rg --files");
        let bridge = vec!["powershell".to_string(), "-File".to_string(), "C:\\x\\bridge.ps1".to_string()];
        assert_eq!(fallback_label(&bridge), "Start or stop the Perplexity bridge");
        assert!(fallback_label(&[ "a".repeat(200) ]).ends_with("..."));
    }

    #[test]
    fn list_uses_records_when_present() {
        let recs = vec![Record { rule: vec!["rg".into(), "--files".into()], label: "List files in a folder".into(), added: "12.31.26".into() }];
        let list = list_with(FILE, &recs);
        assert_eq!(list[0].label, "List files in a folder");
        assert_eq!(list[0].added.as_deref(), Some("12.31.26"));
        assert_eq!(list[2].label, "Run: ls -la");
        assert_eq!(list[2].added, None);
    }
}
