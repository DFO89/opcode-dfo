//! DFO fork: links open in the default browser, never inside Opcode.
//!
//! A plain link click in a reply used to navigate Opcode's own window to the
//! site, with no way back except Alt+Left (which reloaded the whole app).

/// Opens an http(s) or mailto link in the default browser / mail app.
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:") || lower.starts_with("obsidian://")) {
        return Err("Only web, mail and Obsidian links can be opened".to_string());
    }
    if url.chars().any(|c| c.is_control()) {
        return Err("Link has invalid characters".to_string());
    }

    #[cfg(windows)]
    {
        // FileProtocolHandler takes the URL as one argument, with no shell
        // parsing, so '&' and quotes in a link can't run anything
        crate::claude_binary::hidden_std_command("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Could not open the link: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Could not open the link: {}", e))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Could not open the link: {}", e))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// DFO fork (12.31.26): links to files on this computer
// ---------------------------------------------------------------------------
// Codex writes note links as Windows paths ("C:\\...\\3%20-%20All%20Notes\\X.md").
// The chat's Markdown reader blanked them, and a blank link reloaded Opcode.
// Now they open: a note inside an Obsidian vault in Obsidian, a folder in
// Explorer, any other file in its default app. Programs and scripts are only
// shown in their folder, never run.

use std::path::{Path, PathBuf};

/// Kinds of file a link click must never run
const NEVER_RUN: &[&str] = &[
    "exe", "bat", "cmd", "com", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "scr",
    "lnk", "reg", "hta", "cpl", "pif", "jar", "py", "pyw", "sh", "appref-ms", "url",
];

/// `%20` and friends back to characters (bytes decoded as UTF-8)
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The file a link points at: `file:///` dropped, `%20` decoded, and a
/// trailing `:12` or `:12:3` line number dropped when the path needs it.
pub fn link_to_path(link: &str) -> Option<PathBuf> {
    let mut s = link.trim().trim_matches(|c| c == '<' || c == '>').to_string();
    for pre in ["file:///", "file://", "file:"] {
        if s.len() >= pre.len() && s[..pre.len()].eq_ignore_ascii_case(pre) {
            s = s[pre.len()..].to_string();
            break;
        }
    }
    let s = percent_decode(&s);
    let s = s.split('#').next().unwrap_or("").to_string();
    let p = PathBuf::from(&s);
    if p.exists() {
        return Some(p);
    }
    // "...\\Report.md:3" or "...:3:1"
    let mut t = s.as_str();
    for _ in 0..2 {
        match t.rfind(':') {
            Some(i) if i > 2 && t[i + 1..].chars().all(|c| c.is_ascii_digit()) && i + 1 < t.len() => {
                t = &t[..i];
                if Path::new(t).exists() {
                    return Some(PathBuf::from(t));
                }
            }
            _ => break,
        }
    }
    None
}

/// The Obsidian vault a note sits in (the nearest folder with `.obsidian`)
fn in_vault(p: &Path) -> bool {
    p.ancestors().skip(1).any(|a| a.join(".obsidian").is_dir())
}

#[cfg(windows)]
fn spawn_open(target: &std::ffi::OsStr) -> Result<(), String> {
    // FileProtocolHandler takes it as one argument, with no shell parsing
    crate::claude_binary::hidden_std_command("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open it: {}", e))
}

/// Opens a link to a file or folder on this computer.
#[tauri::command]
pub async fn open_local_path(link: String) -> Result<(), String> {
    if link.chars().any(|c| c.is_control()) {
        return Err("Link has invalid characters".to_string());
    }
    let p = link_to_path(&link).ok_or_else(|| format!("That file isn't on this computer: {}", percent_decode(link.trim())))?;
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    #[cfg(windows)]
    {
        if p.is_dir() {
            return crate::claude_binary::hidden_std_command("explorer.exe")
                .arg(&p)
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("Could not open the folder: {}", e));
        }
        if NEVER_RUN.contains(&ext.as_str()) {
            // Show it in its folder instead of running it
            let mut arg = std::ffi::OsString::from("/select,");
            arg.push(p.as_os_str());
            return crate::claude_binary::hidden_std_command("explorer.exe")
                .arg(arg)
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("Could not show the file: {}", e));
        }
        if ext == "md" && in_vault(&p) {
            let uri = format!("obsidian://open?path={}", obsidian_encode(&p.to_string_lossy()));
            return spawn_open(std::ffi::OsStr::new(&uri));
        }
        return spawn_open(p.as_os_str());
    }
    #[allow(unreachable_code)]
    Err("Opening local files is only built for Windows".to_string())
}

fn obsidian_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[cfg(test)]
mod local_link_tests {
    use super::*;

    #[test]
    fn links_become_paths() {
        assert_eq!(percent_decode("3%20-%20All%20Notes"), "3 - All Notes");
        assert_eq!(percent_decode("100%"), "100%");
        let dir = std::env::temp_dir().join(format!("opcode-links-{}", std::process::id())).join("3 - All Notes");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("My Note.md");
        std::fs::write(&f, "x").unwrap();
        let enc = f.to_string_lossy().replace(' ', "%20");
        assert_eq!(link_to_path(&enc), Some(f.clone()));
        assert_eq!(link_to_path(&format!("file:///{}", enc)), Some(f.clone()));
        // What the chat window really sends: backslashes as %5C (1.1.27)
        let pct = f.to_string_lossy().replace('\\', "%5C").replace(' ', "%20");
        assert!(pct.contains("%5C"));
        assert_eq!(link_to_path(&pct), Some(f.clone()));
        assert_eq!(link_to_path(&format!("{}:3", f.display())), Some(f.clone()));
        assert_eq!(link_to_path(&format!("<{}:3:1>", f.display())), Some(f.clone()));
        assert_eq!(link_to_path(&dir.to_string_lossy()), Some(dir.clone()));
        assert_eq!(link_to_path("C:\\surely\\not\\here.md"), None);
        assert!(!in_vault(&f));
        std::fs::create_dir_all(dir.parent().unwrap().join(".obsidian")).unwrap();
        assert!(in_vault(&f));
        assert_eq!(obsidian_encode("C:\\A B.md"), "C%3A%5CA%20B.md");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }
}
