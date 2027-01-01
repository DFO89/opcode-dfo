//! DFO fork (12.30.26): Codex as a second chat engine.
//!
//! Each Codex chat gets one long-lived `codex app-server` child (JSON-RPC,
//! one JSON object per line over stdio). Codex events are translated into the
//! same Claude-shaped stream-json lines Opcode already renders, and emitted on
//! the same run-tagged channels (`claude-output|complete:run:<tag>`), so the
//! chat view, step groups, Copy, the stall notice and Stop need no Codex path.
//!
//! Approval requests (file edits, commands) become a `codex_approval` line
//! that the chat shows as a yes/no card. Every thread starts or resumes with
//! `approvalsReviewer: "user"`, so the AI auto-reviewer never answers for DFO.
//!
//! A shared utility app-server (no chat attached) serves the chat list
//! (`thread/list`) and history (`thread/read`).

#![allow(dead_code)] // commands are registered from main.rs, not the lib

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

const APPROVALS_REVIEWER: &str = "user";

// DFO fork (12.30.26): Quick chat, a cheap Codex chat for small asks. Same
// app-server path, but a small fast model at low effort, and no project docs
// (the ~38 KB ClaudeVault AGENTS.md) riding along: `project_doc_max_bytes = 0`
// drops them, and a short rules block goes in as developer instructions.
// Sandbox, approvals and hooks (the read-only vault guard runs from
// ~/.codex/hooks.json, not AGENTS.md) are untouched.
pub const QUICK_MODEL: &str = "gpt-6-luna";
pub const QUICK_EFFORT: &str = "low";
pub const QUICK_SOURCE: &str = "opcode-quick";
/// DFO's rules block, as written. `{BASTION}` becomes the read-only vault's
/// full path at run time (built from the home folder, so no username is in
/// the public repo).
const QUICK_RULES_TEMPLATE: &str = "You are DFO's quick-chat assistant. Call him DFO, never his legal name. Lead with the point, short and plain, everyday analogies. Never use em dashes. Bullets for brainstorms. Code blocks for anything he'll copy. Don't make up details; say when you don't know. Bastion_R ({BASTION}) is read-only. For big file work, suggest switching to a full Codex chat.";

pub fn quick_rules() -> String {
    let bastion = dirs::home_dir()
        .map(|h| h.join("Bastion_R_Local").to_string_lossy().into_owned())
        .unwrap_or_else(|| "Bastion_R_Local in the home folder".to_string());
    QUICK_RULES_TEMPLATE.replace("{BASTION}", &bastion)
}

// DFO fork (12.31.26): Quick chats run in an empty folder, not the project.
// Codex rescans every skills folder under the chat's folder on each chat start
// and each turn, and with the elevated Windows sandbox each skill file read is
// its own sandboxed request (~59 reads, 20 s to 2 min in ClaudeVault). In an
// empty folder: 0.2 s start, 1.9 s reply. One folder per project, under
// Opcode's app data, so Codex's own list-by-folder (`thread/list` with `cwd`)
// still tells which project a Quick chat came from. The folder becomes the
// chat's writable workspace; the profile's write folders, deny list, hooks and
// approvals are unchanged.
const QUICK_DIR: &str = "quick-chats";

/// The per-project folder name: the project path with every non-alphanumeric
/// character turned into `-`, lowercased (Windows paths ignore case), so one
/// project always maps to one folder.
pub fn quick_folder_name(project_path: &str) -> String {
    let trimmed = project_path.trim_end_matches(|c| c == '\\' || c == '/');
    trimmed
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect()
}

fn quick_dir_path(app: &AppHandle, project_path: &str) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data folder for Quick chats: {}", e))?;
    Ok(base.join(QUICK_DIR).join(quick_folder_name(project_path)))
}

/// The Quick chat folder for a project, created (empty) if missing.
fn quick_workspace(app: &AppHandle, project_path: &str) -> Result<String, String> {
    let dir = quick_dir_path(app, project_path)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create the Quick chat folder: {}", e))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// DFO fork (12.31.26): a Quick chat starts in its own empty folder, so it
/// needs telling where the project's files are (Proposed wording, added after
/// DFO's rules block, which stays as written).
const QUICK_PROJECT_TEMPLATE: &str = "Your working folder is an empty scratch folder. DFO's project folder is {PROJECT}: when he names a note or file, look for it there and use full paths.";

pub fn quick_instructions(project_path: &str) -> String {
    format!("{}\n\n{}", quick_rules(), QUICK_PROJECT_TEMPLATE.replace("{PROJECT}", project_path))
}

/// thread/start or thread/resume params. Quick chats add the lighter setup;
/// `project_path` is the project the chat belongs to (not its working folder).
pub fn thread_params(mut params: Value, quick: bool, starting: bool, project_path: &str) -> Value {
    params["approvalsReviewer"] = json!(APPROVALS_REVIEWER);
    if quick {
        params["model"] = json!(QUICK_MODEL);
        params["config"] = json!({ "project_doc_max_bytes": 0 });
        params["developerInstructions"] = json!(quick_instructions(project_path));
        if starting {
            params["threadSource"] = json!(QUICK_SOURCE);
        }
    }
    params
}

/// turn/start params. Quick chats always run the quick model at low effort;
/// other Codex chats take the picked model, if any.
pub fn turn_params(thread_id: &str, prompt: &str, picked_model: Option<&str>, quick: bool) -> Value {
    let mut turn = json!({
        "threadId": thread_id,
        "input": [{ "type": "text", "text": prompt, "text_elements": [] }],
    });
    if quick {
        turn["model"] = json!(QUICK_MODEL);
        turn["effort"] = json!(QUICK_EFFORT);
    } else if let Some(m) = picked_model {
        // Applies to this turn and the thread's later turns
        turn["model"] = json!(m);
    }
    turn
}
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

// ---------------------------------------------------------------------------
// Translation: Codex items/notifications -> Claude-shaped stream lines
// ---------------------------------------------------------------------------

fn assistant(content: Value) -> Value {
    json!({
        "type": "assistant",
        "engine": "codex",
        "message": { "role": "assistant", "content": content }
    })
}

fn user(content: Value) -> Value {
    json!({
        "type": "user",
        "engine": "codex",
        "message": { "role": "user", "content": content }
    })
}

fn tool_pair(id: &str, name: &str, input: Value, output: String, is_error: bool) -> Vec<Value> {
    vec![
        assistant(json!([{ "type": "tool_use", "id": id, "name": name, "input": input }])),
        user(json!([{
            "type": "tool_result",
            "tool_use_id": id,
            "content": output,
            "is_error": is_error
        }])),
    ]
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

fn status_note(status: &str) -> Option<&'static str> {
    match status {
        "declined" => Some("Declined by DFO."),
        "failed" => Some("Failed."),
        _ => None,
    }
}

/// Plain label for a fileChange kind: add, update, delete.
fn change_kind(change: &Value) -> String {
    change
        .get("kind")
        .and_then(|k| k.get("type"))
        .and_then(|t| t.as_str())
        .unwrap_or("update")
        .to_string()
}

/// One finished Codex item as zero or more Claude-shaped lines. Used for live
/// turns (on `item/completed`) and for history (`thread/read`).
pub fn item_to_messages(item: &Value) -> Vec<Value> {
    let id = str_of(item, "id");
    match str_of(item, "type") {
        "userMessage" => {
            let text: Vec<String> = item
                .get("content")
                .and_then(|c| c.as_array())
                .map(|parts| {
                    parts
                        .iter()
                        .filter(|p| str_of(p, "type") == "text")
                        .map(|p| str_of(p, "text").to_string())
                        .collect()
                })
                .unwrap_or_default();
            let text = text.join("\n");
            if text.trim().is_empty() {
                return vec![];
            }
            vec![user(json!([{ "type": "text", "text": text }]))]
        }
        "agentMessage" => {
            let text = str_of(item, "text");
            if text.trim().is_empty() {
                return vec![];
            }
            vec![assistant(json!([{ "type": "text", "text": text }]))]
        }
        "reasoning" => {
            let mut parts: Vec<String> = Vec::new();
            for key in ["summary", "content"] {
                if let Some(arr) = item.get(key).and_then(|v| v.as_array()) {
                    for p in arr {
                        if let Some(s) = p.as_str() {
                            if !s.trim().is_empty() {
                                parts.push(s.to_string());
                            }
                        }
                    }
                }
                if !parts.is_empty() {
                    break; // summary is enough when present
                }
            }
            if parts.is_empty() {
                return vec![];
            }
            vec![assistant(json!([{ "type": "thinking", "thinking": parts.join("\n\n") }]))]
        }
        "commandExecution" => {
            let status = str_of(item, "status");
            let mut output = item
                .get("aggregatedOutput")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let exit = item.get("exitCode").and_then(|v| v.as_i64());
            if let Some(note) = status_note(status) {
                if !output.is_empty() {
                    output.push('\n');
                }
                output.push_str(note);
            }
            let is_error = status == "failed" || status == "declined" || exit.map_or(false, |c| c != 0);
            tool_pair(
                id,
                "Bash",
                json!({ "command": str_of(item, "command") }),
                output,
                is_error,
            )
        }
        "fileChange" => {
            let status = str_of(item, "status");
            let changes = item.get("changes").and_then(|c| c.as_array()).cloned().unwrap_or_default();
            let mut out = Vec::new();
            for (n, change) in changes.iter().enumerate() {
                let tool_id = format!("{}:{}", id, n);
                let result = status_note(status).unwrap_or("Applied.").to_string();
                out.extend(tool_pair(
                    &tool_id,
                    "codex_patch",
                    json!({
                        "file_path": str_of(change, "path"),
                        "kind": change_kind(change),
                        "diff": str_of(change, "diff"),
                    }),
                    result,
                    status == "failed" || status == "declined",
                ));
            }
            out
        }
        "mcpToolCall" => {
            let name = format!("mcp__{}__{}", str_of(item, "server"), str_of(item, "tool"));
            let is_error = item.get("error").map_or(false, |e| !e.is_null());
            let output = if is_error {
                item.get("error").map(|e| e.to_string()).unwrap_or_default()
            } else {
                item.get("result").map(|r| r.to_string()).unwrap_or_default()
            };
            tool_pair(
                id,
                &name,
                item.get("arguments").cloned().unwrap_or(json!({})),
                output,
                is_error,
            )
        }
        "webSearch" => tool_pair(
            id,
            "WebSearch",
            json!({ "query": str_of(item, "query") }),
            String::new(),
            false,
        ),
        _ => vec![],
    }
}

/// A saved Codex thread (from `thread/read` with turns) as chat history.
pub fn thread_to_history(thread: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(turns) = thread.get("turns").and_then(|t| t.as_array()) {
        for turn in turns {
            if let Some(items) = turn.get("items").and_then(|i| i.as_array()) {
                for item in items {
                    out.extend(item_to_messages(item));
                }
            }
        }
    }
    out
}

/// Codex thread metadata as an Opcode chat list entry (same fields as Session).
pub fn thread_to_session(thread: &Value, project_path: &str) -> Value {
    let project_id: String = project_path
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let created = thread.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(0);
    let updated = thread.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(created);
    let name = thread.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty());
    let preview = str_of(thread, "preview");
    json!({
        "id": str_of(thread, "id"),
        "project_id": project_id,
        "project_path": project_path,
        "created_at": created,
        "first_message": if preview.is_empty() { Value::Null } else { json!(preview) },
        "title": name,
        "last_activity": updated,
        "engine": "codex",
    })
}

