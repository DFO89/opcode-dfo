//! DFO fork (12.31.26): saved chats for custom engines.
//!
//! An OpenAI-compatible server keeps no history, so Opcode keeps each chat as
//! one JSON file in its app data folder (`engine-chats\<chat id>.json`). The
//! Chats list and history read from here, shaped like Claude's, so the chat
//! view needs no new code. ACP agents keep their own sessions, but Opcode
//! saves their visible turns here too, so they show in the Chats list.

#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const DIR: &str = "engine-chats";

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Turn {
    /// "user" or "assistant"
    pub role: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thinking: String,
    /// Tool steps and notes shown in the chat (Claude-shaped lines), not sent to the model
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<Value>,
    /// User turns: what Opcode read from paths in the prompt, sent to the
    /// model under the prompt (not shown in the chat)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub attached: String,
    /// User turns: the one-line notice saying what Opcode read
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub attached_note: String,
    /// Tokens in context after this reply, as the server reported them
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct EngineChat {
    pub id: String,
    /// The custom engine's id (without `custom:`)
    pub engine_id: String,
    pub project_path: String,
    #[serde(default)]
    pub model: String,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub title: Option<String>,
    /// ACP: the agent's own session id, to resume
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub turns: Vec<Turn>,
    /// Folders Opcode read for this chat, so later messages can name their files
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub read_folders: Vec<String>,
    /// The server's context window, last time it was read (llama-server `/props`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

/// A reply line for the chat view. It carries the model and, when the server
/// reported them, the tokens in context and the window, for the context bar.
pub fn assistant_line(engine: &str, model: &str, content: Value, used: Option<u64>, window: Option<u64>) -> Value {
    let mut msg = json!({ "role": "assistant", "content": content, "model": model });
    if let Some(n) = used {
        msg["usage"] = json!({ "input_tokens": n });
    }
    if let Some(w) = window {
        msg["context_window"] = json!(w);
    }
    json!({ "type": "assistant", "engine": engine, "message": msg })
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn valid_chat_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data folder: {}", e))?
        .join(DIR))
}

fn file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_chat_id(id) {
        return Err("Invalid chat id".into());
    }
    Ok(dir(app)?.join(format!("{}.json", id)))
}

pub fn new_chat(engine_id: &str, project_path: &str, model: &str) -> EngineChat {
    let t = now_secs();
    EngineChat {
        id: uuid::Uuid::new_v4().to_string(),
        engine_id: engine_id.to_string(),
        project_path: project_path.to_string(),
        model: model.to_string(),
        created_at: t,
        updated_at: t,
        ..Default::default()
    }
}

pub fn load(app: &AppHandle, id: &str) -> Result<EngineChat, String> {
    let p = file(app, id)?;
    let text = std::fs::read_to_string(&p).map_err(|_| "That chat wasn't found".to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("That chat's file is damaged: {}", e))
}

pub fn save(app: &AppHandle, chat: &EngineChat) -> Result<(), String> {
    let p = file(app, &chat.id)?;
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| format!("Could not create the chats folder: {}", e))?;
    }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string(chat).map_err(|e| e.to_string())?)
        .map_err(|e| format!("Could not save the chat: {}", e))?;
    std::fs::rename(&tmp, &p).map_err(|e| format!("Could not save the chat: {}", e))
}

