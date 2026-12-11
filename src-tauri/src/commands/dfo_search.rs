//! DFO fork (12.10.26): full-text chat search for the Chats list.
//!
//! Reads every chat (`<session>.jsonl`) in one project folder and finds the
//! chats with a message that contains every search word. Only what DFO and
//! Claude actually said counts: DFO's typed messages and Claude's reply text.
//! Tool calls, tool output, thinking, meta lines and subagent (sidechain)
//! messages are skipped, so a search doesn't match every chat a hook ran in.
//!
//! No index: files are read fresh on each search, so results can't go stale.
//! Files are scanned in parallel, one worker per CPU core.

use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use super::dfo_sessions::is_valid_project_id;

/// Characters of context shown before and after the match in a snippet.
const SNIPPET_BEFORE: usize = 60;
const SNIPPET_AFTER: usize = 140;

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct ChatSearchHit {
    pub session_id: String,
    /// Messages in the chat that contain every search word.
    pub match_count: usize,
    /// Text around the first match, whitespace collapsed.
    pub snippet: String,
    /// "user" or "assistant": who wrote the first matching message.
    pub role: String,
}

/// Lower-cased search words; empty when there's nothing to search for.
pub(crate) fn search_words(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .map(|w| w.to_lowercase())
        .filter(|w| !w.is_empty())
        .collect()
}

/// True when `word` appears in `hay` at the start of a word, so "rage"
/// matches "rage meter" and "Rage" but not "garage". Both lower-cased.
pub(crate) fn has_word_start(hay: &str, word: &str) -> bool {
    hay.match_indices(word).any(|(i, _)| {
        hay[..i].chars().next_back().map_or(true, |c| !c.is_alphanumeric())
    })
}

/// The visible text of one chat line, with its role, or None for anything
/// that isn't DFO's message or Claude's reply text.
fn message_text(v: &Value) -> Option<(String, &'static str)> {
    let role = match v.get("type").and_then(Value::as_str)? {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    if v.get("isMeta").and_then(Value::as_bool) == Some(true)
        || v.get("isSidechain").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    if text.trim().is_empty() {
        None
    } else {
        Some((text, role))
    }
}

/// Moves `i` down to the nearest char boundary of `s`.
fn floor_boundary(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// A short excerpt of `text` around the first search word.
pub(crate) fn make_snippet(text: &str, first_word: &str) -> String {
    // Find the match without lower-casing the whole string into different
    // byte offsets: compare char by char from each boundary.
    let word_chars: Vec<char> = first_word.chars().collect();
    let mut found: Option<(usize, usize)> = None;
    'outer: for (start, _) in text.char_indices() {
        if text[..start].chars().next_back().is_some_and(|c| c.is_alphanumeric()) {
            continue;
        }
        let mut it = text[start..].char_indices();
        let mut end = start;
        for wc in &word_chars {
            match it.next() {
                Some((off, c)) if c.to_lowercase().eq(wc.to_lowercase()) => {
                    end = start + off + c.len_utf8();
                }
                _ => continue 'outer,
            }
        }
        found = Some((start, end));
        break;
    }
    let (m_start, m_end) = found.unwrap_or((0, 0));

    // Window in chars around the match
    let before: usize = text[..m_start]
        .char_indices()
        .rev()
        .nth(SNIPPET_BEFORE.saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(0);
    let after: usize = text[m_end..]
        .char_indices()
        .nth(SNIPPET_AFTER)
        .map(|(i, _)| m_end + i)
        .unwrap_or(text.len());
    let start = floor_boundary(text, before);
    let end = floor_boundary(text, after);

    let body = text[start..end].split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(&body);
    if end < text.len() {
        out.push('…');
    }
    out
}

/// Searches one chat file. None when no message holds every word.
pub(crate) fn search_file(path: &Path, words: &[String]) -> Option<ChatSearchHit> {
    let session_id = path.file_stem()?.to_str()?.to_string();
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut match_count = 0usize;
    let mut first: Option<(String, String)> = None;

    // Cheap raw-line gate: JSON keeps ordinary words unescaped, so a line
    // that doesn't contain every word can't hold a matching message.
    // Words with quotes or backslashes are escaped in JSON: skip the gate.
    let gate_ok = words.iter().all(|w| !w.contains('"') && !w.contains('\\'));

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break, // bad UTF-8 or IO error: stop on this file
        }
        if !(line.contains("\"type\":\"user\"") || line.contains("\"type\":\"assistant\"")) {
            continue;
        }
        if gate_ok {
            let lower = line.to_lowercase();
            if !words.iter().all(|w| lower.contains(w.as_str())) {
                continue;
            }
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        let Some((text, role)) = message_text(&v) else { continue };
        let lower = text.to_lowercase();
        if words.iter().all(|w| has_word_start(&lower, w)) {
            match_count += 1;
            if first.is_none() {
                first = Some((make_snippet(&text, &words[0]), role.to_string()));
            }
        }
    }

    let (snippet, role) = first?;
    Some(ChatSearchHit { session_id, match_count, snippet, role })
}

/// Searches every chat file in `project_dir`, in parallel.
pub(crate) fn search_dir(project_dir: &Path, words: &[String]) -> Result<Vec<ChatSearchHit>, String> {
    let files: Vec<PathBuf> = fs::read_dir(project_dir)
        .map_err(|e| format!("Could not read the project folder: {}", e))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("jsonl"))
        .collect();

    let next = AtomicUsize::new(0);
    let hits = Mutex::new(Vec::new());
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .min(files.len().max(1));

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(path) = files.get(i) else { break };
                if let Some(hit) = search_file(path, words) {
                    if let Ok(mut h) = hits.lock() {
                        h.push(hit);
                    }
                }
            });
        }
    });

    Ok(hits.into_inner().unwrap_or_default())
}