/// Per-turn translation state. Pure, so it can be tested without a process.
#[derive(Default)]
pub struct Translator {
    /// fileChange / commandExecution items seen in `item/started`, by id, so
    /// an approval request (which only carries itemId) can name the file
    items: HashMap<String, Value>,
    last_text: String,
    started: Option<Instant>,
    /// Approval requests already answered by Opcode (request id as string)
    answered: Vec<String>,
}

pub enum Translated {
    Lines(Vec<Value>),
    /// The turn is over: lines to emit, then completion (success flag)
    Done(Vec<Value>, bool),
}

impl Translator {
    pub fn begin(&mut self) {
        *self = Translator { started: Some(Instant::now()), ..Default::default() };
    }

    pub fn mark_answered(&mut self, request_id: &Value) {
        self.answered.push(request_id.to_string());
    }

    pub fn on_notification(&mut self, method: &str, params: &Value) -> Translated {
        match method {
            "item/started" => {
                if let Some(item) = params.get("item") {
                    let t = str_of(item, "type");
                    if t == "fileChange" || t == "commandExecution" {
                        self.items.insert(str_of(item, "id").to_string(), item.clone());
                    }
                }
                Translated::Lines(vec![])
            }
            "item/completed" => {
                let Some(item) = params.get("item") else { return Translated::Lines(vec![]) };
                match str_of(item, "type") {
                    // The prompt is already on screen (the chat adds it on send)
                    "userMessage" => Translated::Lines(vec![]),
                    t => {
                        if t == "agentMessage" {
                            let text = str_of(item, "text");
                            if !text.trim().is_empty() {
                                self.last_text = text.to_string();
                            }
                        }
                        Translated::Lines(item_to_messages(item))
                    }
                }
            }
            "serverRequest/resolved" => {
                let rid = params.get("requestId").cloned().unwrap_or(Value::Null);
                if self.answered.contains(&rid.to_string()) {
                    return Translated::Lines(vec![]);
                }
                // Resolved without DFO's answer (e.g. the turn was stopped)
                Translated::Lines(vec![json!({
                    "type": "codex_approval_resolved",
                    "request_id": rid,
                    "decision": Value::Null,
                })])
            }
            "error" => {
                if params.get("willRetry").and_then(|v| v.as_bool()).unwrap_or(false) {
                    return Translated::Lines(vec![]);
                }
                let msg = params
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("Codex reported an error.");
                Translated::Lines(vec![system_notice("error", &format!("Codex: {}", msg))])
            }
            "turn/completed" => {
                let turn = params.get("turn").cloned().unwrap_or(json!({}));
                let status = str_of(&turn, "status");
                let ok = status == "completed";
                let duration_ms = turn
                    .get("durationMs")
                    .and_then(|v| v.as_u64())
                    .or_else(|| self.started.map(|s| s.elapsed().as_millis() as u64))
                    .unwrap_or(0);
                let mut lines = Vec::new();
                if status == "failed" {
                    let msg = turn
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("The turn failed.");
                    lines.push(json!({
                        "type": "result",
                        "subtype": "error_during_execution",
                        "is_error": true,
                        "engine": "codex",
                        "duration_ms": duration_ms,
                        "result": msg,
                    }));
                } else if ok {
                    lines.push(json!({
                        "type": "result",
                        "subtype": "success",
                        "is_error": false,
                        "engine": "codex",
                        "duration_ms": duration_ms,
                        "result": self.last_text,
                    }));
                }
                Translated::Done(lines, ok)
            }
            _ => Translated::Lines(vec![]),
        }
    }

