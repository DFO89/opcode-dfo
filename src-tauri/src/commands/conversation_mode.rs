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

/// Reads tts_settings.json as a JSON object (empty when missing or unreadable).
fn read_settings_object() -> serde_json::Map<String, serde_json::Value> {
    settings_path()
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// Writes one key into tts_settings.json, keeping the other keys (speed, voice).
fn write_setting(key: &str, value: serde_json::Value) -> Result<(), String> {
    let path = settings_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    }
    let mut obj = read_settings_object();
    obj.insert(key.to_string(), value);
    let body = serde_json::Value::Object(obj).to_string();
    fs::write(&path, body).map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

/// Saves the Piper length_scale the TTS Stop hook passes to speak.ps1 as -Speed.
/// Returns the clamped value that was written. Keeps the saved voice (DFO fork fix).
#[tauri::command]
pub async fn set_voice_length_scale(length_scale: f64) -> Result<f64, String> {
    if !length_scale.is_finite() {
        return Err("Voice speed must be a number".to_string());
    }
    let value = (length_scale.clamp(MIN_LENGTH_SCALE, MAX_LENGTH_SCALE) * 1000.0).round() / 1000.0;
    write_setting("length_scale", serde_json::json!(value))?;
    Ok(value)
}

// ---------------------------------------------------------------------------
// DFO fork: voice picker. Piper voices live in C:\piper-voices as
// <id>.onnx + <id>.onnx.json; the id (file stem) is saved as "voice".
// ---------------------------------------------------------------------------

const VOICES_DIR: &str = r"C:\piper-voices";
const DEFAULT_VOICE: &str = "en_GB-alan-medium";

#[derive(serde::Serialize)]
pub struct VoiceInfo {
    /// File stem, e.g. en_GB-alan-medium
    pub id: String,
    /// Display name, e.g. "Alan (British)"
    pub label: String,
}

fn voice_path(id: &str) -> Option<PathBuf> {
    // Ids are file stems only: no path separators or parent references
    if id.is_empty() || id.contains(['/', '\\']) || id.contains("..") {
        return None;
    }
    let onnx = PathBuf::from(VOICES_DIR).join(format!("{}.onnx", id));
    let json = PathBuf::from(VOICES_DIR).join(format!("{}.onnx.json", id));
    (onnx.is_file() && json.is_file()).then_some(onnx)
}

/// en_GB-northern_english_male-medium -> "Northern English Male (British)"
fn voice_label(id: &str) -> String {
    let mut parts = id.split('-');
    let locale = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or(id);
    let quality = parts.next().unwrap_or("");
    let pretty: Vec<String> = name
        .split('_')
        .filter(|w| !w.is_empty() && *w != "dioco")
        .map(|w| {
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                .unwrap_or_default()
        })
        .collect();
    let region = match locale {
        "en_GB" => "British",
        "en_US" => "American",
        other => other,
    };
    let hq = if quality == "high" { ", high quality" } else { "" };
    format!("{} ({}{})", pretty.join(" "), region, hq)
}

/// Voices that are fully downloaded (model and config both present), sorted by name.
#[tauri::command]
pub async fn list_voices() -> Result<Vec<VoiceInfo>, String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(VOICES_DIR) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if let Some(id) = name.strip_suffix(".onnx") {
                if voice_path(id).is_some() {
                    out.push(VoiceInfo { id: id.to_string(), label: voice_label(id) });
                }
            }
        }
    }
    out.sort_by(|a, b| a.label.cmp(&b.label));
    Ok(out)
}

/// Saved voice id, or Alan when none is saved or the saved one is gone.
#[tauri::command]
pub async fn get_voice() -> Result<String, String> {
    let saved = read_settings_object()
        .get("voice")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Ok(saved
        .filter(|id| voice_path(id).is_some())
        .unwrap_or_else(|| DEFAULT_VOICE.to_string()))
}

