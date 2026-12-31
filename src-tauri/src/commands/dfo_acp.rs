//! DFO fork (12.31.26): the ACP plug (Agent Client Protocol). Built in step 4.

#![allow(dead_code)]

use super::dfo_engine_chats::EngineChat;
use super::dfo_engines::EngineEntry;
use tauri::AppHandle;

pub async fn test_agent(_app: &AppHandle, _e: &EngineEntry) -> Result<String, String> {
    Err("ACP engines aren't built yet".into())
}

pub async fn send(_app: AppHandle, _e: EngineEntry, _chat: EngineChat, _prompt: String, _run_tag: String) -> Result<String, String> {
    Err("ACP engines aren't built yet".into())
}

pub async fn stop(_app: &AppHandle, _run_tag: &str) -> bool {
    false
}

pub async fn close(_app: &AppHandle, _chat_id: &str) {}