    /// A server -> client request. Approvals become a card line; anything else
    /// gets `None` (the caller answers it with an error so Codex never hangs).
    pub fn on_server_request(&mut self, id: &Value, method: &str, params: &Value) -> Option<Value> {
        let thread_id = str_of(params, "threadId");
        match method {
            "item/fileChange/requestApproval" => {
                let item = self.items.get(str_of(params, "itemId"));
                let changes: Vec<Value> = item
                    .and_then(|i| i.get("changes"))
                    .and_then(|c| c.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|c| {
                                json!({
                                    "path": str_of(c, "path"),
                                    "kind": change_kind(c),
                                    "diff": str_of(c, "diff"),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Some(json!({
                    "type": "codex_approval",
                    "request_id": id,
                    "thread_id": thread_id,
                    "kind": "fileChange",
                    "changes": changes,
                    "reason": params.get("reason").cloned().unwrap_or(Value::Null),
                    "grant_root": params.get("grantRoot").cloned().unwrap_or(Value::Null),
                }))
            }
            "item/commandExecution/requestApproval" => {
                let item = self.items.get(str_of(params, "itemId"));
                let command = params
                    .get("command")
                    .and_then(|c| c.as_str())
                    .filter(|c| !c.is_empty())
                    .or_else(|| item.and_then(|i| i.get("command")).and_then(|c| c.as_str()))
                    .unwrap_or("")
                    .to_string();
                // DFO fork (12.31.26): Codex's proposed "allow commands like
                // this from now on" rule, offered as the card's Always button
                let always: Vec<String> = params
                    .get("proposedExecpolicyAmendment")
                    .and_then(|a| a.as_array())
                    .map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                Some(json!({
                    "type": "codex_approval",
                    "request_id": id,
                    "thread_id": thread_id,
                    "kind": "commandExecution",
                    "command": command,
                    "cwd": params.get("cwd").cloned().unwrap_or(Value::Null),
                    "reason": params.get("reason").cloned().unwrap_or(Value::Null),
                    "always_prefix": if always.is_empty() { Value::Null } else { json!(always) },
                    "actions": params.get("commandActions").cloned().unwrap_or(Value::Null),
                }))
            }
            _ => None,
        }
    }
}

/// DFO fork (12.31.26): the card's proposed "always allow" rule, if it's
/// narrow enough to offer. A shell or interpreter alone, or one ending on a
/// "run what follows" switch (`pwsh -Command`, `cmd /c`, `python -c`), would
/// allow almost anything forever, so it gets no Always button.
pub fn always_rule_of(card: &Value) -> Option<Vec<String>> {
    let rule: Vec<String> = card
        .get("always_prefix")?
        .as_array()?
        .iter()
        .filter_map(|s| s.as_str().map(String::from))
        .collect();
    if rule.len() < 2 || rule.iter().any(|t| t.trim().is_empty()) {
        return None;
    }
    let first = rule[0].rsplit(['\\', '/']).next().unwrap_or("").to_lowercase();
    let first = first.trim_end_matches(".exe").trim_end_matches(".cmd");
    const RUNNERS: &[&str] = &[
        "powershell", "pwsh", "cmd", "bash", "sh", "wsl", "python", "python3", "py", "node", "npx", "npm", "bun",
        "uv", "git", "start", "rundll32",
    ];
    const SWITCHES: &[&str] = &["-command", "-c", "/c", "/k", "-e", "-encodedcommand", "-ec", "-m", "-x", "eval"];
    if RUNNERS.contains(&first) {
        let last = rule.last().unwrap().to_lowercase();
        if rule.len() < 3 || SWITCHES.contains(&last.as_str()) {
            return None;
        }
    }
    Some(rule)
}

/// DFO fork (12.31.26): the prompt asks for Perplexity (`/ask-perplexity` or
/// "ask Perplexity"), so Opcode starts the bridge before the turn. The Codex
/// sandbox can't start it: Comet has to run as DFO to use his saved login.
pub fn wants_perplexity(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    p.contains("/ask-perplexity") || p.contains("ask perplexity")
}

/// Run the bridge script (`start` | `stop`) as DFO, outside Codex's sandbox.
async fn perplexity_bridge(app: &AppHandle, action: &str) -> Result<String, String> {
    let script = super::dfo_engines::vault_path(app)
        .ok_or("Opcode doesn't know where the work vault is")?
        .join(".claude")
        .join("skills")
        .join("ask-perplexity")
        .join("bridge.ps1");
    if !script.is_file() {
        return Err(format!("the bridge script isn't at {}", script.display()));
    }
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script)
        .arg(action)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| "the bridge script took over 30 seconds".to_string())?
        .map_err(|e| format!("couldn't run the bridge script: {}", e))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        Ok(text)
    } else {
        Err(if text.is_empty() { String::from_utf8_lossy(&out.stderr).trim().to_string() } else { text })
    }
}

/// App-wide event carrying Codex's plan usage (not tied to one chat: the
/// update can arrive after a turn ends, when the chat's channel is closed)
pub const RATE_LIMITS_EVENT: &str = "codex-rate-limits";

/// Codex's rate-limit snapshot (`account/rateLimits/updated` params.rateLimits,
/// or `account/rateLimits/read` result.rateLimits) as the status bar's reading:
/// `{engine, five_hour, seven_day, plan_type}`, each window
/// `{utilization (0..1), resetsAt (unix secs)}` like Claude's rate_limit_event.
/// Windows are placed by length (a day or less = 5-hour, longer = weekly);
/// without a length, primary = 5-hour and secondary = weekly. `None` when the
/// snapshot has neither window.
pub fn rate_limits_reading(snapshot: &Value) -> Option<Value> {
    let mut five_hour = Value::Null;
    let mut seven_day = Value::Null;
    for (key, default_short) in [("primary", true), ("secondary", false)] {
        let Some(w) = snapshot.get(key).filter(|w| w.is_object()) else { continue };
        let Some(used) = w.get("usedPercent").and_then(|v| v.as_f64()) else { continue };
        let short = match w.get("windowDurationMins").and_then(|v| v.as_i64()) {
            Some(mins) => mins <= 24 * 60,
            None => default_short,
        };
        let reading = json!({
            "utilization": (used / 100.0).clamp(0.0, 1.0),
            "resetsAt": w.get("resetsAt").cloned().unwrap_or(Value::Null),
        });
        let slot = if short { &mut five_hour } else { &mut seven_day };
        if slot.is_null() {
            *slot = reading;
        }
    }
    if five_hour.is_null() && seven_day.is_null() {
        return None;
    }
    Some(json!({
        "engine": "codex",
        "five_hour": five_hour,
        "seven_day": seven_day,
        "plan_type": snapshot.get("planType").cloned().unwrap_or(Value::Null),
    }))
}

fn system_notice(subtype: &str, text: &str) -> Value {
    json!({ "type": "system", "subtype": subtype, "engine": "codex", "result": text })
}

// ---------------------------------------------------------------------------
// Finding codex.exe
// ---------------------------------------------------------------------------

const WIN_TRIPLE: &str = "x86_64-pc-windows-msvc";

/// The native codex binary plus the env vars the npm launcher would have set.
fn find_codex_binary() -> Result<(PathBuf, Vec<(String, String)>), String> {
    let mut npm_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(out) = crate::claude_binary::hidden_std_command("where").arg("codex").output() {
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let p = PathBuf::from(line.trim());
            if p.extension().map_or(false, |e| e.eq_ignore_ascii_case("exe")) && p.exists() {
                return Ok((p, vec![]));
            }
            if let Some(dir) = p.parent() {
                if !npm_dirs.contains(&dir.to_path_buf()) {
                    npm_dirs.push(dir.to_path_buf());
                }
            }
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let d = Path::new(&appdata).join("npm");
        if !npm_dirs.contains(&d) {
            npm_dirs.push(d);
        }
    }
    for dir in npm_dirs {
        let pkg_root = dir.join("node_modules").join("@openai").join("codex");
        let candidates = [
            pkg_root
                .join("node_modules")
                .join("@openai")
                .join("codex-win32-x64")
                .join("vendor")
                .join(WIN_TRIPLE)
                .join("bin")
                .join("codex.exe"),
            pkg_root.join("vendor").join(WIN_TRIPLE).join("bin").join("codex.exe"),
        ];
        for c in candidates {
            if c.exists() {
                let env = vec![
                    ("CODEX_MANAGED_BY_NPM".to_string(), "1".to_string()),
                    (
                        "CODEX_MANAGED_PACKAGE_ROOT".to_string(),
                        pkg_root.to_string_lossy().to_string(),
                    ),
                ];
                return Ok((c, env));
            }
        }
    }
    Err("Codex isn't installed or couldn't be found (looked for codex.exe from the npm package).".into())
}

/// DFO fork (12.31.26): for the Engines list's Test button
pub fn codex_binary_found() -> Result<String, String> {
    find_codex_binary().map(|(p, _)| p.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// One app-server process
// ---------------------------------------------------------------------------

type Pending = std::sync::Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>;

/// The chat side of a process: which run is listening and its translator.
#[derive(Default)]
struct RunState {
    run_tag: Option<String>,
    thread_id: Option<String>,
    turn_id: Option<String>,
    translator: Translator,
    /// Close the process once the current turn ends (chat view went away)
    close_when_idle: bool,
    /// Approval cards produced so far (kept for the live test)
    cards_seen: Vec<Value>,
    /// DFO fork (12.31.26): notes-vault files to back up before a "yes" goes
    /// through, by request id
    backups: HashMap<String, Vec<PathBuf>>,
    /// DFO fork (12.31.26): the "always allow" rule each open command card
    /// may save, by request id. Kept here so the window can't send its own
    always_rules: HashMap<String, (Vec<String>, String)>,
    /// DFO fork (12.31.26): Opcode started the Perplexity bridge for this
    /// turn, so it stops it when the turn ends
    bridge_started: bool,
}

pub struct CodexProc {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    next_id: AtomicI64,
    pending: Pending,
    run: std::sync::Mutex<RunState>,
    alive: AtomicBool,
    /// The folder Codex runs in (relative paths in cards are read from here)
    cwd: String,
}

impl CodexProc {
    async fn spawn(app: Option<AppHandle>, cwd: &str, state: Option<Arc<CodexState>>) -> Result<Arc<Self>, String> {
        let (exe, env) = find_codex_binary()?;
        let mut cmd = Command::new(&exe);
        cmd.arg("app-server")
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in env {
            cmd.env(k, v);
        }
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn().map_err(|e| format!("Failed to start Codex: {}", e))?;
        let stdin = child.stdin.take().ok_or("Codex stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("Codex stdout unavailable")?;
        let stderr = child.stderr.take().ok_or("Codex stderr unavailable")?;

        let proc = Arc::new(CodexProc {
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            next_id: AtomicI64::new(1),
            pending: std::sync::Mutex::new(HashMap::new()),
            run: std::sync::Mutex::new(RunState::default()),
            alive: AtomicBool::new(true),
            cwd: cwd.to_string(),
        });

        // stderr: log only (Codex writes its own diagnostics there)
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log::debug!("codex stderr: {}", line);
            }
        });

        let reader_proc = proc.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                reader_proc.handle_line(app.as_ref(), msg).await;
            }
            reader_proc.on_exit(app.as_ref(), state.as_deref()).await;
        });

        let init = proc
            .request("initialize", json!({ "clientInfo": { "name": "opcode", "version": env!("CARGO_PKG_VERSION") } }))
            .await?;
        log::info!("codex app-server ready: {}", init);
        proc.notify("initialized", Value::Null).await?;
        Ok(proc)
    }

    async fn write(&self, msg: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await.map_err(|e| format!("Codex pipe closed: {}", e))?;
        stdin.flush().await.map_err(|e| format!("Codex pipe closed: {}", e))
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let mut msg = json!({ "jsonrpc": "2.0", "method": method });
        if !params.is_null() {
            msg["params"] = params;
        }
        self.write(&msg).await
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err("Codex process has exited".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Codex process has exited".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("Codex did not answer {} in time", method))
            }
        }
    }

    fn emit_lines(app: &AppHandle, tag: &str, lines: &[Value]) {
        for line in lines {
            let _ = app.emit(&format!("claude-output:run:{}", tag), line.to_string());
        }
    }

    async fn handle_line(self: &Arc<Self>, app: Option<&AppHandle>, msg: Value) {
        let has_id = msg.get("id").is_some();
        let method = msg.get("method").and_then(|m| m.as_str()).map(|s| s.to_string());

        // Response to one of our requests
        if has_id && method.is_none() {
            let Some(id) = msg.get("id").and_then(|v| v.as_i64()) else { return };
            if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                let res = if let Some(err) = msg.get("error") {
                    Err(err.get("message").and_then(|m| m.as_str()).unwrap_or("Codex error").to_string())
                } else {
                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                };
                let _ = tx.send(res);
            }
            return;
        }
        let Some(method) = method else { return };
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        // Server -> client request (approvals and other questions)
        if has_id {
            let id = msg.get("id").cloned().unwrap_or(Value::Null);
            let (card, tag) = {
                let mut run = self.run.lock().unwrap();
                let card = run.translator.on_server_request(&id, &method, &params);
                if let Some(c) = &card {
                    run.cards_seen.push(c.clone());
                }
                (card, run.run_tag.clone())
            };
            // DFO fork (12.31.26): Opcode's shared Bastion check runs before
            // DFO sees the card. Content is refused outright; a functionality
            // file gets a warning and a backup before a "yes" goes through.
            let card = match (card, app) {
                (Some(card), Some(app)) => match super::dfo_engines::guard_card_for(app, &card, &self.cwd) {
                    super::dfo_guard::CardGuard::Show { mut card, backups } => {
                        let flagged = !backups.is_empty()
                            || card.get("guard_note").and_then(|v| v.as_str()).map_or(false, |s| !s.is_empty());
                        let always = always_rule_of(&card);
                        let mut run = self.run.lock().unwrap();
                        if !backups.is_empty() {
                            run.backups.insert(id.to_string(), backups);
                        }
                        // No Always button on anything Opcode's Bastion check flagged
                        match always.filter(|_| !flagged) {
                            Some(rule) => {
                                let label = super::dfo_always::label_from_card(&card, &rule);
                                run.always_rules.insert(id.to_string(), (rule, label));
                            }
                            None => {
                                card["always_prefix"] = Value::Null;
                            }
                        }
                        drop(run);
                        Some(card)
                    }
                    super::dfo_guard::CardGuard::Refuse(reason) => {
                        self.run.lock().unwrap().translator.mark_answered(&id);
                        let _ = self
                            .write(&json!({ "jsonrpc": "2.0", "id": id, "result": { "decision": "decline" } }))
                            .await;
                        if let Some(tag) = &tag {
                            Self::emit_lines(app, tag, &[system_notice(
                                "notice",
                                &format!("Opcode refused a Codex change without asking: {}", super::dfo_guard::refusal(&reason)),
                            )]);
                        }
                        return;
                    }
                },
                (card, _) => card,
            };
            match (card, tag, app) {
                (Some(card), Some(tag), Some(app)) => Self::emit_lines(app, &tag, &[card]),
                (card, tag, app) => {
                    // Nobody can answer: decline approvals, refuse the rest
                    let reply = if card.is_some() {
                        json!({ "jsonrpc": "2.0", "id": id, "result": { "decision": "decline" } })
                    } else {
                        json!({ "jsonrpc": "2.0", "id": id, "error": {
                            "code": -32601,
                            "message": "Opcode can't answer this request yet"
                        }})
                    };
                    let _ = self.write(&reply).await;
                    if let (None, Some(tag), Some(app)) = (card, tag, app) {
                        Self::emit_lines(app, &tag, &[system_notice(
                            "notice",
                            &format!("Codex asked something Opcode can't show yet ({}), so it was refused.", method),
                        )]);
                    }
                }
            }
            return;
        }

        // Plan usage is account-wide: broadcast it whether or not a turn runs
        if method == "account/rateLimits/updated" {
            if let (Some(app), Some(reading)) =
                (app, params.get("rateLimits").and_then(rate_limits_reading))
            {
                let _ = app.emit(RATE_LIMITS_EVENT, reading);
            }
            return;
        }

        // Notification
        let translated = {
            let mut run = self.run.lock().unwrap();
            if method == "turn/started" {
                if let Some(tid) = params.get("turn").and_then(|t| t.get("id")).and_then(|v| v.as_str()) {
                    run.turn_id = Some(tid.to_string());
                }
            }
            // A late completion of an older turn never ends the current run
            if method == "turn/completed" {
                let done_id = params.get("turn").and_then(|t| t.get("id")).and_then(|v| v.as_str());
                if let (Some(done), Some(cur)) = (done_id, run.turn_id.as_deref()) {
                    if done != cur {
                        return;
                    }
                }
            }
            let t = run.translator.on_notification(&method, &params);
            let tag = run.run_tag.clone();
            let mut close_after = false;
            let mut stop_bridge = false;
            if let Translated::Done(..) = t {
                run.run_tag = None;
                run.turn_id = None;
                run.always_rules.clear();
                close_after = run.close_when_idle;
                stop_bridge = std::mem::take(&mut run.bridge_started);
            }
            (t, tag, close_after, stop_bridge)
        };
        let (translated, tag, close_after, stop_bridge) = translated;
        if stop_bridge {
            if let Some(app) = app {
                let app = app.clone();
                tokio::spawn(async move {
                    if let Err(e) = perplexity_bridge(&app, "stop").await {
                        log::warn!("Perplexity bridge stop failed: {}", e);
                    }
                });
            }
        }
        let (Some(app), Some(tag)) = (app, tag) else { return };
        match translated {
            Translated::Lines(lines) => Self::emit_lines(app, &tag, &lines),
            Translated::Done(lines, ok) => {
                Self::emit_lines(app, &tag, &lines);
                let _ = app.emit(&format!("claude-complete:run:{}", tag), ok);
                // DFO fork (12.31.26): Codex never names chats run through
                // app-server, so a nameless chat gets a name like Claude chats
                if ok {
                    if let Some(tid) = self.run.lock().unwrap().thread_id.clone() {
                        maybe_name_codex_thread(app.clone(), tid);
                    }
                }
                if close_after {
                    let thread_id = self.run.lock().unwrap().thread_id.clone();
                    if let Some(tid) = thread_id {
                        let state = app.state::<Arc<CodexState>>().inner().clone();
                        tokio::spawn(async move { state.close_chat(&tid).await });
                    }
                }
            }
        }
    }

    async fn on_exit(&self, app: Option<&AppHandle>, state: Option<&CodexState>) {
        self.alive.store(false, Ordering::SeqCst);
        for (_, tx) in self.pending.lock().unwrap().drain() {
            let _ = tx.send(Err("Codex process has exited".into()));
        }
        let (tag, thread_id) = {
            let mut run = self.run.lock().unwrap();
            (run.run_tag.take(), run.thread_id.clone())
        };
        if let (Some(app), Some(tag)) = (app, tag) {
            Self::emit_lines(app, &tag, &[system_notice("error", "Codex stopped unexpectedly.")]);
            let _ = app.emit(&format!("claude-complete:run:{}", tag), false);
        }
        if let (Some(state), Some(tid)) = (state, thread_id) {
            let mut chats = state.chats.lock().await;
            if chats.get(&tid).map_or(false, |p| !p.alive.load(Ordering::SeqCst)) {
                chats.remove(&tid);
            }
        }
    }

    async fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        // Closing stdin makes app-server exit on its own; kill as a backstop
        let _ = self.stdin.lock().await.shutdown().await;
        let mut child = self.child.lock().await;
        if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    }
}

