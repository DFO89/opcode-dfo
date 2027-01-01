//! DFO fork (12.31.26): the OpenAI-compatible plug, for plain chat models
//! (Ollama, LM Studio, llama-server). No file or shell tools: these models
//! can only talk, so they are safe by design.

#![allow(dead_code)]

use super::dfo_engines::{EngineEntry, HTTP_TIMEOUT};
use serde_json::Value;

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

fn with_key(req: reqwest::RequestBuilder, e: &EngineEntry) -> reqwest::RequestBuilder {
    match e.api_key.as_deref().filter(|k| !k.is_empty()) {
        Some(k) => req.bearer_auth(k),
        None => req,
    }
}

/// Model ids from `GET {base}/models` (`{data: [{id}]}`)
pub fn model_ids(resp: &Value) -> Vec<String> {
    resp.get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()))
                .filter(|id| !id.is_empty() && id.len() <= 200)
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default()
}

pub async fn list_models(e: &EngineEntry) -> Result<Vec<String>, String> {
    let url = format!("{}/models", e.base_url);
    let resp = with_key(client()?.get(&url), e)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|err| {
            if err.is_connect() {
                format!("Nothing is answering at {}. Is the server running?", e.base_url)
            } else if err.is_timeout() {
                format!("{} took too long to answer", e.base_url)
            } else {
                format!("Could not reach {}: {}", e.base_url, err)
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("The server answered {} for {}", status, url));
    }
    let body: Value = resp.json().await.map_err(|err| format!("The server's model list wasn't JSON: {}", err))?;
    Ok(model_ids(&body))
}

// ---------------------------------------------------------------------------
// Streaming a reply (POST {base}/chat/completions, stream: true)
// ---------------------------------------------------------------------------

use super::dfo_engine_chats::{self as chats, EngineChat, Turn};
use serde_json::json;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

/// What one server-sent-events line carried
#[derive(Debug, PartialEq)]
pub enum Sse {
    Text(String),
    Thinking(String),
    Done,
    Error(String),
    /// Tokens in context after the reply, from llama-server's `timings`
    /// (cache_n + prompt_n + predicted_n), the number its own web page shows
    Timings(u64),
    /// Tokens from an OpenAI `usage` block (Ollama, LM Studio, llama-server)
    Usage(u64),
}