fn norm_path(p: &str) -> String {
    p.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

pub fn engine_tag(engine_id: &str) -> String {
    format!("custom:{}", engine_id)
}

/// A chat as a Chats list entry (same fields as Session)
pub fn to_session(chat: &EngineChat) -> Value {
    let project_id: String = chat
        .project_path
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let first = chat.turns.iter().find(|t| t.role == "user").map(|t| t.text.clone());
    json!({
        "id": chat.id,
        "project_id": project_id,
        "project_path": chat.project_path,
        "created_at": chat.created_at,
        "first_message": first,
        "title": chat.title,
        "last_activity": chat.updated_at,
        "engine": engine_tag(&chat.engine_id),
    })
}

/// A chat's turns as Claude-shaped history lines
pub fn to_history(chat: &EngineChat) -> Vec<Value> {
    let engine = engine_tag(&chat.engine_id);
    let mut out = Vec::new();
    for t in &chat.turns {
        if t.role == "user" {
            out.push(json!({
                "type": "user", "engine": engine,
                "message": { "role": "user", "content": [{ "type": "text", "text": t.text }] }
            }));
            if !t.attached_note.is_empty() {
                out.push(json!({ "type": "system", "subtype": "notice", "engine": engine, "result": t.attached_note }));
            }
            continue;
        }
        out.extend(t.steps.iter().cloned());
        let mut content = Vec::new();
        if !t.thinking.trim().is_empty() {
            content.push(json!({ "type": "thinking", "thinking": t.thinking }));
        }
        if !t.text.trim().is_empty() {
            content.push(json!({ "type": "text", "text": t.text }));
        }
        if !content.is_empty() {
            out.push(assistant_line(&engine, &chat.model, json!(content), t.context_tokens, chat.context_window));
        }
    }
    out
}

/// Custom-engine chats started in a project folder, newest first
#[tauri::command]
pub async fn engine_chats_list(app: AppHandle, project_path: String) -> Result<Vec<Value>, String> {
    let d = dir(&app)?;
    let want = norm_path(&project_path);
    tokio::task::spawn_blocking(move || {
        let mut chats: Vec<EngineChat> = Vec::new();
        let Ok(rd) = std::fs::read_dir(&d) else { return Ok(vec![]) };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().map_or(true, |e| e != "json") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            let Ok(chat) = serde_json::from_str::<EngineChat>(&text) else { continue };
            if norm_path(&chat.project_path) == want && !chat.turns.is_empty() {
                chats.push(chat);
            }
        }
        chats.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(chats.iter().map(to_session).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn engine_chat_history(app: AppHandle, chat_id: String) -> Result<Vec<Value>, String> {
    Ok(to_history(&load(&app, &chat_id)?))
}


// ---------------------------------------------------------------------------
// Running a prompt on a custom engine
// ---------------------------------------------------------------------------

use super::dfo_engines::{self as engines, EngineKind};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::Emitter;
use tokio::sync::Notify;

/// Runs in flight: run tag -> (chat id, stop signal)
#[derive(Default)]
pub struct EngineRuns {
    runs: Mutex<HashMap<String, (String, Arc<Notify>)>>,
}

impl EngineRuns {
    /// Claim a chat for one run. Err if the chat already has one.
    pub fn start(&self, run_tag: &str, chat_id: &str) -> Result<Arc<Notify>, String> {
        let mut runs = self.runs.lock().unwrap();
        if runs.values().any(|(c, _)| c == chat_id) {
            return Err("This chat is still working on the last prompt".into());
        }
        let n = Arc::new(Notify::new());
        runs.insert(run_tag.to_string(), (chat_id.to_string(), n.clone()));
        Ok(n)
    }
    pub fn end(&self, run_tag: &str) {
        self.runs.lock().unwrap().remove(run_tag);
    }
    pub fn is_running(&self, chat_id: &str) -> bool {
        self.runs.lock().unwrap().values().any(|(c, _)| c == chat_id)
    }
    pub fn stop(&self, run_tag: &str) -> bool {
        match self.runs.lock().unwrap().get(run_tag) {
            Some((_, n)) => {
                n.notify_one();
                true
            }
            None => false,
        }
    }
}

fn valid_tag(tag: &str) -> bool {
    !tag.is_empty() && tag.len() <= 80 && tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 200 && !m.chars().any(|c| c.is_control())
}

/// Send a prompt in a custom-engine chat (new when chat_id is empty). The
/// reply arrives on `claude-output:run:<tag>`, the end on
/// `claude-complete:run:<tag>`. Returns the chat id.
#[tauri::command]
pub async fn engine_send(
    app: AppHandle,
    engine_id: String,
    project_path: String,
    chat_id: Option<String>,
    prompt: String,
    run_tag: String,
    model: Option<String>,
) -> Result<String, String> {
    if !valid_tag(&run_tag) {
        return Err("Invalid run tag".into());
    }
    if !std::path::Path::new(&project_path).is_dir() {
        return Err(format!("Project directory not found: {}", project_path));
    }
    let e = engines::find_engine(&app, &engine_id)
        .ok_or("This engine isn't in Settings > Engines any more, so the chat can't continue")?;
    let picked = model.filter(|m| !m.is_empty());
    if let Some(m) = &picked {
        if !valid_model(m) {
            return Err("Invalid model name".into());
        }
    }
    let mut chat = match chat_id.filter(|c| !c.is_empty()) {
        Some(id) => {
            let c = load(&app, &id)?;
            if c.engine_id != engine_id {
                return Err("This chat belongs to another engine".into());
            }
            c
        }
        None => new_chat(&engine_id, &project_path, ""),
    };
    let engine = engine_tag(&engine_id);

    // DFO fork (12.31.26): `/rename <name>` names the chat; the model never sees it
    if let Some(arg) = super::dfo_autotitle::rename_arg(&prompt) {
        let out = |v: Value| {
            let _ = app.emit(&format!("claude-output:run:{}", run_tag), v.to_string());
        };
        out(json!({ "type": "system", "subtype": "init", "engine": engine, "session_id": chat.id,
                    "model": chat.model, "cwd": project_path }));
        let ok = match arg {
            Ok(name) => {
                chat.title = Some(name.clone());
                if chat.project_path.is_empty() {
                    chat.project_path = project_path.clone();
                }
                save(&app, &chat)?;
                let _ = app.emit(
                    super::dfo_autotitle::TITLE_CHANGED_EVENT,
                    super::dfo_autotitle::TitleChanged { session_id: chat.id.clone(), title: name.clone() },
                );
                out(json!({ "type": "system", "subtype": "notice", "engine": engine, "result": format!("Renamed this chat to \"{}\".", name) }));
                true
            }
            Err(msg) => {
                out(json!({ "type": "system", "subtype": "error", "engine": engine, "result": msg }));
                false
            }
        };
        let _ = app.emit(&format!("claude-complete:run:{}", run_tag), ok);
        return Ok(chat.id);
    }

    match e.kind {
        Some(EngineKind::Openai) => {
            let model = super::dfo_openai::choose_model(&e, picked.as_deref().or(Some(chat.model.as_str()))).await?;
            chat.model = model.clone();
            let runs = app.state::<EngineRuns>();
            let cancel = runs.start(&run_tag, &chat.id)?;
            let _ = app.emit(
                &format!("claude-output:run:{}", run_tag),
                json!({ "type": "system", "subtype": "init", "engine": engine, "session_id": chat.id,
                        "model": model, "cwd": project_path }).to_string(),
            );
            let id = chat.id.clone();
            let app2 = app.clone();
            let tag = run_tag.clone();
            tokio::spawn(async move {
                super::dfo_openai::run_turn(app2.clone(), e, chat, prompt, tag.clone(), cancel).await;
                app2.state::<EngineRuns>().end(&tag);
            });
            Ok(id)
        }
        Some(EngineKind::Acp) => super::dfo_acp::send(app, e, chat, prompt, run_tag).await,
        None => Err("This engine has no plug type".into()),
    }
}

/// Stop a running reply (the Stop button)
#[tauri::command]
pub async fn engine_interrupt(app: AppHandle, run_tag: String) -> Result<(), String> {
    let stopped = app.state::<EngineRuns>().stop(&run_tag) || super::dfo_acp::stop(&app, &run_tag).await;
    if !stopped && valid_tag(&run_tag) {
        // Nothing running: make sure the chat stops waiting
        let _ = app.emit(&format!("claude-complete:run:{}", run_tag), false);
    }
    Ok(())
}

/// The chat view closed (ends an ACP agent's process; nothing for chat models)
#[tauri::command]
pub async fn engine_close(app: AppHandle, chat_id: String) -> Result<(), String> {
    super::dfo_acp::close(&app, &chat_id).await;
    Ok(())
}

/// Delete a custom-engine chat for good (its file in Opcode's app data). Refused while a reply runs.
#[tauri::command]
pub async fn engine_chat_delete(app: AppHandle, chat_id: String) -> Result<(), String> {
    let p = file(&app, &chat_id)?;
    if app.state::<EngineRuns>().is_running(&chat_id) {
        return Err("This chat is still answering. Stop it first, then delete.".into());
    }
    super::dfo_acp::close(&app, &chat_id).await;
    match std::fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not delete the chat: {}", e)),
    }
}

/// Models a custom engine offers, for the picker (empty for ACP agents)
#[tauri::command]
pub async fn engine_list_models(app: AppHandle, engine_id: String) -> Result<Vec<String>, String> {
    let e = engines::find_engine(&app, &engine_id).ok_or("No engine with that id")?;
    match e.kind {
        Some(EngineKind::Openai) => super::dfo_openai::list_models(&e).await,
        _ => Ok(vec![]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_and_session_shape() {
        let mut c = new_chat("abc", r"C:\x\Vault", "qwen");
        c.turns.push(Turn { role: "user".into(), text: "hi".into(), ..Default::default() });
        c.turns.push(Turn { role: "assistant".into(), text: "hello".into(), thinking: "hmm".into(), ..Default::default() });
        let h = to_history(&c);
        assert_eq!(h.len(), 2);
        assert_eq!(h[0]["type"], "user");
        assert_eq!(h[1]["message"]["content"][0]["type"], "thinking");
        assert_eq!(h[1]["message"]["content"][1]["text"], "hello");
        let s = to_session(&c);
        assert_eq!(s["engine"], "custom:abc");
        assert_eq!(s["first_message"], "hi");
        assert_eq!(s["project_id"], "C--x-Vault");
        assert!(valid_chat_id(&c.id));
        assert!(!valid_chat_id("../x"));
    }
}
