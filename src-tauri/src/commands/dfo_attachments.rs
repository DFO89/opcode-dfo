//! DFO fork: pasted images.
//!
//! A screenshot pasted into the prompt box (Win+Shift+S, Print Screen) arrives
//! as clipboard bytes. Claude Code can only see an image it can open as a file,
//! so the bytes are saved to %TEMP%\opcode-pastes and the prompt gets an
//! @path mention, the same as a dragged-in file. Pastes older than 7 days are
//! cleaned up on each save.

use base64::Engine;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

const PASTE_DIR: &str = "opcode-pastes";
const KEEP_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Refuse anything absurdly large (a 4K screenshot PNG is ~5-15 MB).
const MAX_BYTES: usize = 40 * 1024 * 1024;

fn paste_dir() -> PathBuf {
    std::env::temp_dir().join(PASTE_DIR)
}

fn clean_old_pastes(dir: &std::path::Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .map(|age| age > KEEP_FOR)
            .unwrap_or(false);
        if old {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// Saves a pasted image and returns its full path.
/// `data` is base64, with or without a `data:image/...;base64,` prefix.
/// `mime` picks the extension (image/png, image/jpeg, image/gif, image/webp).
#[tauri::command]
pub async fn save_pasted_image(data: String, mime: String) -> Result<String, String> {
    let b64 = match data.find("base64,") {
        Some(i) => &data[i + "base64,".len()..],
        None => data.as_str(),
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("Pasted image could not be read: {}", e))?;
    if bytes.is_empty() {
        return Err("Pasted image was empty".to_string());
    }
    if bytes.len() > MAX_BYTES {
        return Err("Pasted image is too large (over 40 MB)".to_string());
    }
    let ext = match mime.to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => "png",
    };

    let dir = paste_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {}", dir.display(), e))?;
    clean_old_pastes(&dir);

    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let mut path = dir.join(format!("paste-{}.{}", stamp, ext));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("paste-{}-{}.{}", stamp, n, ext));
        n += 1;
    }
    fs::write(&path, &bytes).map_err(|e| format!("Could not save {}: {}", path.display(), e))?;
    Ok(path.to_string_lossy().to_string())
}