/// Pull every complete `data:` line out of `buf` (keeps a partial line).
/// Reasoning arrives as `reasoning_content` (llama-server, LM Studio) or
/// `reasoning` (Ollama).
pub fn drain_sse(buf: &mut String) -> Vec<Sse> {
    let mut out = Vec::new();
    while let Some(nl) = buf.find('\n') {
        let line: String = buf.drain(..=nl).collect();
        let line = line.trim();
        let Some(data) = line.strip_prefix("data:") else { continue };
        let data = data.trim();
        if data == "[DONE]" {
            out.push(Sse::Done);
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
        if let Some(err) = v.get("error") {
            let msg = err.get("message").and_then(|m| m.as_str()).map(|s| s.to_string()).unwrap_or_else(|| err.to_string());
            out.push(Sse::Error(msg));
            continue;
        }
        if let Some(t) = v.get("timings").filter(|t| t.is_object()) {
            let n: u64 = ["cache_n", "prompt_n", "predicted_n"]
                .iter()
                .map(|k| t.get(*k).and_then(|x| x.as_u64()).unwrap_or(0))
                .sum();
            if n > 0 {
                out.push(Sse::Timings(n));
            }
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            let part = |k: &str| u.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
            let n = u.get("total_tokens").and_then(|x| x.as_u64()).unwrap_or_else(|| part("prompt_tokens") + part("completion_tokens"));
            if n > 0 {
                out.push(Sse::Usage(n));
            }
        }
        let Some(delta) = v.pointer("/choices/0/delta") else { continue };
        for key in ["reasoning_content", "reasoning"] {
            if let Some(s) = delta.get(key).and_then(|x| x.as_str()) {
                if !s.is_empty() {
                    out.push(Sse::Thinking(s.to_string()));
                }
            }
        }
        if let Some(s) = delta.get("content").and_then(|x| x.as_str()) {
            if !s.is_empty() {
                out.push(Sse::Text(s.to_string()));
            }
        }
    }
    out
}

/// DFO fork (12.31.26, DFO ask): sent first in every chat-model request.
/// Without it Qwen 4 didn't know where it ran (it called itself "Claude on
/// the web") and never used code blocks, so "put it in a text box" failed.
pub const CHAT_RULES: &str = "You are a local AI model running on DFO's own computer, inside Opcode, a desktop chat app. Call him DFO. Your replies are shown as Markdown. Whenever DFO asks for a text box, a copy box, a code box, or anything he can copy and paste (a prompt, an email, a command, code), put that text inside a fenced code block (three backticks on their own line before and after) so Opcode shows it with a Copy button. Keep any explanation outside the block. When DFO's message names a file or folder on his computer, Opcode reads it for you and adds what it found under his message, starting with [Opcode read these paths...]: use that, and don't tell him you can't see it. A PDF he names arrives as its text (layout and pictures lost); images and other non-text files arrive as names and sizes only, and folders list PDFs by name only. To read a file inside a folder Opcode already read, DFO names it in plain words ('the brief') or pastes its full path: tell him that, never offer to open it yourself. You can't open anything yourself (files, folders, web pages, programs). If he names a path and nothing was added, Opcode couldn't find it: say so in one line and ask him to check the path or paste the contents. Never use em dashes. Don't make up details; say when you don't know.";

/// A turn as the model sees it: the text, plus anything Opcode read for it
fn model_text(text: &str, attached: &str) -> String {
    if attached.is_empty() {
        text.to_string()
    } else {
        format!("{}\n\n{}", text, attached)
    }
}

/// The messages sent to the model: Opcode's rules, the saved turns, the new
/// prompt (with what Opcode read from any paths it names)
pub fn request_messages(chat: &EngineChat, prompt: &str, attached: &str) -> Vec<Value> {
    let mut msgs: Vec<Value> = vec![json!({ "role": "system", "content": CHAT_RULES })];
    msgs.extend(chat
        .turns
        .iter()
        .filter(|t| (t.role == "user" || t.role == "assistant") && !t.text.trim().is_empty())
        .map(|t| json!({ "role": t.role, "content": model_text(&t.text, &t.attached) })));
    msgs.push(json!({ "role": "user", "content": model_text(prompt, attached) }));
    msgs
}

pub fn notice(engine: &str, subtype: &str, text: &str) -> Value {
    json!({ "type": "system", "subtype": subtype, "engine": engine, "result": text })
}

fn emit(app: &AppHandle, tag: &str, v: &Value) {
    let _ = app.emit(&format!("claude-output:run:{}", tag), v.to_string());
}

/// Pick the model: the chosen one, else the entry's default, else the
/// server's first listed model
pub async fn choose_model(e: &EngineEntry, picked: Option<&str>) -> Result<String, String> {
    if let Some(m) = picked.filter(|m| !m.is_empty()) {
        return Ok(m.to_string());
    }
    if !e.default_model.is_empty() {
        return Ok(e.default_model.clone());
    }
    list_models(e)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| format!("{} lists no models. Load one in the server first.", e.name))
}

/// What a streamed reply came to
#[derive(Debug, Default)]
pub struct Outcome {
    pub text: String,
    pub thinking: String,
    pub error: Option<String>,
    pub stopped: bool,
    pub timings_tokens: Option<u64>,
    pub usage_tokens: Option<u64>,
}

impl Outcome {
    /// Tokens in context after this reply: llama-server's timings first
    /// (they count the cached prefix), else the usage block
    pub fn context_tokens(&self) -> Option<u64> {
        self.timings_tokens.or(self.usage_tokens)
    }
}

/// The server's context window. llama-server answers `GET /props`
/// (outside `/v1`) with `default_generation_settings.n_ctx`. Ollama and
/// LM Studio have no such call, so their window stays unknown.
pub async fn context_window(e: &EngineEntry) -> Option<u64> {
    let base = e.base_url.trim_end_matches('/');
    let root = base.strip_suffix("/v1").unwrap_or(base);
    let req = with_key(client().ok()?.get(format!("{}/props", root)), e).timeout(std::time::Duration::from_secs(3));
    let v: Value = req.send().await.ok()?.json().await.ok()?;
    window_from_props(&v)
}

pub fn window_from_props(v: &Value) -> Option<u64> {
    v.pointer("/default_generation_settings/n_ctx")
        .or_else(|| v.get("n_ctx"))
        .and_then(|x| x.as_u64())
        .filter(|n| *n > 0)
}

