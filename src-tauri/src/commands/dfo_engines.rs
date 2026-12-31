//! DFO fork (12.31.26): the engine list, so adding an AI is a settings entry.
//!
//! Three plug types (Proposed build shape):
//! - Built-in: Claude (`claude -p` stream-json) and Codex (`codex app-server`,
//!   plus Quick chat). Wired in code because they carry extras (plan meters,
//!   chat list, names) a generic plug can't. Listed here, never removable.
//! - OpenAI-compatible (`openai`): plain chat models with no file or shell
//!   tools. An entry holds a name, a base URL and an optional API key.
//! - ACP (`acp`): agent tools that work on files, started over stdio. An entry
//!   holds a name and a launch command.
//!
//! The list lives in `engines.json` in Opcode's app data folder (outside the
//! repo). It also holds the vault paths, so no path is typed into the code:
//! the work vault (default `<home>\ClaudeVault`, renamed to CairnVault on
//! 1.5.27) and the read-only notes vault (default `<home>\Bastion_R_Local`).
//!
//! An API key is stored in the same file and never sent back to the window
//! (the window only learns whether a key is set). Proposed: move keys to
//! Windows Credential Manager later (needs a new crate, DFO's call).

#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const FILE_NAME: &str = "engines.json";
pub const DEFAULT_VAULT_FOLDER: &str = "ClaudeVault";
pub const DEFAULT_NOTES_FOLDER: &str = "Bastion_R_Local";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Openai,
    Acp,
}

/// One custom engine as saved on disk
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct EngineEntry {
    pub id: String,
    pub kind: Option<EngineKind>,
    pub name: String,
    /// openai: e.g. http://localhost:11434/v1
    #[serde(default)]
    pub base_url: String,
    /// openai: optional bearer key (never sent to the window)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// acp: the launch command line, e.g. `gemini --acp`
    #[serde(default)]
    pub command: String,
    /// openai: model to use when the server lists none or the pick is gone
    #[serde(default)]
    pub default_model: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct EnginesConfig {
    /// Full path of the work vault (empty = `<home>\ClaudeVault`)
    #[serde(default)]
    pub vault_path: String,
    /// Full path of the read-only notes vault (empty = `<home>\Bastion_R_Local`)
    #[serde(default)]
    pub notes_vault_path: String,
    #[serde(default)]
    pub engines: Vec<EngineEntry>,
}

/// Serializes reads and writes of engines.json
#[derive(Default)]
pub struct EnginesState {
    lock: Mutex<()>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data folder: {}", e))?;
    Ok(dir.join(FILE_NAME))
}

fn read_config_file(path: &PathBuf) -> EnginesConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_config_file(path: &PathBuf, cfg: &EnginesConfig) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the settings folder: {}", e))?;
    }
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    // Write to a temp file and rename, so a crash never leaves half a file
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("Could not save engines: {}", e))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("Could not save engines: {}", e))
}

pub fn load_config(app: &AppHandle) -> EnginesConfig {
    match config_path(app) {
        Ok(p) => {
            let state = app.state::<EnginesState>();
            let _g = state.lock.lock().unwrap();
            read_config_file(&p)
        }
        Err(_) => EnginesConfig::default(),
    }
}

fn home_join(folder: &str) -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(folder))
}

/// The work vault: the setting, else `<home>\ClaudeVault`
pub fn vault_path_of(cfg: &EnginesConfig) -> Option<PathBuf> {
    let set = cfg.vault_path.trim();
    if !set.is_empty() {
        return Some(PathBuf::from(set));
    }
    home_join(DEFAULT_VAULT_FOLDER)
}

/// The read-only notes vault: the setting, else `<home>\Bastion_R_Local`
pub fn notes_vault_path_of(cfg: &EnginesConfig) -> Option<PathBuf> {
    let set = cfg.notes_vault_path.trim();
    if !set.is_empty() {
        return Some(PathBuf::from(set));
    }
    home_join(DEFAULT_NOTES_FOLDER)
}

