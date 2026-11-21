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
    } else {
        if path.exists() {
            fs::remove_file(&path)
                .map_err(|e| format!("Failed to delete {}: {}", path.display(), e))?;
        }
        // Turning voice off also cuts off a reply that is already playing
        stop_voice();
    }
    Ok(path.is_file())
}

const SETTINGS_FILE_NAME: &str = "tts_settings.json";
/// Piper length_scale the hook uses when no setting is saved (lower is faster).
const DEFAULT_LENGTH_SCALE: f64 = 0.4;
const MIN_LENGTH_SCALE: f64 = 0.15;
const MAX_LENGTH_SCALE: f64 = 0.8;

fn settings_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .ok_or_else(|| "Could not find the home directory".to_string())?;
    Ok(home.join(".claude").join("hooks").join(SETTINGS_FILE_NAME))
}

/// Reads the saved Piper length_scale from ~/.claude/hooks/tts_settings.json.
/// Falls back to the default (0.4) when the file is missing or unreadable.
#[tauri::command]
pub async fn get_voice_length_scale() -> Result<f64, String> {
    let value = settings_path()
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("length_scale").and_then(|n| n.as_f64()))
        .filter(|n| n.is_finite())
        .unwrap_or(DEFAULT_LENGTH_SCALE);
    Ok(value.clamp(MIN_LENGTH_SCALE, MAX_LENGTH_SCALE))
}

/// Saves the Piper length_scale the TTS Stop hook passes to speak.ps1 as -Speed.
/// Returns the clamped value that was written.
#[tauri::command]
pub async fn set_voice_length_scale(length_scale: f64) -> Result<f64, String> {
    if !length_scale.is_finite() {
        return Err("Voice speed must be a number".to_string());
    }
    let value = (length_scale.clamp(MIN_LENGTH_SCALE, MAX_LENGTH_SCALE) * 1000.0).round() / 1000.0;
    let path = settings_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    }
    let body = serde_json::json!({ "length_scale": value }).to_string();
    fs::write(&path, body).map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    Ok(value)
}

/// Stops the reply that is playing right now, without changing the on/off state.
#[tauri::command]
pub async fn stop_voice_playback() -> Result<(), String> {
    stop_voice();
    Ok(())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
}

/// PID from tts_speak.pid, if that process is still a running powershell.exe.
#[cfg(windows)]
fn playing_voice_pid(home: &std::path::Path) -> Option<u32> {
    use std::os::windows::process::CommandExt;
    let raw = fs::read_to_string(home.join(".claude").join("hooks").join("tts_speak.pid")).ok()?;
    let pid = raw.trim().parse::<u32>().ok()?;
    let out = crate::claude_binary::hidden_std_command("tasklist")
        .args(["/FI", &format!("PID eq {}", pid), "/FI", "IMAGENAME eq powershell.exe", "/NH", "/FO", "CSV"])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    text.contains(&format!("\"{}\"", pid)).then_some(pid)
}

/// DFO fork: if a reply is being read aloud, start it over at the saved speed.
/// Piper renders a whole reply before playback, so a true live speed change is
/// not possible; restarting is the closest. Returns true when it restarted.
#[tauri::command]
pub async fn restart_voice_playback() -> Result<bool, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let home = home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
        if playing_voice_pid(&home).is_none() {
            return Ok(false);
        }
        let hooks = home.join(".claude").join("hooks");
        let text_file = hooks.join("tts_current.txt");
        if !text_file.is_file() {
            return Ok(false);
        }
        let speed = get_voice_length_scale().await?;
        stop_voice();

        let script = home.join("speak.ps1");
        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .arg("-TextFile")
            .arg(&text_file)
            .arg("-Speed")
            .arg(speed.to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // Hidden console + own process group; break away from any job so the
        // voice keeps playing even if Opcode closes, same as the hook does.
        const BASE: u32 = 0x08000000 | 0x00000200;
        let child = cmd
            .creation_flags(BASE | 0x01000000)
            .spawn()
            .or_else(|_| cmd.creation_flags(BASE).spawn())
            .map_err(|e| format!("Could not restart the voice: {}", e))?;
        let _ = fs::write(hooks.join("tts_speak.pid"), child.id().to_string());
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// Kills the speak.ps1 process the TTS Stop hook started. The hook writes its
/// PID to ~/.claude/hooks/tts_speak.pid. The IMAGENAME filter means a recycled
/// PID that is not powershell.exe is never touched.
fn stop_voice() {
    let Some(home) = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
    else {
        return;
    };
    let pid_file = home.join(".claude").join("hooks").join("tts_speak.pid");
    let Ok(raw) = fs::read_to_string(&pid_file) else { return };
    let Ok(pid) = raw.trim().parse::<u32>() else { return };

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = crate::claude_binary::hidden_std_command("taskkill")
            .args(["/F", "/T", "/FI", &format!("PID eq {}", pid), "/FI", "IMAGENAME eq powershell.exe"])
            .creation_flags(0x08000000)
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = crate::claude_binary::hidden_std_command("kill").arg(pid.to_string()).output();
    }
    let _ = fs::remove_file(&pid_file);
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
