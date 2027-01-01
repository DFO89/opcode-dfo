//! DFO fork: automatic chat names for chats run from Opcode.
//!
//! Opcode runs Claude Code headless (`claude -p`), and headless runs never
//! write the `ai-title` line the terminal writes, so Opcode chats stayed
//! nameless unless DFO typed `/rename`. After a run finishes, this names any
//! chat that has neither a rename (`custom-title`) nor an AI title: a short
//! Haiku call writes a name from the opening messages, which is appended as a
//! normal Claude Code `ai-title` line. A rename always wins over it (the
//! display order is rename, then AI title), so a committed `/rename` sticks,
//! and the terminal's `/resume` list shows the same name.

use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

use super::dfo_sessions::{is_valid_session_id, session_has_name};

/// Event sent to the frontend after a chat got its automatic name.
pub const TITLE_CHANGED_EVENT: &str = "dfo-session-title-changed";

/// Opening text sent to the namer is capped at this many characters.
const MAX_CONTEXT_CHARS: usize = 3000;
/// Each message in that text is capped at this many characters.
const MAX_MESSAGE_CHARS: usize = 900;
/// User messages read from the start of the chat.
const MAX_USER_MESSAGES: usize = 3;
/// Stop reading the file after this many lines.
const MAX_LINES_READ: usize = 3000;
/// Names longer than this are cut.
const MAX_NAME_CHARS: usize = 70;
/// The namer is given up on after this long.
const NAMER_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TitleChanged {
    pub session_id: String,
    pub title: String,
}

/// Sessions already named (or being named) during this app run.
pub(crate) fn handled() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Starts naming a chat in the background when it has no name yet. Safe to
/// call after every run: each chat is checked once per app run.
pub(crate) fn maybe_name_session(app: AppHandle, jsonl_path: PathBuf, session_id: String) {
    if !is_valid_session_id(&session_id) {
        return;
    }
    if let Ok(mut set) = handled().lock() {
        if !set.insert(session_id.clone()) {
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = name_session(&app, &jsonl_path, &session_id).await {
            log::warn!("Auto-name skipped for {}: {}", session_id, e);
        }
    });
}

async fn name_session(app: &AppHandle, path: &Path, session_id: &str) -> Result<(), String> {
    let p = path.to_path_buf();
    let (named, context) = tokio::task::spawn_blocking(move || {
        let named = session_has_name(&p);
        let context = if named { None } else { opening_text(&p) };
        (named, context)
    })
    .await
    .map_err(|e| e.to_string())?;

    if named {
        return Ok(());
    }
    let context = context.ok_or("no messages to name it from")?;

    let name = ask_for_name(app, &context).await?;

    // A rename may have landed while the namer ran: it wins, write nothing
    let p = path.to_path_buf();
    let sid = session_id.to_string();
    let n = name.clone();
    let wrote = tokio::task::spawn_blocking(move || -> Result<bool, String> {
        if session_has_name(&p) {
            return Ok(false);
        }
        append_ai_title(&p, &sid, &n)?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())??;

    if wrote {
        log::info!("Auto-named chat {}: {}", session_id, name);
        let _ = app.emit(
            TITLE_CHANGED_EVENT,
            TitleChanged { session_id: session_id.to_string(), title: name },
        );
    }
    Ok(())
}

/// DFO fork (12.31.26): `/rename <name>` for chats Claude Code doesn't run.
/// In Codex and chat-model chats the words went to the model as a plain
/// message; Codex even answered "Renamed to ..." without renaming anything.
/// Opcode handles it instead. `None` = not a rename; `Some(Err)` = no name given.
pub fn rename_arg(prompt: &str) -> Option<Result<String, &'static str>> {
    let p = prompt.trim();
    let rest = p.strip_prefix("/rename")?;
    if !(rest.is_empty() || rest.starts_with(char::is_whitespace)) {
        return None; // "/renamefoo" is something else
    }
    let name = rest.trim().trim_matches(|c| c == '"' || c == '\'' || c == '`').trim();
    let name: String = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Some(Err("Add the name after it, like: /rename My Chat Name"));
    }
    Some(Ok(cut(&name, 200)))
}