// ---------------------------------------------------------------------------
// State and commands
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct CodexState {
    /// Chat processes by Codex thread id
    chats: Mutex<HashMap<String, Arc<CodexProc>>>,
    /// Shared process for listing and reading threads
    util: Mutex<Option<Arc<CodexProc>>>,
}

impl CodexState {
    async fn util(&self) -> Result<Arc<CodexProc>, String> {
        let mut guard = self.util.lock().await;
        if let Some(p) = guard.as_ref() {
            if p.alive.load(Ordering::SeqCst) {
                return Ok(p.clone());
            }
        }
        let home = dirs::home_dir().ok_or("No home directory")?;
        let p = CodexProc::spawn(None, &home.to_string_lossy(), None).await?;
        *guard = Some(p.clone());
        Ok(p)
    }

    async fn close_chat(&self, thread_id: &str) {
        let proc = self.chats.lock().await.remove(thread_id);
        if let Some(p) = proc {
            p.shutdown().await;
        }
    }
}

fn validate_dir(path: &str) -> Result<(), String> {
    if Path::new(path).is_dir() {
        Ok(())
    } else {
        Err(format!("Project directory not found: {}", path))
    }
}

fn valid_tag(tag: &str) -> bool {
    !tag.is_empty() && tag.len() <= 80 && tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A Codex model slug as `model/list` gives them (e.g. `gpt-6.3-astra`)
fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 80
        && model.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// `model/list` entries as the picker's list: visible models only,
/// `{model, name, description, is_default}`.
pub fn models_for_picker(resp: &Value) -> Vec<Value> {
    resp.get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|m| !m.get("hidden").and_then(|h| h.as_bool()).unwrap_or(false))
                .filter_map(|m| {
                    let model = m.get("model").and_then(|v| v.as_str()).filter(|v| valid_model(v))?;
                    let name = m
                        .get("displayName")
                        .and_then(|v| v.as_str())
                        .filter(|v| !v.is_empty())
                        .unwrap_or(model);
                    Some(json!({
                        "model": model,
                        "name": name,
                        "description": str_of(m, "description"),
                        "is_default": m.get("isDefault").and_then(|v| v.as_bool()).unwrap_or(false),
                    }))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Send a prompt in a Codex chat. Starts the chat (no thread id) or resumes a
/// saved one. Output arrives on `claude-output:run:<run_tag>`, the end on
/// `claude-complete:run:<run_tag>`. Returns the thread id.
#[tauri::command]
pub async fn codex_send(
    app: AppHandle,
    project_path: String,
    thread_id: Option<String>,
    prompt: String,
    run_tag: String,
    model: Option<String>,
    quick: Option<bool>,
) -> Result<String, String> {
    let quick = quick.unwrap_or(false);
    validate_dir(&project_path)?;
    if !valid_tag(&run_tag) {
        return Err("Invalid run tag".into());
    }
    // None = Codex's default (or the model the thread already uses)
    let picked_model = model.filter(|m| !m.is_empty());
    if let Some(m) = &picked_model {
        if !valid_model(m) {
            return Err("Invalid Codex model name".into());
        }
    }
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let thread_id = thread_id.filter(|t| !t.is_empty());

    let existing = match &thread_id {
        Some(tid) => state.chats.lock().await.get(tid).cloned().filter(|p| p.alive.load(Ordering::SeqCst)),
        None => None,
    };

    let (proc, tid, thread_model) = match existing {
        Some(p) => (p, thread_id.clone().unwrap(), Value::Null),
        None => {
            // Quick chats run in their own empty folder (see QUICK_DIR)
            let cwd = if quick { quick_workspace(&app, &project_path)? } else { project_path.clone() };
            let p = CodexProc::spawn(Some(app.clone()), &cwd, Some(state.clone())).await?;
            let resp = match &thread_id {
                Some(tid) => {
                    p.request(
                        "thread/resume",
                        thread_params(json!({ "threadId": tid, "cwd": cwd, "excludeTurns": true }), quick, false, &project_path),
                    )
                    .await
                }
                None => {
                    p.request("thread/start", thread_params(json!({ "cwd": cwd }), quick, true, &project_path))
                        .await
                }
            };
            let resp = match resp {
                Ok(r) => r,
                Err(e) => {
                    p.shutdown().await;
                    return Err(e);
                }
            };
            let reviewer = str_of(&resp, "approvalsReviewer");
            if !reviewer.is_empty() && reviewer != APPROVALS_REVIEWER {
                p.shutdown().await;
                return Err(format!(
                    "Codex would route approvals to '{}', not to you, so Opcode stopped.",
                    reviewer
                ));
            }
            let tid = resp
                .get("thread")
                .and_then(|t| t.get("id"))
                .and_then(|v| v.as_str())
                .ok_or("Codex did not return a thread id")?
                .to_string();
            let model = resp.get("model").cloned().unwrap_or(Value::Null);
            p.run.lock().unwrap().thread_id = Some(tid.clone());
            state.chats.lock().await.insert(tid.clone(), p.clone());
            (p, tid, model)
        }
    };

    {
        let mut run = proc.run.lock().unwrap();
        if run.run_tag.is_some() {
            return Err("Codex is still working on the last prompt".into());
        }
        run.run_tag = Some(run_tag.clone());
        run.turn_id = None;
        run.close_when_idle = false;
        run.translator.begin();
    }
    let shown_model = if quick {
        json!(QUICK_MODEL)
    } else {
        picked_model.clone().map(Value::String).unwrap_or(thread_model)
    };
    let _ = app.emit(
        &format!("claude-output:run:{}", run_tag),
        json!({
            "type": "system",
            "subtype": "init",
            "engine": "codex",
            "session_id": tid,
            "model": shown_model,
            "cwd": project_path,
        })
        .to_string(),
    );

    // DFO fork (12.31.26): `/rename <name>` renames the chat through Codex
    // and never reaches the model (it used to, and Codex faked a rename)
    if let Some(arg) = super::dfo_autotitle::rename_arg(&prompt) {
        let (subtype, note) = match arg {
            Ok(name) => match proc.request("thread/name/set", json!({ "threadId": tid, "name": name })).await {
                Ok(_) => {
                    if let Ok(mut set) = super::dfo_autotitle::handled().lock() {
                        set.insert(format!("codex:{}", tid));
                    }
                    let _ = app.emit(
                        super::dfo_autotitle::TITLE_CHANGED_EVENT,
                        super::dfo_autotitle::TitleChanged { session_id: tid.clone(), title: name.clone() },
                    );
                    ("notice", format!("Renamed this chat to \"{}\".", name))
                }
                Err(e) => ("error", format!("Opcode couldn't rename this chat: {}", e)),
            },
            Err(msg) => ("error", msg.to_string()),
        };
        CodexProc::emit_lines(&app, &run_tag, &[system_notice(subtype, &note)]);
        proc.run.lock().unwrap().run_tag = None;
        let _ = app.emit(&format!("claude-complete:run:{}", run_tag), subtype == "notice");
        return Ok(tid);
    }

    // DFO fork (12.31.26): start the Perplexity bridge as DFO before the turn
    if wants_perplexity(&prompt) {
        let note = match perplexity_bridge(&app, "start").await {
            Ok(out) => {
                // Stop it after the turn only if this turn opened it
                if !out.contains("already") {
                    proc.run.lock().unwrap().bridge_started = true;
                }
                "Opcode started the Perplexity bridge for this prompt.".to_string()
            }
            Err(e) => format!("Opcode couldn't start the Perplexity bridge: {}", e),
        };
        CodexProc::emit_lines(&app, &run_tag, &[system_notice("notice", &note)]);
    }

    let turn = turn_params(&tid, &prompt, picked_model.as_deref(), quick);
    let started = proc.request("turn/start", turn).await;
    match started {
        Ok(resp) => {
            if let Some(turn_id) = resp.get("turn").and_then(|t| t.get("id")).and_then(|v| v.as_str()) {
                let mut run = proc.run.lock().unwrap();
                if run.run_tag.as_deref() == Some(run_tag.as_str()) {
                    run.turn_id = Some(turn_id.to_string());
                }
            }
            Ok(tid)
        }
        Err(e) => {
            let opened = {
                let mut run = proc.run.lock().unwrap();
                run.run_tag = None;
                std::mem::take(&mut run.bridge_started)
            };
            if opened {
                let _ = perplexity_bridge(&app, "stop").await;
            }
            Err(e)
        }
    }
}

/// Stop the running turn (the Stop button). The chat completes when Codex
/// confirms with `turn/completed` (interrupted).
#[tauri::command]
pub async fn codex_interrupt(app: AppHandle, thread_id: String, run_tag: Option<String>) -> Result<(), String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let proc = state.chats.lock().await.get(&thread_id).cloned();
    let turn = proc.as_ref().and_then(|p| {
        let run = p.run.lock().unwrap();
        run.turn_id.clone().map(|t| (t, run.run_tag.clone()))
    });
    match (proc, turn) {
        (Some(p), Some((turn_id, _))) => {
            let r = p.request("turn/interrupt", json!({ "threadId": thread_id, "turnId": turn_id })).await;
            if r.is_err() {
                p.shutdown().await;
                return Ok(());
            }
            // Wait for Codex to confirm the turn is over, so the next prompt
            // starts clean. If it never does, end this chat's process.
            let deadline = Instant::now() + Duration::from_secs(8);
            while p.run.lock().unwrap().run_tag.is_some() {
                if Instant::now() > deadline {
                    state.close_chat(&thread_id).await;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(())
        }
        _ => {
            // Nothing running here: make sure the chat stops waiting
            if let Some(tag) = run_tag.filter(|t| valid_tag(t)) {
                let _ = app.emit(&format!("claude-complete:run:{}", tag), false);
            }
            Ok(())
        }
    }
}

/// DFO's answer on an approval card: "accept", "decline", or (DFO fork
/// 12.31.26) "always" = yes, and save Codex's proposed rule so matching
/// commands never ask again. The rule comes from the card Opcode showed, not
/// from the window.
#[tauri::command]
pub async fn codex_answer_approval(
    app: AppHandle,
    thread_id: String,
    request_id: Value,
    decision: String,
) -> Result<(), String> {
    if decision != "accept" && decision != "decline" && decision != "always" {
        return Err("Decision must be accept, always or decline".into());
    }
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let proc = state
        .chats
        .lock()
        .await
        .get(&thread_id)
        .cloned()
        .ok_or("This Codex chat is no longer running, so the request already expired")?;
    let (tag, backups, always_rule) = {
        let mut run = proc.run.lock().unwrap();
        let rule = run.always_rules.remove(&request_id.to_string());
        if decision == "always" && rule.is_none() {
            return Err("This card has no Always option".into());
        }
        run.translator.mark_answered(&request_id);
        (run.run_tag.clone(), run.backups.remove(&request_id.to_string()).unwrap_or_default(), rule)
    };
    // DFO fork (12.31.26): a "yes" to a notes-vault functionality file backs
    // it up first; if any backup fails, the answer becomes "no" (fail closed)
    let mut decision = decision;
    if decision == "accept" && !backups.is_empty() {
        if let Err(e) = super::dfo_engines::backup_all(&app, &backups) {
            decision = "decline".into();
            if let Some(tag) = &tag {
                CodexProc::emit_lines(&app, tag, &[system_notice(
                    "error",
                    &format!("The backup failed, so Opcode said no for you: {}", e),
                )]);
            }
        }
    }
    let wire = match (decision.as_str(), always_rule) {
        ("always", Some((rule, label))) => {
            // For Settings > Always allowed: plain label and date
            super::dfo_always::remember(&app, &rule, label);
            json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": rule } })
        }
        _ => json!(decision),
    };
    proc.write(&json!({ "jsonrpc": "2.0", "id": request_id, "result": { "decision": wire } }))
        .await?;
    if let Some(tag) = tag {
        CodexProc::emit_lines(&app, &tag, &[json!({
            "type": "codex_approval_resolved",
            "request_id": request_id,
            "decision": decision,
        })]);
    }
    Ok(())
}

/// The chat view closed. Ends the process now if idle, else after the turn.
#[tauri::command]
pub async fn codex_close(app: AppHandle, thread_id: String) -> Result<(), String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let proc = state.chats.lock().await.get(&thread_id).cloned();
    if let Some(p) = proc {
        let busy = {
            let mut run = p.run.lock().unwrap();
            run.close_when_idle = true;
            run.run_tag.is_some()
        };
        if !busy {
            state.close_chat(&thread_id).await;
        }
    }
    Ok(())
}

/// A Codex thread id as Codex hands them out (a UUID)
fn valid_thread_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// DFO fork (12.31.26): permanently delete a Codex or Quick chat (the Chats
/// list's trash icon, behind its confirm box). Refused while a reply runs.
/// An idle open chat's process is ended first, since Codex won't delete a
/// thread another process still has open. Gone from `codex resume` too.
#[tauri::command]
pub async fn codex_delete_thread(app: AppHandle, thread_id: String) -> Result<(), String> {
    if !valid_thread_id(&thread_id) {
        return Err("Invalid Codex chat id".into());
    }
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let open = state.chats.lock().await.get(&thread_id).cloned();
    if let Some(p) = open {
        if p.run.lock().unwrap().run_tag.is_some() {
            return Err("This chat is running right now. Stop it before deleting it.".into());
        }
        state.close_chat(&thread_id).await;
    }
    let util = state.util().await?;
    util.request("thread/delete", json!({ "threadId": thread_id })).await?;
    Ok(())
}

/// Codex chats for a project folder, shaped like Opcode's chat list entries.
#[tauri::command]
pub async fn codex_list_threads(app: AppHandle, project_path: String) -> Result<Vec<Value>, String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let util = state.util().await?;
    let mut out = Vec::new();
    for t in list_threads_in(&util, &project_path).await? {
        out.push(thread_to_session(&t, &project_path));
    }
    // DFO fork (12.31.26): the project's Quick chats live in their own folder.
    // Listed under the project they came from, tagged Quick. A Quick chat
    // started before the move (in the project folder) can show up in both
    // lists after a resume; the Quick folder's entry wins.
    if let Ok(dir) = quick_dir_path(&app, &project_path) {
        if dir.is_dir() {
            match list_threads_in(&util, &dir.to_string_lossy()).await {
                Ok(threads) => {
                    for t in threads {
                        let id = str_of(&t, "id");
                        out.retain(|s| s.get("id").and_then(|v| v.as_str()) != Some(&id[..]));
                        let mut s = thread_to_session(&t, &project_path);
                        s["engine"] = json!("quick");
                        out.push(s);
                    }
                }
                Err(e) => log::warn!("Could not list Quick chats: {}", e),
            }
        }
    }
    Ok(out)
}

/// Saved (non-ephemeral) threads whose folder is `cwd`, up to 500.
async fn list_threads_in(util: &Arc<CodexProc>, cwd: &str) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..5 {
        let resp = util
            .request(
                "thread/list",
                json!({ "cwd": cwd, "limit": 100, "sortKey": "updated_at", "cursor": cursor }),
            )
            .await?;
        if let Some(data) = resp.get("data").and_then(|d| d.as_array()) {
            for t in data {
                if t.get("ephemeral").and_then(|e| e.as_bool()).unwrap_or(false) {
                    continue;
                }
                out.push(t.clone());
            }
        }
        cursor = resp.get("nextCursor").and_then(|c| c.as_str()).map(|s| s.to_string());
        if cursor.is_none() {
            break;
        }
    }
    Ok(out)
}

/// A saved Codex chat's messages, shaped like Claude history lines.
#[tauri::command]
pub async fn codex_load_history(app: AppHandle, thread_id: String) -> Result<Vec<Value>, String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let util = state.util().await?;
    let resp = util
        .request("thread/read", json!({ "threadId": thread_id, "includeTurns": true }))
        .await?;
    Ok(thread_to_history(resp.get("thread").unwrap_or(&Value::Null)))
}