#[tauri::command]
pub async fn set_voice(voice: String) -> Result<String, String> {
    if voice_path(&voice).is_none() {
        return Err(format!("Voice {} is not downloaded", voice));
    }
    write_setting("voice", serde_json::json!(voice))?;
    Ok(voice)
}

/// Speaks a short sample in the given voice at the saved speed (stops any playback first).
#[tauri::command]
pub async fn preview_voice(voice: String) -> Result<(), String> {
    let path = voice_path(&voice).ok_or_else(|| format!("Voice {} is not downloaded", voice))?;
    let label = voice_label(&voice);
    let first = label.split(" (").next().unwrap_or("this voice").to_string();
    let speed = get_voice_length_scale().await?;
    stop_voice();
    let sample = format!(
        "Hi, I'm {}. This is how I'd sound reading Claude's replies to you.",
        first
    );
    spawn_speak(SpeakInput::Text(sample), &path, speed)
}

enum SpeakInput {
    Text(String),
    File(PathBuf),
}

/// Starts speak.ps1 hidden and detached, and records its PID for Stop/restart.
fn spawn_speak(input: SpeakInput, voice: &std::path::Path, speed: f64) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let home = home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
        let script = home.join("speak.ps1");
        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(&script);
        match input {
            SpeakInput::Text(t) => {
                cmd.arg("-Text").arg(t);
            }
            SpeakInput::File(f) => {
                cmd.arg("-TextFile").arg(f);
            }
        }
        cmd.arg("-Voice")
            .arg(voice)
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
            .map_err(|e| format!("Could not start the voice: {}", e))?;
        let _ = fs::write(
            home.join(".claude").join("hooks").join("tts_speak.pid"),
            child.id().to_string(),
        );
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (input, voice, speed);
        Ok(())
    }
}

/// DFO fork: reads one reply aloud on demand (the speaker button on a reply),
/// whether Conversation Mode is on or off. Stops any playing reply first. The
/// text goes through tts_current.txt (long replies are too big for a command
/// line), which also lets a speed or voice change restart it.
#[tauri::command]
pub async fn speak_reply(text: String) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("Nothing to read".to_string());
    }
    let home = home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
    let text_file = home.join(".claude").join("hooks").join("tts_current.txt");
    fs::write(&text_file, text.as_bytes())
        .map_err(|e| format!("Could not save the reply for reading: {}", e))?;
    let speed = get_voice_length_scale().await?;
    let voice = voice_path(&get_voice().await?)
        .unwrap_or_else(|| PathBuf::from(VOICES_DIR).join(format!("{}.onnx", DEFAULT_VOICE)));
    stop_voice();
    spawn_speak(SpeakInput::File(text_file), &voice, speed)
}

/// DFO fork: true while a reply is being read aloud.
#[tauri::command]
pub async fn is_voice_playing() -> Result<bool, String> {
    #[cfg(windows)]
    {
        let home = home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
        Ok(tokio::task::spawn_blocking(move || playing_voice_pid(&home).is_some())
            .await
            .unwrap_or(false))
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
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

/// DFO fork: if a reply is being read aloud, start it over with the saved speed
/// and voice. Piper renders a whole reply before playback, so a true live change
/// is not possible; restarting is the closest. Returns true when it restarted.
#[tauri::command]
pub async fn restart_voice_playback() -> Result<bool, String> {
    #[cfg(windows)]
    {
        let home = home_dir().ok_or_else(|| "Could not find the home directory".to_string())?;
        if playing_voice_pid(&home).is_none() {
            return Ok(false);
        }
        let text_file = home.join(".claude").join("hooks").join("tts_current.txt");
        if !text_file.is_file() {
            return Ok(false);
        }
        let speed = get_voice_length_scale().await?;
        let voice = voice_path(&get_voice().await?)
            .unwrap_or_else(|| PathBuf::from(VOICES_DIR).join(format!("{}.onnx", DEFAULT_VOICE)));
        stop_voice();
        spawn_speak(SpeakInput::File(text_file), &voice, speed)?;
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