/// The chat's opening: first few user messages and the first reply.
fn opening_text(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let reader = BufReader::new(file);
    let mut msgs: Vec<serde_json::Value> = Vec::new();
    for (i, line) in reader.lines().enumerate() {
        if i >= MAX_LINES_READ || msgs.len() >= 60 {
            break;
        }
        let Ok(line) = line else { continue };
        if !(line.contains("\"type\":\"user\"") || line.contains("\"type\":\"assistant\"")) {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
            msgs.push(v);
        }
    }
    opening_from_messages(&msgs)
}

/// The opening text from Claude-shaped chat lines (a Claude Code file, or a
/// Codex thread turned into the same shape by `thread_to_history`).
pub(crate) fn opening_from_messages(msgs: &[serde_json::Value]) -> Option<String> {
    let mut users: Vec<String> = Vec::new();
    let mut reply: Option<String> = None;

    for v in msgs {
        if users.len() >= MAX_USER_MESSAGES && reply.is_some() {
            break;
        }
        if v.get("isMeta").and_then(|m| m.as_bool()).unwrap_or(false) {
            continue;
        }
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let Some(text) = v.get("message").and_then(|m| m.get("content")).and_then(content_text)
        else {
            continue;
        };
        let text = clean_message(&text);
        if text.is_empty() {
            continue;
        }
        if kind == "user" && users.len() < MAX_USER_MESSAGES {
            users.push(cut(&text, MAX_MESSAGE_CHARS));
        } else if kind == "assistant" && reply.is_none() && !users.is_empty() {
            reply = Some(cut(&text, MAX_MESSAGE_CHARS));
        }
    }

    if users.is_empty() {
        return None;
    }
    let mut out = String::new();
    for (i, u) in users.iter().enumerate() {
        out.push_str("User: ");
        out.push_str(u);
        out.push_str("\n\n");
        if i == 0 {
            if let Some(r) = &reply {
                out.push_str("Assistant: ");
                out.push_str(r);
                out.push_str("\n\n");
            }
        }
    }
    Some(cut(out.trim(), MAX_CONTEXT_CHARS))
}

/// Plain text of a message's content (string, or the text blocks of a list).
/// Tool calls and tool results are left out.
fn content_text(content: &serde_json::Value) -> Option<String> {
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    let parts: Vec<&str> = content
        .as_array()?
        .iter()
        .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

/// Drops injected blocks (`<system-reminder>`, command wrappers, etc.) and
/// collapses whitespace. A `/command args` wrapper keeps the command and args.
fn clean_message(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let tag: String = after
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        let close = format!("</{}>", tag);
        // Injected blocks have dashed/underscored names (system-reminder,
        // command-name, local-command-stdout, pasted_content); plain tags
        // like <b> are DFO's own text and stay
        let injected = tag.contains('-') || tag.contains('_');
        if !injected || !after[tag.len()..].starts_with('>') {
            out.push('<');
            rest = after;
            continue;
        }
        let body_start = start + 1 + tag.len() + 1;
        match rest[body_start..].find(&close) {
            Some(end) => {
                let body = &rest[body_start..body_start + end];
                if tag == "command-name" || tag == "command-args" {
                    out.push(' ');
                    out.push_str(body);
                    out.push(' ');
                }
                rest = &rest[body_start + end + close.len()..];
            }
            None => {
                out.push('<');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let s: String = text.chars().take(max).collect();
        format!("{}...", s.trim_end())
    }
}

/// Runs a quick Haiku call (no tools, hooks, MCP, skills, or saved session)
/// and returns the cleaned name.
pub(crate) async fn ask_for_name(app: &AppHandle, context: &str) -> Result<String, String> {
    let claude = crate::claude_binary::find_claude_binary(app)?;
    ask_for_name_with(&claude, context).await
}

/// The namer itself, given where `claude` is (no app needed, for one-off runs)
pub(crate) async fn ask_for_name_with(claude: &str, context: &str) -> Result<String, String> {
    let prompt = format!(
        "Name this chat in 3 to 7 words, Title Case, like a note title. Name the \
         actual topic or task, not the tools used. No quotes, no ending \
         punctuation. Reply with the name only.\n\n<chat>\n{}\n</chat>",
        context
    );

    let mut cmd = super::claude::create_command_with_env(claude);
    cmd.args([
        "-p",
        "--model",
        "haiku",
        "--setting-sources",
        "project",
        "--strict-mcp-config",
        "--tools",
        "",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--output-format",
        "text",
    ])
    .current_dir(std::env::temp_dir())
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| format!("could not start namer: {}", e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(prompt.as_bytes()).await.map_err(|e| e.to_string())?;
        drop(stdin);
    }
    let output = tokio::time::timeout(NAMER_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| "namer timed out".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "namer failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    clean_name(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| "empty name".to_string())
}

/// First non-empty line, without quotes, markdown or a "Title:" label.
fn clean_name(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut s = line.trim_start_matches(['#', '*', '-', ' ']).trim().to_string();
    for label in ["Title:", "Name:", "Chat name:"] {
        if s.len() >= label.len() && s[..label.len()].eq_ignore_ascii_case(label) {
            s = s[label.len()..].trim().to_string();
        }
    }
    let s = s
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '*' | '\u{201C}' | '\u{201D}'))
        .trim_end_matches(['.', '!', ':', ';', ','])
        .trim();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        None
    } else {
        Some(cut(&s, MAX_NAME_CHARS))
    }
}

