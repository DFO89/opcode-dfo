//! DFO fork: links open in the default browser, never inside Opcode.
//!
//! A plain link click in a reply used to navigate Opcode's own window to the
//! site, with no way back except Alt+Left (which reloaded the whole app).

/// Opens an http(s) or mailto link in the default browser / mail app.
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("Only web and mail links can be opened".to_string());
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