/// Stream one reply from the server. No app needed, so it can be tested
/// against a real or fake server.
pub async fn stream_chat(e: &EngineEntry, model: &str, messages: Vec<Value>, cancel: Arc<Notify>) -> Outcome {
    let mut out = Outcome::default();
    let body = json!({ "model": model, "messages": messages, "stream": true, "stream_options": { "include_usage": true } });
    let url = format!("{}/chat/completions", e.base_url);
    let req = match client() {
        Ok(c) => with_key(c.post(&url), e).json(&body),
        Err(err) => {
            out.error = Some(err);
            return out;
        }
    };
    let send = tokio::select! {
        r = req.send() => Some(r),
        _ = cancel.notified() => None,
    };
    match send {
        None => out.stopped = true,
        Some(Err(err)) => {
            out.error = Some(if err.is_connect() {
                format!("Nothing is answering at {}. Is the server running?", e.base_url)
            } else {
                format!("Could not reach {}: {}", e.name, err)
            })
        }
        Some(Ok(mut resp)) => {
            if !resp.status().is_success() {
                let status = resp.status();
                let detail = resp.text().await.unwrap_or_default();
                let detail: String = detail.chars().take(400).collect();
                out.error = Some(format!("{} answered {}: {}", e.name, status, detail));
                return out;
            }
            let mut buf = String::new();
            'read: loop {
                let chunk = tokio::select! {
                    c = resp.chunk() => c,
                    _ = cancel.notified() => { out.stopped = true; break 'read; }
                };
                match chunk {
                    Ok(Some(bytes)) => {
                        buf.push_str(&String::from_utf8_lossy(&bytes));
                        for ev in drain_sse(&mut buf) {
                            match ev {
                                Sse::Text(s) => out.text.push_str(&s),
                                Sse::Thinking(s) => out.thinking.push_str(&s),
                                Sse::Timings(n) => out.timings_tokens = Some(n),
                                Sse::Usage(n) => out.usage_tokens = Some(n),
                                Sse::Done => break 'read,
                                Sse::Error(m) => {
                                    out.error = Some(format!("{}: {}", e.name, m));
                                    break 'read;
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(err) => {
                        out.error = Some(format!("The connection to {} dropped: {}", e.name, err));
                        break;
                    }
                }
            }
        }
    }
    out
}

/// Run one reply in a chat. Emits the reply, then `claude-complete:run:<tag>`.
pub async fn run_turn(app: AppHandle, e: EngineEntry, mut chat: EngineChat, prompt: String, run_tag: String, cancel: Arc<Notify>) {
    let engine = chats::engine_tag(&e.id);
    let started = std::time::Instant::now();
    // Paths in the prompt: Opcode reads them (read-only) for the model
    let p2 = prompt.clone();
    let known: Vec<std::path::PathBuf> = chat.read_folders.iter().map(std::path::PathBuf::from).collect();
    let reading = tokio::task::spawn_blocking(move || super::dfo_path_reader::read_for_prompt(&p2, &known)).await.unwrap_or_default();
    for f in &reading.folders {
        let f = f.display().to_string();
        chat.read_folders.retain(|x| x != &f);
        chat.read_folders.push(f); // newest last
    }
    if !reading.note.is_empty() {
        emit(&app, &run_tag, &notice(&engine, "notice", &reading.note));
    }
    let messages = request_messages(&chat, &prompt, &reading.attached);

    // The prompt is saved even if the reply fails, like Claude and Codex chats
    chat.turns.push(Turn { role: "user".into(), text: prompt.clone(), attached: reading.attached, attached_note: reading.note, ..Default::default() });
    chat.updated_at = chats::now_secs();
    let _ = chats::save(&app, &chat);

    let o = stream_chat(&e, &chat.model, messages, cancel).await;
    let used = o.context_tokens();
    if used.is_some() {
        if let Some(w) = context_window(&e).await {
            chat.context_window = Some(w);
        }
    }

    // Show and save what arrived
    let mut content = Vec::new();
    if !o.thinking.trim().is_empty() {
        content.push(json!({ "type": "thinking", "thinking": o.thinking }));
    }
    if !o.text.trim().is_empty() {
        content.push(json!({ "type": "text", "text": o.text }));
    }
    if !content.is_empty() {
        emit(&app, &run_tag, &chats::assistant_line(&engine, &chat.model, json!(content), used, chat.context_window));
    }
    if !o.text.is_empty() || !o.thinking.is_empty() {
        chat.turns.push(Turn { role: "assistant".into(), text: o.text.clone(), thinking: o.thinking.clone(), context_tokens: used, ..Default::default() });
    }
    chat.updated_at = chats::now_secs();
    let _ = chats::save(&app, &chat);

    let ok = o.error.is_none() && !o.stopped;
    if let Some(msg) = &o.error {
        emit(&app, &run_tag, &notice(&engine, "error", msg));
    } else if ok {
        emit(&app, &run_tag, &json!({
            "type": "result", "subtype": "success", "is_error": false, "engine": engine,
            "duration_ms": started.elapsed().as_millis() as u64, "result": o.text,
        }));
    }
    let _ = app.emit(&format!("claude-complete:run:{}", run_tag), ok);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parsing() {
        let mut buf = String::from(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hm\"}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\
             data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\
             : keep-alive\n\
             data: [DONE]\n\
             data: {\"choices\":[{\"delta\":{\"content\":\"part",
        );
        let ev = drain_sse(&mut buf);
        assert_eq!(
            ev,
            vec![Sse::Thinking("hm".into()), Sse::Text("Hel".into()), Sse::Text("lo".into()), Sse::Done]
        );
        assert!(buf.starts_with("data: {")); // the partial line waits for more
        // The last chunks carry the token counts
        let mut t = String::from(
            "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}],\"timings\":{\"cache_n\":13,\"prompt_n\":15,\"predicted_n\":2}}\n\
             data: {\"choices\":[],\"usage\":{\"prompt_tokens\":28,\"completion_tokens\":2,\"total_tokens\":30}}\n",
        );
        assert_eq!(drain_sse(&mut t), vec![Sse::Timings(30), Sse::Usage(30)]);
        assert_eq!(window_from_props(&json!({ "default_generation_settings": { "n_ctx": 65536 } })), Some(65536));
        assert_eq!(window_from_props(&json!({ "build_info": "x" })), None);
        let mut e = String::from("data: {\"error\":{\"message\":\"model not loaded\"}}\n");
        assert_eq!(drain_sse(&mut e), vec![Sse::Error("model not loaded".into())]);
    }

    #[test]
    fn messages_carry_history() {
        let mut c = chats::new_chat("a", "C:/x", "m");
        c.turns.push(Turn { role: "user".into(), text: "one".into(), ..Default::default() });
        c.turns.push(Turn { role: "assistant".into(), text: "two".into(), thinking: "secret".into(), ..Default::default() });
        let m = request_messages(&c, "three", "");
        assert_eq!(m.len(), 4);
        assert_eq!(m[0], json!({ "role": "system", "content": CHAT_RULES }));
        assert_eq!(m[2], json!({ "role": "assistant", "content": "two" }));
        assert_eq!(m[3]["content"], "three");
    }

    #[test]
    fn model_ids_from_list() {
        let v = json!({ "data": [{ "id": "qwen4" }, { "id": "" }, { "x": 1 }] });
        assert_eq!(model_ids(&v), vec!["qwen4".to_string()]);
    }

    /// Live: `OPCODE_TEST_OPENAI_URL=... OPCODE_TEST_PROMPT="<a prompt naming a path>" cargo test --bin opcode live_path -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_path_reading() {
        let url = std::env::var("OPCODE_TEST_OPENAI_URL").expect("set OPCODE_TEST_OPENAI_URL");
        let prompt = std::env::var("OPCODE_TEST_PROMPT").expect("set OPCODE_TEST_PROMPT");
        let e = EngineEntry { id: "t".into(), name: "test".into(), base_url: url, ..Default::default() };
        let model = list_models(&e).await.expect("model list").first().cloned().expect("a model");
        let known: Vec<std::path::PathBuf> = std::env::var("OPCODE_TEST_FOLDER").ok().map(|f| vec![f.into()]).unwrap_or_default();
        let r = super::super::dfo_path_reader::read_for_prompt(&prompt, &known);
        println!("NOTE: {}\nATTACHED ({} chars):\n{}", r.note, r.attached.len(), r.attached.chars().take(1500).collect::<String>());
        let c = chats::new_chat("t", "C:/x", &model);
        let o = stream_chat(&e, &model, request_messages(&c, &prompt, &r.attached), Arc::new(Notify::new())).await;
        println!("\nREPLY:\n{}\nerror: {:?}", o.text, o.error);
        assert!(o.error.is_none());
    }

    /// Live: `OPCODE_TEST_OPENAI_URL=http://127.0.0.1:8181/v1 cargo test --bin opcode live_openai -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_openai_round_trip() {
        let url = std::env::var("OPCODE_TEST_OPENAI_URL").expect("set OPCODE_TEST_OPENAI_URL");
        let e = EngineEntry { id: "t".into(), name: "test".into(), base_url: url, ..Default::default() };
        let models = list_models(&e).await.expect("model list");
        println!("models: {:?}", models);
        let model = models.first().cloned().expect("a model");
        let o = stream_chat(&e, &model, vec![json!({ "role": "user", "content": "Reply with exactly: pong" })], Arc::new(Notify::new())).await;
        println!("text: {:?}\nthinking chars: {}\nerror: {:?}", o.text, o.thinking.len(), o.error);
        assert!(o.error.is_none());
        assert!(o.text.to_lowercase().contains("pong"));
        println!("context tokens: {:?}, window: {:?}", o.context_tokens(), context_window(&e).await);
        assert!(o.context_tokens().is_some());
        // Stop: a cancel before the first chunk ends the stream as stopped
        let n = Arc::new(Notify::new());
        n.notify_one();
        let o = stream_chat(&e, &model, vec![json!({ "role": "user", "content": "Count to 200." })], n).await;
        assert!(o.stopped);
    }
}