/// Appends `{"type":"ai-title",...}` exactly as Claude Code writes it.
fn append_ai_title(path: &Path, session_id: &str, name: &str) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .read(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("could not open chat file: {}", e))?;

    // Start on a fresh line if the file doesn't end with one
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut needs_newline = false;
    if len > 0 {
        let mut last = [0u8; 1];
        file.seek(SeekFrom::End(-1)).map_err(|e| e.to_string())?;
        file.read_exact(&mut last).map_err(|e| e.to_string())?;
        needs_newline = last[0] != b'\n';
    }

    // Same field order as Claude Code's own line (serde_json would sort keys)
    let quote = |s: &str| serde_json::to_string(s).map_err(|e| e.to_string());
    let entry = format!(
        "{{\"type\":\"ai-title\",\"aiTitle\":{},\"sessionId\":{}}}",
        quote(name)?,
        quote(session_id)?
    );
    let mut line = String::new();
    if needs_newline {
        line.push('\n');
    }
    line.push_str(&entry);
    line.push('\n');
    // One write call, so it can't interleave with Claude Code's own appends
    file.write_all(line.as_bytes()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_injected_blocks_keeps_commands() {
        let t = "<system-reminder>noise</system-reminder>Hello <b>there</b> \
                 <command-name>/rename</command-name><command-args>Foo</command-args>";
        assert_eq!(clean_message(t), "Hello <b>there</b> /rename Foo");
    }

    #[test]
    fn rename_command() {
        assert_eq!(rename_arg("/rename Escalation Permission Test"), Some(Ok("Escalation Permission Test".into())));
        assert_eq!(rename_arg("  /rename \"Arcanum Process: Validation Gate\"  "), Some(Ok("Arcanum Process: Validation Gate".into())));
        assert_eq!(rename_arg("/rename   Two\n  lines"), Some(Ok("Two lines".into())));
        assert!(matches!(rename_arg("/rename"), Some(Err(_))));
        assert!(matches!(rename_arg("/rename   "), Some(Err(_))));
        assert_eq!(rename_arg("/renamed it"), None);
        assert_eq!(rename_arg("please /rename this"), None);
        assert_eq!(rename_arg("hello"), None);
    }

    #[test]
    fn cleans_names() {
        assert_eq!(clean_name("\"Ash the Wolf Prompt.\"\n").as_deref(), Some("Ash the Wolf Prompt"));
        assert_eq!(clean_name("\n# Title: Opcode Names\n").as_deref(), Some("Opcode Names"));
        assert_eq!(clean_name("   \n"), None);
    }

    #[test]
    fn opening_text_reads_users_and_first_reply() {
        let dir = std::env::temp_dir().join(format!("dfo-autotitle-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        fs::write(
            &p,
            concat!(
                r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"meta"}}"#, "\n",
                r#"{"type":"user","message":{"role":"user","content":"Fix the chat names"}}"#, "\n",
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read"},{"type":"text","text":"On it"}]}}"#, "\n",
                r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"x"}]}}"#, "\n",
            ),
        )
        .unwrap();
        assert_eq!(
            opening_text(&p).as_deref(),
            Some("User: Fix the chat names\n\nAssistant: On it")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_on_a_fresh_line() {
        let dir = std::env::temp_dir().join(format!("dfo-autotitle-a-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        fs::write(&p, r#"{"type":"user"}"#).unwrap();
        append_ai_title(&p, "sid", "My Chat").unwrap();
        let body = fs::read_to_string(&p).unwrap();
        assert_eq!(
            body,
            "{\"type\":\"user\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"My Chat\",\"sessionId\":\"sid\"}\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