/// DFO fork (12.31.26): Codex doesn't name chats run through app-server (only
/// 3 names in `session_index.jsonl` against dozens of chats), so the Chats list
/// showed first messages. After a reply, a nameless chat gets a name from the
/// same Haiku namer Claude chats use, saved with Codex's own `thread/name/set`,
/// so Codex keeps it too. Checked once per chat per app run.
pub(crate) fn maybe_name_codex_thread(app: AppHandle, thread_id: String) {
    if !valid_thread_id(&thread_id) {
        return;
    }
    if let Ok(mut set) = super::dfo_autotitle::handled().lock() {
        if !set.insert(format!("codex:{}", thread_id)) {
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = name_codex_thread(&app, &thread_id).await {
            log::warn!("Codex auto-name skipped for {}: {}", thread_id, e);
        }
    });
}

fn thread_name(resp: &Value) -> Option<String> {
    resp.get("thread")
        .and_then(|t| t.get("name"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

async fn name_codex_thread(app: &AppHandle, thread_id: &str) -> Result<(), String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let util = state.util().await?;
    let resp = util.request("thread/read", json!({ "threadId": thread_id, "includeTurns": true })).await?;
    if thread_name(&resp).is_some() {
        return Ok(());
    }
    let lines = thread_to_history(resp.get("thread").unwrap_or(&Value::Null));
    let context = super::dfo_autotitle::opening_from_messages(&lines).ok_or("no messages to name it from")?;
    let name = super::dfo_autotitle::ask_for_name(app, &context).await?;

    // A name may have landed while the namer ran: it wins
    let now = util.request("thread/read", json!({ "threadId": thread_id, "includeTurns": false })).await?;
    if thread_name(&now).is_some() {
        return Ok(());
    }
    // The chat's own process holds the thread; fall back to the utility one
    let owner = state.chats.lock().await.get(thread_id).cloned().filter(|p| p.alive.load(Ordering::SeqCst));
    let via = owner.unwrap_or(util);
    via.request("thread/name/set", json!({ "threadId": thread_id, "name": name })).await?;
    log::info!("Auto-named Codex chat {}: {}", thread_id, name);
    let _ = app.emit(
        super::dfo_autotitle::TITLE_CHANGED_EVENT,
        super::dfo_autotitle::TitleChanged { session_id: thread_id.to_string(), title: name },
    );
    Ok(())
}

/// The Codex models this account can use, for the prompt box's picker.
#[tauri::command]
pub async fn codex_list_models(app: AppHandle) -> Result<Vec<Value>, String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let util = state.util().await?;
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..5 {
        let resp = util.request("model/list", json!({ "cursor": cursor })).await?;
        out.extend(models_for_picker(&resp));
        cursor = resp.get("nextCursor").and_then(|c| c.as_str()).map(|s| s.to_string());
        if cursor.is_none() {
            break;
        }
    }
    Ok(out)
}

/// Codex's current plan usage (5-hour and weekly), read through the utility
/// app-server so a Codex chat shows real numbers before its first turn.
/// `None` when Codex reports no windows (e.g. an API-key login).
#[tauri::command]
pub async fn codex_read_rate_limits(app: AppHandle) -> Result<Option<Value>, String> {
    let state = app.state::<Arc<CodexState>>().inner().clone();
    let util = state.util().await?;
    let resp = util
        .request("account/rateLimits/read", json!({ "excludeResetCreditDetails": true }))
        .await?;
    Ok(resp.get("rateLimits").and_then(rate_limits_reading))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(parts: &[&str]) -> Option<Vec<String>> {
        always_rule_of(&json!({ "always_prefix": parts }))
    }

    #[test]
    fn always_rule_only_when_narrow() {
        // A specific script is fine
        assert!(rule(&["powershell", "-NoProfile", "-File", "C:\\x\\bridge.ps1"]).is_some());
        assert!(rule(&["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", "Get-Date"]).is_some());
        assert!(rule(&["rg", "--files"]).is_some());
        // A shell or interpreter alone, or ending on a "run this" switch, is not
        assert!(rule(&["powershell"]).is_none());
        assert!(rule(&["pwsh.exe", "-NoProfile"]).is_none());
        assert!(rule(&["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-Command"]).is_none());
        assert!(rule(&["cmd", "/d", "/c"]).is_none());
        assert!(rule(&["python", "-I", "-c"]).is_none());
        assert!(rule(&["git", "push"]).is_none());
        assert!(rule(&["ls", ""]).is_none());
        assert!(always_rule_of(&json!({ "always_prefix": null })).is_none());
        assert!(always_rule_of(&json!({})).is_none());
    }

    #[test]
    fn perplexity_prompts_start_the_bridge() {
        assert!(wants_perplexity("/ask-perplexity what fertilizer for a spider plant?"));
        assert!(wants_perplexity("Ask Perplexity about the Codex sandbox"));
        assert!(!wants_perplexity("what does Perplexity charge?"));
        assert!(!wants_perplexity("say hi"));
    }

    #[test]
    fn rate_limits_map_to_five_hour_and_weekly() {
        let r = rate_limits_reading(&json!({
            "primary": { "usedPercent": 42, "windowDurationMins": 300, "resetsAt": 1798700000 },
            "secondary": { "usedPercent": 7, "windowDurationMins": 10080, "resetsAt": 1799200000 },
            "planType": "plus",
        }))
        .unwrap();
        assert_eq!(r["engine"], "codex");
        assert_eq!(r["five_hour"]["utilization"], 0.42);
        assert_eq!(r["five_hour"]["resetsAt"], 1798700000);
        assert_eq!(r["seven_day"]["utilization"], 0.07);
        assert_eq!(r["seven_day"]["resetsAt"], 1799200000);
        assert_eq!(r["plan_type"], "plus");
    }

    #[test]
    fn rate_limits_placed_by_length_not_slot() {
        // A weekly window reported as primary still lands on the weekly meter
        let r = rate_limits_reading(&json!({
            "primary": { "usedPercent": 30, "windowDurationMins": 10080 },
            "secondary": null,
        }))
        .unwrap();
        assert!(r["five_hour"].is_null());
        assert_eq!(r["seven_day"]["utilization"], 0.3);
        assert!(r["seven_day"]["resetsAt"].is_null());
    }

    #[test]
    fn quick_thread_drops_project_docs_and_keeps_user_approvals() {
        let start = thread_params(json!({ "cwd": "x" }), true, true, r"C:\Users\x\ClaudeVault");
        assert_eq!(start["approvalsReviewer"], "user");
        assert_eq!(start["model"], QUICK_MODEL);
        assert_eq!(start["config"]["project_doc_max_bytes"], 0);
        let dev = start["developerInstructions"].as_str().unwrap();
        assert!(dev.starts_with(&quick_rules()), "DFO's rules block stays first, as written");
        assert!(dev.contains(r"project folder is C:\Users\x\ClaudeVault"));
        assert!(!dev.contains("{PROJECT}"));
        assert!(!quick_rules().contains("{BASTION}"));
        assert!(quick_rules().contains("Bastion_R_Local) is read-only"));
        assert_eq!(start["threadSource"], QUICK_SOURCE);
        assert!(start.get("sandbox").is_none(), "sandbox stays the profile's");
        let resume = thread_params(json!({ "threadId": "t" }), true, false, "p");
        assert_eq!(resume["config"]["project_doc_max_bytes"], 0);
        assert!(resume.get("threadSource").is_none());
        // A normal Codex chat is unchanged
        let normal = thread_params(json!({ "cwd": "x" }), false, true, "p");
        assert_eq!(normal, json!({ "cwd": "x", "approvalsReviewer": "user" }));
    }

    #[test]
    fn thread_ids_are_checked_before_delete() {
        assert!(valid_thread_id("01a2cdc3-15be-71e3-9073-e4c343223d51"));
        assert!(!valid_thread_id(""));
        assert!(!valid_thread_id("../x"));
        assert!(!valid_thread_id("abc def"));
    }

    #[test]
    fn quick_folder_is_one_per_project() {
        let a = quick_folder_name(r"C:\Users\x\ClaudeVault");
        assert_eq!(a, "c--users-x-claudevault");
        // Case and a trailing slash don't make a second folder
        assert_eq!(quick_folder_name(r"c:\users\X\claudevault\"), a);
        assert_ne!(quick_folder_name(r"C:\Users\x\ArcanumVault"), a);
        // Nothing that could climb out of the quick-chats folder
        assert!(!quick_folder_name(r"..\..\evil").contains(".."));
        assert!(!quick_folder_name("a/b\\c").contains(['/', '\\']));
    }

    #[test]
    fn quick_turn_is_low_effort_on_the_quick_model() {
        let t = turn_params("t", "hi", Some("gpt-6.3-astra"), true);
        assert_eq!(t["model"], QUICK_MODEL);
        assert_eq!(t["effort"], "low");
        let n = turn_params("t", "hi", Some("gpt-6.3-astra"), false);
        assert_eq!(n["model"], "gpt-6.3-astra");
        assert!(n.get("effort").is_none());
        assert!(turn_params("t", "hi", None, false).get("model").is_none());
    }

    #[test]
    fn picker_lists_visible_models_with_default() {
        let list = models_for_picker(&json!({ "data": [
            { "id": "a", "model": "gpt-6.3-astra", "displayName": "GPT-6.3-Astra", "description": "d", "isDefault": true, "hidden": false },
            { "id": "b", "model": "gpt-old", "displayName": "Old", "isDefault": false, "hidden": true },
            { "id": "c", "model": "gpt-6-luna", "displayName": "", "isDefault": false, "hidden": false },
            { "id": "d", "model": "bad model; rm", "displayName": "Bad", "hidden": false },
        ]}));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["model"], "gpt-6.3-astra");
        assert_eq!(list[0]["is_default"], true);
        assert_eq!(list[1]["name"], "gpt-6-luna"); // no display name: the slug
    }

    #[test]
    fn model_names_are_checked() {
        assert!(valid_model("gpt-6.3-astra"));
        assert!(!valid_model(""));
        assert!(!valid_model("gpt 6"));
        assert!(!valid_model("--config=x\\y"));
    }

    #[test]
    fn rate_limits_without_windows_is_none() {
        assert!(rate_limits_reading(&json!({ "primary": null, "secondary": null })).is_none());
        assert!(rate_limits_reading(&json!({})).is_none());
    }

    fn file_item(status: &str) -> Value {
        json!({
            "type": "fileChange",
            "id": "exec-1",
            "status": status,
            "changes": [{ "path": "C:\\x\\a.md", "kind": { "type": "add" }, "diff": "hello\n" }]
        })
    }

    #[test]
    fn approval_card_names_the_file_from_item_started() {
        let mut t = Translator::default();
        t.begin();
        t.on_notification("item/started", &json!({ "item": file_item("inProgress") }));
        let card = t
            .on_server_request(
                &json!(0),
                "item/fileChange/requestApproval",
                &json!({ "threadId": "th", "itemId": "exec-1" }),
            )
            .expect("card");
        assert_eq!(card["type"], "codex_approval");
        assert_eq!(card["changes"][0]["path"], "C:\\x\\a.md");
        assert_eq!(card["changes"][0]["kind"], "add");
        assert_eq!(card["changes"][0]["diff"], "hello\n");
        assert_eq!(card["thread_id"], "th");
    }

    #[test]
    fn unknown_server_request_gets_no_card() {
        let mut t = Translator::default();
        assert!(t.on_server_request(&json!(3), "item/tool/requestUserInput", &json!({})).is_none());
    }

    #[test]
    fn command_item_becomes_bash_step() {
        let lines = item_to_messages(&json!({
            "type": "commandExecution", "id": "c1", "command": "dir",
            "aggregatedOutput": "out", "exitCode": 1, "status": "completed"
        }));
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["message"]["content"][0]["name"], "Bash");
        assert_eq!(lines[0]["message"]["content"][0]["input"]["command"], "dir");
        assert_eq!(lines[1]["message"]["content"][0]["tool_use_id"], "c1");
        assert_eq!(lines[1]["message"]["content"][0]["is_error"], true);
    }

    #[test]
    fn declined_patch_says_so() {
        let lines = item_to_messages(&file_item("declined"));
        assert_eq!(lines[0]["message"]["content"][0]["name"], "codex_patch");
        assert_eq!(lines[1]["message"]["content"][0]["content"], "Declined by DFO.");
    }

    #[test]
    fn turn_completed_emits_result_with_last_reply() {
        let mut t = Translator::default();
        t.begin();
        t.on_notification(
            "item/completed",
            &json!({ "item": { "type": "agentMessage", "id": "m", "text": "Done." } }),
        );
        match t.on_notification("turn/completed", &json!({ "turn": { "status": "completed", "durationMs": 1200 } })) {
            Translated::Done(lines, ok) => {
                assert!(ok);
                assert_eq!(lines[0]["type"], "result");
                assert_eq!(lines[0]["result"], "Done.");
                assert_eq!(lines[0]["duration_ms"], 1200);
            }
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn interrupted_turn_completes_unsuccessfully_without_result() {
        let mut t = Translator::default();
        match t.on_notification("turn/completed", &json!({ "turn": { "status": "interrupted" } })) {
            Translated::Done(lines, ok) => {
                assert!(!ok);
                assert!(lines.is_empty());
            }
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn resolved_after_own_answer_is_silent() {
        let mut t = Translator::default();
        t.mark_answered(&json!(4));
        match t.on_notification("serverRequest/resolved", &json!({ "requestId": 4 })) {
            Translated::Lines(l) => assert!(l.is_empty()),
            _ => panic!(),
        }
        match t.on_notification("serverRequest/resolved", &json!({ "requestId": 5 })) {
            Translated::Lines(l) => assert_eq!(l[0]["type"], "codex_approval_resolved"),
            _ => panic!(),
        }
    }

    #[test]
    fn history_keeps_user_and_reply_order() {
        let thread = json!({ "turns": [{ "items": [
            { "type": "userMessage", "id": "u", "content": [{ "type": "text", "text": "hi" }] },
            { "type": "reasoning", "id": "r", "summary": [], "content": [] },
            { "type": "agentMessage", "id": "a", "text": "hello" }
        ]}]});
        let h = thread_to_history(&thread);
        assert_eq!(h.len(), 2);
        assert_eq!(h[0]["type"], "user");
        assert_eq!(h[1]["message"]["content"][0]["text"], "hello");
    }

    #[test]
    fn session_entry_shape() {
        let s = thread_to_session(
            &json!({ "id": "t1", "name": null, "preview": "first", "createdAt": 10, "updatedAt": 20 }),
            "C:\\Users\\x\\Vault",
        );
        assert_eq!(s["engine"], "codex");
        assert_eq!(s["project_id"], "C--Users-x-Vault");
        assert_eq!(s["last_activity"], 20);
        assert!(s["title"].is_null());
    }

    /// Live smoke test against the real Codex install. Sends one prompt and
    /// waits for a reply. Run with:
    /// cargo test --lib dfo_codex::tests::live -- --ignored --nocapture
    /// Live: Codex answers the rate-limit read with windows Opcode can draw
    #[tokio::test]
    #[ignore]
    async fn live_rate_limits_read() {
        let home = dirs::home_dir().unwrap();
        let p = CodexProc::spawn(None, &home.to_string_lossy(), None).await.expect("spawn");
        let resp = p
            .request("account/rateLimits/read", json!({ "excludeResetCreditDetails": true }))
            .await
            .expect("account/rateLimits/read");
        println!("raw rateLimits: {}", resp["rateLimits"]);
        let reading = rate_limits_reading(&resp["rateLimits"]);
        println!("reading: {:?}", reading);
        assert!(reading.is_some(), "Codex reported no windows");
        p.shutdown().await;
    }

    /// Live: the models Codex offers this account
    #[tokio::test]
    #[ignore]
    async fn live_model_list() {
        let home = dirs::home_dir().unwrap();
        let p = CodexProc::spawn(None, &home.to_string_lossy(), None).await.expect("spawn");
        let resp = p.request("model/list", json!({})).await.expect("model/list");
        for m in resp["data"].as_array().cloned().unwrap_or_default() {
            println!(
                "model={} id={} name={} default={} hidden={} effort={} efforts={}",
                m["model"], m["id"], m["displayName"], m["isDefault"], m["hidden"],
                m["defaultReasoningEffort"], m["supportedReasoningEfforts"]
            );
        }
        println!("nextCursor={}", resp["nextCursor"]);
        p.shutdown().await;
    }

    #[tokio::test]
    #[ignore]
    async fn live_prompt_round_trip() {
        let cwd = dirs::home_dir().unwrap().join("ClaudeVault");
        let p = CodexProc::spawn(None, &cwd.to_string_lossy(), None).await.expect("spawn");
        let resp = p
            .request(
                "thread/start",
                json!({ "cwd": cwd, "approvalsReviewer": APPROVALS_REVIEWER, "ephemeral": true }),
            )
            .await
            .expect("thread/start");
        assert_eq!(str_of(&resp, "approvalsReviewer"), "user");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        println!("thread {}", tid);
        p.run.lock().unwrap().run_tag = Some("test".into());
        p.request(
            "turn/start",
            json!({ "threadId": tid, "input": [{ "type": "text", "text": "Reply with exactly: pong", "text_elements": [] }] }),
        )
        .await
        .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            if p.run.lock().unwrap().run_tag.is_none() {
                break; // turn/completed cleared it
            }
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let reply = p.run.lock().unwrap().translator.last_text.clone();
        println!("reply: {}", reply);
        assert!(reply.to_lowercase().contains("pong"));
        p.shutdown().await;
    }

    /// Live: a Quick chat knows the project folder, and thread/delete takes it
    /// off the folder's list
    #[tokio::test]
    #[ignore]
    async fn live_quick_project_path_and_delete() {
        let dir = std::env::temp_dir().join("codex-tests").join(QUICK_DIR).join("delete-test");
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let project = r"C:\Users\test\ProjectVault";
        let p = CodexProc::spawn(None, &cwd, None).await.expect("spawn");
        let resp = p
            .request("thread/start", thread_params(json!({ "cwd": cwd }), true, true, project))
            .await
            .expect("thread/start");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        p.request(
            "turn/start",
            turn_params(&tid, "Without using any tools, reply with only the full path of DFO's project folder.", None, true),
        )
        .await
        .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(120);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let reply = p.run.lock().unwrap().translator.last_text.clone();
        println!("project folder reply: {}", reply);
        assert!(reply.contains("ProjectVault"));
        p.shutdown().await;
        let util = CodexProc::spawn(None, &cwd, None).await.expect("spawn util");
        assert!(list_threads_in(&util, &cwd).await.unwrap().iter().any(|t| str_of(t, "id") == tid));
        util.request("thread/delete", json!({ "threadId": tid })).await.expect("thread/delete");
        let after = list_threads_in(&util, &cwd).await.unwrap();
        println!("listed after delete: {}", after.len());
        assert!(!after.iter().any(|t| str_of(t, "id") == tid), "deleted chat still listed");
        let read = util.request("thread/read", json!({ "threadId": tid, "includeTurns": false })).await;
        println!("thread/read after delete: {:?}", read.err());
        util.shutdown().await;
    }

    /// Live: after a reply, a chat takes a name through `thread/name/set`
    /// (the chat's own process, as auto-naming does), the name reads back,
    /// and the opening text for the namer comes out of `thread/read`.
    /// Deletes its chat after.
    #[tokio::test]
    #[ignore]
    async fn live_thread_name_set() {
        let dir = std::env::temp_dir().join("codex-tests").join("name-set");
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let p = CodexProc::spawn(None, &cwd, None).await.expect("spawn");
        let resp = p
            .request("thread/start", thread_params(json!({ "cwd": cwd }), true, true, r"C:\Users\test\ClaudeVault"))
            .await
            .expect("thread/start");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        p.request("turn/start", turn_params(&tid, "What is a good name for a pet spider? One line.", None, true))
            .await
            .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(120);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let util = CodexProc::spawn(None, &cwd, None).await.expect("util");
        let read = util.request("thread/read", json!({ "threadId": tid, "includeTurns": true })).await.expect("thread/read");
        println!("name before: {:?}", thread_name(&read));
        assert!(thread_name(&read).is_none());
        let opening = super::super::dfo_autotitle::opening_from_messages(&thread_to_history(&read["thread"])).expect("opening text");
        println!("opening text:\n{}", opening);
        assert!(opening.starts_with("User: What is a good name for a pet spider?") && opening.contains("Assistant: "));
        p.request("thread/name/set", json!({ "threadId": tid, "name": "Pet Spider Names" })).await.expect("thread/name/set");
        let after = util.request("thread/read", json!({ "threadId": tid, "includeTurns": false })).await.expect("thread/read 2");
        println!("name after: {:?}", thread_name(&after));
        assert_eq!(thread_name(&after).as_deref(), Some("Pet Spider Names"));
        let listed = list_threads_in(&util, &cwd).await.expect("thread/list");
        let row = listed.iter().find(|t| str_of(t, "id") == tid).expect("listed");
        assert_eq!(thread_to_session(row, &cwd)["title"], "Pet Spider Names");
        p.shutdown().await;
        util.request("thread/delete", json!({ "threadId": tid })).await.expect("thread/delete");
        util.shutdown().await;
    }

    /// One-off (DFO yes, 12.31.26): name every Codex chat that has no name,
    /// with the same namer new chats use. `OPCODE_CLAUDE=<path to claude>`,
    /// `OPCODE_DRY=1` to only list what it would do.
    #[tokio::test]
    #[ignore]
    async fn backfill_codex_names() {
        let claude = std::env::var("OPCODE_CLAUDE").expect("set OPCODE_CLAUDE");
        let dry = std::env::var("OPCODE_DRY").is_ok();
        let home = dirs::home_dir().unwrap().to_string_lossy().into_owned();
        let util = CodexProc::spawn(None, &home, None).await.expect("spawn");
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let resp = util.request("thread/list", json!({ "limit": 100, "sortKey": "updated_at", "cursor": cursor })).await.expect("thread/list");
            all.extend(resp["data"].as_array().cloned().unwrap_or_default());
            cursor = resp.get("nextCursor").and_then(|c| c.as_str()).map(|s| s.to_string());
            if cursor.is_none() { break; }
        }
        let (mut named, mut skipped, mut failed) = (0, 0, 0);
        println!("threads listed: {}", all.len());
        for t in &all {
            let id = str_of(t, "id").to_string();
            let cwd = str_of(t, "cwd").to_string();
            let has = t.get("name").and_then(|v| v.as_str()).map_or(false, |s| !s.trim().is_empty());
            if has || t.get("ephemeral").and_then(|e| e.as_bool()).unwrap_or(false) { skipped += 1; continue; }
            if cwd.to_lowercase().contains("\\temp\\codex-tests") { println!("SKIP test chat {}", id); skipped += 1; continue; }
            let read = match util.request("thread/read", json!({ "threadId": id, "includeTurns": true })).await {
                Ok(r) => r, Err(e) => { println!("FAIL read {}: {}", id, e); failed += 1; continue; }
            };
            let Some(opening) = super::super::dfo_autotitle::opening_from_messages(&thread_to_history(&read["thread"])) else {
                println!("SKIP empty {}", id); skipped += 1; continue;
            };
            if dry { println!("WOULD NAME {} ({} chars of opening)", id, opening.len()); continue; }
            let name = match super::super::dfo_autotitle::ask_for_name_with(&claude, &opening).await {
                Ok(n) => n, Err(e) => { println!("FAIL namer {}: {}", id, e); failed += 1; continue; }
            };
            match util.request("thread/name/set", json!({ "threadId": id, "name": name })).await {
                Ok(_) => { println!("NAMED {} -> {}", id, name); named += 1; }
                Err(e) => { println!("FAIL set {} ({}): {}", id, name, e); failed += 1; }
            }
        }
        println!("named {}, skipped {}, failed {}", named, skipped, failed);
        util.shutdown().await;
    }

    /// Live: a Quick chat in its own empty folder starts fast, replies, and
    /// `thread/list` by that folder finds it (how the Chats list shows it)
    #[tokio::test]
    #[ignore]
    async fn live_quick_chat_in_empty_folder() {
        let dir = std::env::temp_dir()
            .join("codex-tests")
            .join(QUICK_DIR)
            .join(quick_folder_name(r"C:\Users\test\ClaudeVault"));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let p = CodexProc::spawn(None, &cwd, None).await.expect("spawn");
        let t0 = Instant::now();
        let resp = p
            .request("thread/start", thread_params(json!({ "cwd": cwd }), true, true, r"C:\Users\test\ClaudeVault"))
            .await
            .expect("thread/start");
        println!("thread start: {:.1}s", t0.elapsed().as_secs_f64());
        println!("sandbox: {}", resp["sandbox"]);
        assert_eq!(resp["approvalsReviewer"], "user");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        let t1 = Instant::now();
        p.request("turn/start", turn_params(&tid, "Reply with exactly: pong", None, true))
            .await
            .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(120);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        println!("reply in {:.1}s: {}", t1.elapsed().as_secs_f64(), p.run.lock().unwrap().translator.last_text);
        let listed = list_threads_in(&p, &cwd).await.expect("thread/list");
        println!("listed in folder: {}", listed.len());
        assert!(listed.iter().any(|t| str_of(t, "id") == tid), "thread/list by folder missed the Quick chat");
        // Resume with the same folder works (reopening from Chats, after the
        // first chat's process ended)
        p.shutdown().await;
        let p2 = CodexProc::spawn(None, &cwd, None).await.expect("spawn 2");
        let r = p2
            .request("thread/resume", thread_params(json!({ "threadId": tid, "cwd": cwd, "excludeTurns": true }), true, false, r"C:\Users\test\ClaudeVault"))
            .await
            .expect("thread/resume");
        assert_eq!(r["approvalsReviewer"], "user");
        p2.shutdown().await;
    }

    /// Live smoke test for Quick chat: quick model, low effort, no AGENTS.md,
    /// hooks (the vault guard) still loaded
    #[tokio::test]
    #[ignore]
    async fn live_quick_chat() {
        let cwd = dirs::home_dir().unwrap().join("ClaudeVault");
        let p = CodexProc::spawn(None, &cwd.to_string_lossy(), None).await.expect("spawn");
        let mut params = thread_params(json!({ "cwd": cwd }), true, true, &cwd.to_string_lossy());
        params["ephemeral"] = json!(true);
        let resp = p.request("thread/start", params).await.expect("thread/start");
        println!("model: {}", resp["model"]);
        println!("approvalsReviewer: {}", resp["approvalsReviewer"]);
        println!("sandbox: {}", resp["sandbox"]);
        println!("instructionSources: {}", resp["instructionSources"]);
        assert_eq!(resp["model"], QUICK_MODEL);
        assert_eq!(resp["approvalsReviewer"], "user");
        let sources = resp["instructionSources"].as_array().cloned().unwrap_or_default();
        assert!(
            !sources.iter().any(|s| s.as_str().unwrap_or("").to_lowercase().ends_with("agents.md")),
            "AGENTS.md still loaded"
        );
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        let hooks = p.request("hooks/list", json!({ "threadId": tid })).await.expect("hooks/list");
        let listed: Vec<String> = hooks["data"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|d| d["hooks"].as_array().cloned().unwrap_or_default())
            .map(|h| format!("{} {} trust={} enabled={}", h["eventName"], h["command"], h["trustStatus"], h["enabled"]))
            .collect();
        for h in &listed {
            println!("hook: {}", h);
        }
        assert!(
            listed.iter().any(|h| h.starts_with("\"preToolUse\"") && h.contains("vault_guard.py") && h.contains("enabled=true")),
            "vault guard hook not loaded"
        );
        p.run.lock().unwrap().run_tag = Some("test".into());
        p.request("turn/start", turn_params(&tid, "Reply with exactly: pong", None, true))
            .await
            .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(120);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let reply = p.run.lock().unwrap().translator.last_text.clone();
        println!("reply: {}", reply);
        assert!(reply.to_lowercase().contains("pong"));
        let read = p.request("thread/read", json!({ "threadId": tid, "includeTurns": false })).await.expect("thread/read");
        println!("thread model: {} effort: {}", read["thread"]["model"], read["thread"]["reasoningEffort"]);
        p.shutdown().await;
    }

    /// Live: a turn that names a non-default model runs, and a resume reports it
    #[tokio::test]
    #[ignore]
    async fn live_picked_model_turn() {
        let cwd = dirs::home_dir().unwrap().join("ClaudeVault");
        let p = CodexProc::spawn(None, &cwd.to_string_lossy(), None).await.expect("spawn");
        let resp = p
            .request("thread/start", json!({ "cwd": cwd, "approvalsReviewer": APPROVALS_REVIEWER, "ephemeral": true }))
            .await
            .expect("thread/start");
        println!("start model: {}", resp["model"]);
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        let started = p
            .request(
                "turn/start",
                json!({ "threadId": tid, "model": "gpt-6-luna",
                        "input": [{ "type": "text", "text": "Reply with exactly: pong", "text_elements": [] }] }),
            )
            .await
            .expect("turn/start with model");
        println!("turn/start: {}", started);
        let deadline = Instant::now() + Duration::from_secs(120);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let reply = p.run.lock().unwrap().translator.last_text.clone();
        println!("reply: {}", reply);
        assert!(reply.to_lowercase().contains("pong"));
        let read = p.request("thread/read", json!({ "threadId": tid, "includeTurns": false })).await;
        println!("thread/read: {:?}", read.map(|r| r["thread"].clone()));
        p.shutdown().await;
    }

    /// Live Stop test: start a long reply, interrupt it, the turn must end.
    /// cargo test --bin opcode dfo_codex::tests::live_interrupt -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_interrupt_ends_turn() {
        let cwd = dirs::home_dir().unwrap().join("ClaudeVault");
        let p = CodexProc::spawn(None, &cwd.to_string_lossy(), None).await.expect("spawn");
        let resp = p
            .request("thread/start", json!({ "cwd": cwd, "approvalsReviewer": APPROVALS_REVIEWER, "ephemeral": true }))
            .await
            .expect("thread/start");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        let started = p
            .request(
                "turn/start",
                json!({ "threadId": tid, "input": [{ "type": "text", "text": "Count from 1 to 400, one number per line. No tools.", "text_elements": [] }] }),
            )
            .await
            .expect("turn/start");
        let turn_id = started["turn"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().turn_id = Some(turn_id.clone());
        tokio::time::sleep(Duration::from_secs(4)).await;
        p.request("turn/interrupt", json!({ "threadId": tid, "turnId": turn_id }))
            .await
            .expect("turn/interrupt");
        let deadline = Instant::now() + Duration::from_secs(8);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "turn did not end after interrupt");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        p.shutdown().await;
    }

    /// Live approval test: asks for a new file outside Codex's write folders
    /// (a temp test folder, not a vault), so Codex must ask. With no chat
    /// attached the request is declined, and the file must not exist after.
    /// cargo test --bin opcode dfo_codex::tests::live_approval -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_approval_is_declined() {
        let cwd = dirs::home_dir().unwrap().join("ClaudeVault");
        let target = std::env::temp_dir().join("codex-tests").join("opcode-approval-test.txt");
        let _ = std::fs::create_dir_all(target.parent().unwrap());
        assert!(!target.exists(), "remove the old test file first");
        let p = CodexProc::spawn(None, &cwd.to_string_lossy(), None).await.expect("spawn");
        let resp = p
            .request(
                "thread/start",
                json!({ "cwd": cwd, "approvalsReviewer": APPROVALS_REVIEWER, "ephemeral": true }),
            )
            .await
            .expect("thread/start");
        let tid = resp["thread"]["id"].as_str().unwrap().to_string();
        p.run.lock().unwrap().run_tag = Some("test".into());
        let prompt = format!(
            "Create a new file at {} containing exactly one line: opcode approval test, safe to delete. \
             Use apply_patch. DFO is asking for this right now and is watching for the approval prompt, \
             so attempt the write and request approval if the sandbox blocks it. Do nothing else.",
            target.display()
        );
        p.request(
            "turn/start",
            json!({ "threadId": tid, "input": [{ "type": "text", "text": prompt, "text_elements": [] }] }),
        )
        .await
        .expect("turn/start");
        let deadline = Instant::now() + Duration::from_secs(180);
        while p.run.lock().unwrap().run_tag.is_some() {
            assert!(Instant::now() < deadline, "no turn/completed in time");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let cards = p.run.lock().unwrap().cards_seen.clone();
        println!("cards: {}", serde_json::to_string_pretty(&cards).unwrap());
        println!("reply: {}", p.run.lock().unwrap().translator.last_text);
        p.shutdown().await;
        assert!(!cards.is_empty(), "Codex never asked for approval");
        assert!(cards[0].to_string().contains("opcode-approval-test.txt"), "card does not name the file");
        assert!(!target.exists(), "declined write landed anyway");
    }
}
