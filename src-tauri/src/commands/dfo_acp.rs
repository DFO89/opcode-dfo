//! DFO fork (12.31.26): the ACP plug (Agent Client Protocol). Built in step 4.

#![allow(dead_code)]

use super::dfo_engines::EngineEntry;
use tauri::AppHandle;

pub async fn test_agent(_app: &AppHandle, _e: &EngineEntry) -> Result<String, String> {
    Err("ACP engines aren't built yet".into())
}
