//! Conversation Mode (text-to-speech voice playback).
//!
//! Voice playback is driven by a Claude Code Stop hook that speaks each reply
//! whenever `%USERPROFILE%\conversation_mode.flag` exists. These commands only
//! create, delete, or check that flag file. The hook scripts are not touched.

use std::fs;
use std::path::PathBuf;

const FLAG_FILE_NAME: &str = "conversation_mode.flag";

/// Resolve the flag path in the user's home directory. USERPROFILE is checked
/// first so the path matches the `%USERPROFILE%` the hooks use exactly.
fn flag_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .ok_or_else(|| "Could not find the home directory".to_string())?;
    Ok(home.join(FLAG_FILE_NAME))
}

/// Returns true when the conversation mode flag file exists.
#[tauri::command]
pub async fn get_conversation_mode() -> Result<bool, String> {
    Ok(flag_path()?.is_file())
}

/// Turns conversation mode on (creates the flag file) or off (deletes it).
/// Returns the resulting state, read back from disk.
#[tauri::command]
pub async fn set_conversation_mode(on: bool) -> Result<bool, String> {
    let path = flag_path()?;
    if on {
        if !path.is_file() {
            fs::write(&path, b"")
                .map_err(|e| format!("Failed to create {}: {}", path.display(), e))?;
        }
    } else if path.exists() {
        fs::remove_file(&path)
            .map_err(|e| format!("Failed to delete {}: {}", path.display(), e))?;
    }
    Ok(path.is_file())
}

/// Deletes the flag file when the app exits so voice playback never outlives
/// the window that turned it on. Errors are logged, never fatal.
pub fn clear_conversation_mode_on_exit() {
    match flag_path() {
        Ok(path) => {
            if path.exists() {
                if let Err(e) = fs::remove_file(&path) {
                    log::warn!("Failed to delete conversation mode flag on exit: {}", e);
                } else {
                    log::info!("Conversation mode flag deleted on exit");
                }
            }
        }
        Err(e) => log::warn!("Conversation mode exit cleanup skipped: {}", e),
    }
}