pub fn vault_path(app: &AppHandle) -> Option<PathBuf> {
    vault_path_of(&load_config(app))
}

pub fn notes_vault_path(app: &AppHandle) -> Option<PathBuf> {
    notes_vault_path_of(&load_config(app))
}

pub fn find_engine(app: &AppHandle, id: &str) -> Option<EngineEntry> {
    load_config(app).engines.into_iter().find(|e| e.id == id)
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

pub fn valid_engine_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Only http(s) base URLs, no spaces, no query or fragment
pub fn normalize_base_url(url: &str) -> Result<String, String> {
    let u = url.trim().trim_end_matches('/');
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("The address must start with http:// or https://".into());
    }
    if u.contains(char::is_whitespace) || u.contains('?') || u.contains('#') {
        return Err("The address can't contain spaces, ? or #".into());
    }
    if u.len() > 300 {
        return Err("The address is too long".into());
    }
    Ok(u.to_string())
}

/// Split a launch command line into program and args. Double quotes group
/// words with spaces; no shell runs it (no pipes, redirects or variables).
pub fn split_command(cmd: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut any = false;
    for c in cmd.trim().chars() {
        match c {
            '"' => {
                quoted = !quoted;
                any = true;
            }
            c if c.is_whitespace() && !quoted => {
                if any {
                    out.push(std::mem::take(&mut cur));
                    any = false;
                }
            }
            c => {
                cur.push(c);
                any = true;
            }
        }
    }
    if quoted {
        return Err("The command has an unclosed quote".into());
    }
    if any {
        out.push(cur);
    }
    if out.is_empty() {
        return Err("The launch command is empty".into());
    }
    Ok(out)
}