/// Full-text search over one project's chats. Returns one hit per chat that
/// has a message containing every word of `query`.
#[tauri::command]
pub async fn search_chat_text(project_id: String, query: String) -> Result<Vec<ChatSearchHit>, String> {
    if !is_valid_project_id(&project_id) {
        return Err("The project id is not a plain folder name".to_string());
    }
    let words = search_words(&query);
    if words.is_empty() {
        return Ok(Vec::new());
    }
    let home = dirs::home_dir().ok_or("Could not find the home folder")?;
    let project_dir = home.join(".claude").join("projects").join(&project_id);
    if !project_dir.is_dir() {
        return Err(format!("Project folder not found: {}", project_id));
    }
    tokio::task::spawn_blocking(move || search_dir(&project_dir, &words))
        .await
        .map_err(|e| format!("Chat search failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_chat(dir: &Path, name: &str, lines: &[&str]) -> PathBuf {
        let p = dir.join(format!("{}.jsonl", name));
        let mut f = File::create(&p).unwrap();
        for l in lines {
            writeln!(f, "{}", l).unwrap();
        }
        p
    }

    #[test]
    fn finds_user_and_reply_text_only() {
        let dir = std::env::temp_dir().join(format!("dfo-search-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        write_chat(&dir, "a", &[
            r#"{"type":"user","message":{"role":"user","content":"Where is the Gentle Giant rage meter?"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"The rage meter lives in chapter 4."}]}}"#,
        ]);
        write_chat(&dir, "b", &[
            // Only in tool output and thinking: must not match
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"rage meter"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"rage meter"}]}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"rage meter"}}"#,
        ]);
        let mut hits = search_dir(&dir, &search_words("RAGE  Meter")).unwrap();
        hits.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "a");
        assert_eq!(hits[0].match_count, 2);
        assert_eq!(hits[0].role, "user");
        assert!(hits[0].snippet.contains("rage meter"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn words_must_share_a_message() {
        let dir = std::env::temp_dir().join(format!("dfo-search-w-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        write_chat(&dir, "c", &[
            r#"{"type":"user","message":{"content":"python"}}"#,
            r#"{"type":"user","message":{"content":"hookify"}}"#,
        ]);
        assert!(search_dir(&dir, &search_words("python hookify")).unwrap().is_empty());
        // Word starts only: "rage" skips "garage", "python" still finds "python3"
        write_chat(&dir, "d", &[r#"{"type":"user","message":{"content":"GarageBand and python3"}}"#]);
        assert!(search_dir(&dir, &search_words("rage")).unwrap().is_empty());
        assert_eq!(search_dir(&dir, &search_words("python")).unwrap().len(), 2);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn snippet_trims_long_text_safely() {
        let long = format!("{} needle — ünïcode {}", "x".repeat(300), "y".repeat(300));
        let s = make_snippet(&long, "needle");
        assert!(s.starts_with('…') && s.ends_with('…'));
        assert!(s.contains("needle — ünïcode"));
        assert!(s.chars().count() < 220);
    }
}

#[cfg(test)]
mod bench {
    #[test]
    #[ignore]
    fn real_folder_timing() {
        let dir = dirs::home_dir().unwrap().join(".claude/projects").join(dirs::home_dir().unwrap().join("ClaudeVault").to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect::<String>());
        for q in ["hookify python", "rage meter", "the"] {
            let t = std::time::Instant::now();
            let hits = super::search_dir(&dir, &super::search_words(q)).unwrap();
            println!("{:>16}: {} chats in {:?}  e.g. {:?}", q, hits.len(), t.elapsed(), hits.first().map(|h| &h.snippet));
        }
    }
}