fn check_entry(e: &EngineEntry) -> Result<EngineEntry, String> {
    let mut e = e.clone();
    e.name = e.name.trim().to_string();
    if e.name.is_empty() || e.name.len() > 60 {
        return Err("Give the engine a name (up to 60 characters)".into());
    }
    if e.id.is_empty() {
        e.id = format!("e{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    }
    if !valid_engine_id(&e.id) {
        return Err("Invalid engine id".into());
    }
    match e.kind {
        Some(EngineKind::Openai) => {
            e.base_url = normalize_base_url(&e.base_url)?;
            e.command.clear();
        }
        Some(EngineKind::Acp) => {
            split_command(&e.command)?;
            e.command = e.command.trim().to_string();
            e.base_url.clear();
            e.api_key = None;
        }
        None => return Err("Pick a plug type".into()),
    }
    e.default_model = e.default_model.trim().to_string();
    Ok(e)
}

/// An entry as the window sees it: no key, just whether one is set
fn public_entry(e: &EngineEntry) -> Value {
    json!({
        "id": e.id,
        "kind": e.kind,
        "name": e.name,
        "base_url": e.base_url,
        "has_api_key": e.api_key.as_deref().map_or(false, |k| !k.is_empty()),
        "command": e.command,
        "default_model": e.default_model,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// The engine settings: vault paths (set and effective) plus custom engines
#[tauri::command]
pub async fn engines_get(app: AppHandle) -> Result<Value, String> {
    let cfg = load_config(&app);
    Ok(json!({
        "vault_path": cfg.vault_path,
        "notes_vault_path": cfg.notes_vault_path,
        "effective_vault_path": vault_path_of(&cfg).map(|p| p.to_string_lossy().into_owned()),
        "effective_notes_vault_path": notes_vault_path_of(&cfg).map(|p| p.to_string_lossy().into_owned()),
        "engines": cfg.engines.iter().map(public_entry).collect::<Vec<_>>(),
    }))
}

/// Add or update a custom engine. `api_key`: None = keep the saved key,
/// Some("") = remove it, Some(key) = set it. Returns the saved entry.
#[tauri::command]
pub async fn engines_save(app: AppHandle, entry: EngineEntry, api_key: Option<String>) -> Result<Value, String> {
    let mut e = check_entry(&entry)?;
    let path = config_path(&app)?;
    let state = app.state::<EnginesState>();
    let _g = state.lock.lock().unwrap();
    let mut cfg = read_config_file(&path);
    let old_key = cfg.engines.iter().find(|x| x.id == e.id).and_then(|x| x.api_key.clone());
    e.api_key = match (e.kind.clone(), api_key) {
        (Some(EngineKind::Openai), None) => old_key,
        (Some(EngineKind::Openai), Some(k)) => {
            let k = k.trim().to_string();
            if k.is_empty() { None } else { Some(k) }
        }
        _ => None,
    };
    match cfg.engines.iter_mut().find(|x| x.id == e.id) {
        Some(slot) => *slot = e.clone(),
        None => cfg.engines.push(e.clone()),
    }
    write_config_file(&path, &cfg)?;
    Ok(public_entry(&e))
}

#[tauri::command]
pub async fn engines_remove(app: AppHandle, id: String) -> Result<(), String> {
    let path = config_path(&app)?;
    let state = app.state::<EnginesState>();
    let _g = state.lock.lock().unwrap();
    let mut cfg = read_config_file(&path);
    cfg.engines.retain(|e| e.id != id);
    write_config_file(&path, &cfg)
}

/// Save the vault paths. Empty = the default under the home folder.
/// A set path must be an existing folder.
#[tauri::command]
pub async fn engines_set_vault_paths(
    app: AppHandle,
    vault_path: String,
    notes_vault_path: String,
) -> Result<(), String> {
    for (label, p) in [("Work vault", &vault_path), ("Notes vault", &notes_vault_path)] {
        let p = p.trim();
        if !p.is_empty() && !std::path::Path::new(p).is_dir() {
            return Err(format!("{} folder not found: {}", label, p));
        }
    }
    let path = config_path(&app)?;
    let state = app.state::<EnginesState>();
    let _g = state.lock.lock().unwrap();
    let mut cfg = read_config_file(&path);
    cfg.vault_path = vault_path.trim().to_string();
    cfg.notes_vault_path = notes_vault_path.trim().to_string();
    write_config_file(&path, &cfg)
}

/// The work vault's full path (the default project), if known
#[tauri::command]
pub async fn engines_vault_path(app: AppHandle) -> Result<Option<String>, String> {
    Ok(vault_path(&app).map(|p| p.to_string_lossy().into_owned()))
}

/// Test an engine. Built-ins: is the program found. openai: does
/// GET {base}/models answer. acp: does the agent start and say hello.
/// Returns `{ok, message, models?}`.
#[tauri::command]
pub async fn engines_test(app: AppHandle, id: String) -> Result<Value, String> {
    match id.as_str() {
        "claude" => {
            let r = crate::claude_binary::find_claude_binary(&app);
            Ok(match r {
                Ok(p) => json!({ "ok": true, "message": format!("Claude Code found: {}", p) }),
                Err(e) => json!({ "ok": false, "message": e }),
            })
        }
        "codex" | "quick" => {
            let r = tokio::task::spawn_blocking(super::dfo_codex::codex_binary_found).await.map_err(|e| e.to_string())?;
            Ok(match r {
                Ok(p) => json!({ "ok": true, "message": format!("Codex found: {}", p) }),
                Err(e) => json!({ "ok": false, "message": e }),
            })
        }
        _ => {
            let e = find_engine(&app, &id).ok_or("No engine with that id")?;
            match e.kind {
                Some(EngineKind::Openai) => match super::dfo_openai::list_models(&e).await {
                    Ok(models) => Ok(json!({
                        "ok": true,
                        "message": format!("Connected. {} model{} listed.", models.len(), if models.len() == 1 { "" } else { "s" }),
                        "models": models,
                    })),
                    Err(err) => Ok(json!({ "ok": false, "message": err })),
                },
                Some(EngineKind::Acp) => Ok(match super::dfo_acp::test_agent(&app, &e).await {
                    Ok(msg) => json!({ "ok": true, "message": msg }),
                    Err(err) => json!({ "ok": false, "message": err }),
                }),
                None => Ok(json!({ "ok": false, "message": "This engine has no plug type" })),
            }
        }
    }
}

/// Run the shared Bastion check on an approval card, with the vault paths
/// from the settings. No notes vault path = refuse (fail closed).
pub fn guard_card_for(app: &AppHandle, card: &Value, cwd: &str) -> super::dfo_guard::CardGuard {
    let cfg = load_config(app);
    let Some(notes) = notes_vault_path_of(&cfg) else {
        return super::dfo_guard::CardGuard::Refuse("Opcode doesn't know where the notes vault is".into());
    };
    let work = vault_path_of(&cfg);
    let roots = super::dfo_guard::Roots {
        notes_vault: &notes,
        work_vault: work.as_deref(),
        project: Some(std::path::Path::new(cwd)),
    };
    super::dfo_guard::guard_card(card, &roots, cwd)
}

/// Back up notes-vault files into the work vault. Err on the first failure.
pub fn backup_all(app: &AppHandle, files: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let cfg = load_config(app);
    let notes = notes_vault_path_of(&cfg).ok_or("no notes vault path")?;
    let work = vault_path_of(&cfg);
    let roots = super::dfo_guard::Roots { notes_vault: &notes, work_vault: work.as_deref(), project: None };
    files.iter().map(|f| super::dfo_guard::backup(&roots, f)).collect()
}

pub const HTTP_TIMEOUT: Duration = Duration::from_secs(10);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_rules() {
        assert_eq!(normalize_base_url(" http://localhost:11434/v1/ ").unwrap(), "http://localhost:11434/v1");
        assert!(normalize_base_url("localhost:1234").is_err());
        assert!(normalize_base_url("file:///c:/x").is_err());
        assert!(normalize_base_url("http://x/v1?a=1").is_err());
        assert!(normalize_base_url("http://x /v1").is_err());
    }

    #[test]
    fn command_split() {
        assert_eq!(split_command("gemini --acp").unwrap(), vec!["gemini", "--acp"]);
        assert_eq!(
            split_command(r#""C:\Program Files\x\agent.exe" --stdio"#).unwrap(),
            vec![r"C:\Program Files\x\agent.exe", "--stdio"]
        );
        assert!(split_command("  ").is_err());
        assert!(split_command("\"open").is_err());
    }

    #[test]
    fn entry_checks() {
        let ok = check_entry(&EngineEntry {
            kind: Some(EngineKind::Openai),
            name: " Qwen ".into(),
            base_url: "http://127.0.0.1:8181/v1/".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(ok.name, "Qwen");
        assert!(valid_engine_id(&ok.id));
        assert_eq!(ok.base_url, "http://127.0.0.1:8181/v1");
        assert!(check_entry(&EngineEntry { kind: None, name: "x".into(), ..Default::default() }).is_err());
        let acp = check_entry(&EngineEntry {
            kind: Some(EngineKind::Acp),
            name: "Gemini".into(),
            command: "gemini --acp".into(),
            api_key: Some("leak".into()),
            ..Default::default()
        })
        .unwrap();
        assert!(acp.api_key.is_none());
    }

    #[test]
    fn public_entry_hides_key() {
        let e = EngineEntry { id: "a".into(), kind: Some(EngineKind::Openai), name: "x".into(), api_key: Some("secret".into()), ..Default::default() };
        let v = public_entry(&e).to_string();
        assert!(!v.contains("secret"));
        assert!(v.contains("\"has_api_key\":true"));
    }

    #[test]
    fn vault_defaults_under_home() {
        let cfg = EnginesConfig::default();
        let v = vault_path_of(&cfg).unwrap();
        assert!(v.ends_with(DEFAULT_VAULT_FOLDER));
        let cfg = EnginesConfig { vault_path: r"D:\CairnVault".into(), ..Default::default() };
        assert_eq!(vault_path_of(&cfg).unwrap(), PathBuf::from(r"D:\CairnVault"));
    }
}
