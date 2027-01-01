//! DFO fork (12.31.26, DFO ask): chat models (Qwen 4 on llama-server and the
//! like) can't open files. When a prompt names a local file or folder that
//! exists, Opcode reads it, read-only, and adds what it found to the message
//! the model gets. The model never calls anything, so it always works.

use regex::Regex;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Characters added across all paths in one prompt (about 15k tokens)
pub const MAX_TOTAL: usize = 60_000;
/// Entries listed for one folder
const MAX_ENTRIES: usize = 300;
/// Names shown inside each subfolder
const MAX_CHILDREN: usize = 25;
/// Bytes read from one file before cutting
const MAX_FILE_BYTES: usize = 400_000;
/// PDFs bigger than this aren't opened
const MAX_PDF_BYTES: u64 = 50 << 20;
/// Files read by plain name ("the brief") in one message
const MAX_BY_NAME: usize = 3;
/// Folders listed but not opened
const NO_DESCEND: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv", "venv", ".next", "dist"];

fn drive_start() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)\b[a-z]:[\\/]").unwrap())
}

const TRIM: &[char] = &['"', '\'', '`', '.', ',', ';', ':', '!', '?', ')', ']', '>', '*'];

/// Local paths named in the prompt that exist. A path can hold spaces
/// ("...\Desktop\Conan TCG"), so each candidate runs to the end of its line and
/// is cut back at spaces and quotes until it names something that exists.
pub fn find_paths(prompt: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for line in prompt.lines() {
        for m in drive_start().find_iter(line) {
            let rest = &line[m.start()..];
            // Cut points: the end of the line, and every space or quote
            let mut cuts: Vec<usize> = rest
                .char_indices()
                .filter(|(_, c)| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '<' | '>' | '|'))
                .map(|(i, _)| i)
                .collect();
            cuts.push(rest.len());
            for &cut in cuts.iter().rev() {
                let cand = rest[..cut].trim_end_matches(TRIM).trim_end_matches(['\\', '/']);
                if cand.len() < 3 {
                    continue;
                }
                let p = PathBuf::from(cand);
                if p.exists() {
                    if !out.iter().any(|q| q == &p) {
                        out.push(p);
                    }
                    break;
                }
            }
        }
    }
    out
}

fn size_label(n: u64) -> String {
    match n {
        n if n >= 1 << 30 => format!("{:.1} GB", n as f64 / (1u64 << 30) as f64),
        n if n >= 1 << 20 => format!("{:.1} MB", n as f64 / (1u64 << 20) as f64),
        n if n >= 1 << 10 => format!("{} KB", n >> 10),
        n => format!("{} bytes", n),
    }
}

/// Sorted entries: folders first, then files, by name (case ignored)
fn entries(dir: &Path) -> std::io::Result<Vec<(String, bool, u64)>> {
    let mut v: Vec<(String, bool, u64)> = fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| {
            let md = e.metadata().ok();
            let is_dir = md.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            (e.file_name().to_string_lossy().into_owned(), is_dir, md.map(|m| m.len()).unwrap_or(0))
        })
        .collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())));
    Ok(v)
}

/// A folder as text: its entries, and the names inside each subfolder
fn read_folder(dir: &Path) -> Result<(String, String), String> {
    let list = entries(dir).map_err(|e| e.to_string())?;
    let (dirs, files) = (list.iter().filter(|e| e.1).count(), list.iter().filter(|e| !e.1).count());
    let mut body = String::new();
    for (name, is_dir, size) in list.iter().take(MAX_ENTRIES) {
        if *is_dir {
            let inner = if NO_DESCEND.iter().any(|d| d.eq_ignore_ascii_case(name)) { None } else { entries(&dir.join(name)).ok() };
            match inner {
                Some(inner) => {
                    body.push_str(&format!("{}\\  ({} items)\n", name, inner.len()));
                    for (n, d, s) in inner.iter().take(MAX_CHILDREN) {
                        body.push_str(&if *d { format!("    {}\\\n", n) } else { format!("    {}  {}\n", n, size_label(*s)) });
                    }
                    if inner.len() > MAX_CHILDREN {
                        body.push_str(&format!("    ... {} more\n", inner.len() - MAX_CHILDREN));
                    }
                }
                None => body.push_str(&format!("{}\\  (not opened)\n", name)),
            }
        } else {
            body.push_str(&format!("{}  {}\n", name, size_label(*size)));
        }
    }
    if list.len() > MAX_ENTRIES {
        body.push_str(&format!("... {} more\n", list.len() - MAX_ENTRIES));
    }
    if list.is_empty() {
        body.push_str("(empty)\n");
    }
    // Counts by type, so the model doesn't have to count (Qwen 4 miscounted)
    let mut by_ext: Vec<(String, usize)> = Vec::new();
    for (name, _, _) in list.iter().filter(|e| !e.1) {
        let ext = Path::new(name).extension().map(|x| format!(".{}", x.to_string_lossy().to_lowercase())).unwrap_or_else(|| "no extension".into());
        match by_ext.iter_mut().find(|(x, _)| *x == ext) {
            Some((_, n)) => *n += 1,
            None => by_ext.push((ext, 1)),
        }
    }
    by_ext.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let types = if by_ext.is_empty() { String::new() } else {
        format!(": {}", by_ext.iter().map(|(x, n)| format!("{} {}", n, x)).collect::<Vec<_>>().join(", "))
    };
    Ok((format!("folder, {} folders and {} files{}", dirs, files, types), body))
}

/// A PDF's text layer. pdf-extract can panic on odd files, so it is fenced.
fn read_pdf(path: &Path, total: u64) -> Result<(String, String), String> {
    let kind = format!("PDF, {}", size_label(total));
    if total > MAX_PDF_BYTES {
        return Ok((kind, format!("(Over {}, so Opcode didn't open it.)\n", size_label(MAX_PDF_BYTES))));
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let got = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes));
    let text = match got {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return Ok((kind, format!("(Opcode couldn't pull text out of this PDF: {})\n", e))),
        Err(_) => return Ok((kind, "(Opcode couldn't pull text out of this PDF: the file tripped the reader.)\n".into())),
    };
    // Tidy: drop runs of blank lines the layout leaves behind
    let mut body = String::new();
    let mut blank = 0;
    for line in text.lines() {
        let l = line.trim_end();
        if l.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        body.push_str(l);
        body.push('\n');
    }
    if body.trim().is_empty() {
        return Ok((kind, "(This PDF has no text layer: it's art or a scan, so only its name and size are known.)\n".into()));
    }
    Ok((format!("PDF, {}, text only (layout and pictures are lost)", size_label(total)), body))
}

/// A file as text, or a one-line note when it isn't text
fn read_file(path: &Path) -> Result<(String, String), String> {
    let total = fs::metadata(path).map_err(|e| e.to_string())?.len();
    if ext_label(path) == ".pdf" {
        return read_pdf(path, total);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(MAX_FILE_BYTES as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let head = &bytes[..bytes.len().min(8192)];
    let text = String::from_utf8_lossy(&bytes);
    let bad = text.chars().filter(|c| *c == '\u{FFFD}').count();
    if head.contains(&0) || bad > text.len() / 100 + 2 {
        return Ok((
            format!("{} file, {}", ext_label(path), size_label(total)),
            format!("(Not a text file, so Opcode didn't read its contents. Only its name and size are known.)\n"),
        ));
    }
    let mut body = text.into_owned();
    if (total as usize) > bytes.len() {
        body.push_str(&format!("\n(Opcode read the first {} of {}.)\n", size_label(bytes.len() as u64), size_label(total)));
    }
    Ok((format!("text file, {}", size_label(total)), body))
}

fn ext_label(path: &Path) -> String {
    path.extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_else(|| "binary".into())
}

/// What Opcode read for one prompt
#[derive(Debug, Default, PartialEq)]
pub struct Reading {
    /// Added under DFO's message for the model
    pub attached: String,
    /// One line for the chat: what was read
    pub note: String,
    /// Folders read this time, so later messages can name their files
    pub folders: Vec<PathBuf>,
}

/// Words too common to pick out a file
const COMMON: &[&str] = &[
    "file", "files", "folder", "folders", "open", "read", "show", "tell", "give", "what", "whats", "that", "this",
    "with", "from", "about", "summary", "summarize", "please", "there", "which", "have", "into", "just", "look",
    "next", "line", "lines", "them", "those", "these", "each", "does", "like", "want", "would", "could", "should",
    "make", "more", "some", "your", "know", "think", "here", "also", "then", "than", "when", "where", "thing",
    "stuff", "text", "document", "page", "pages", "copy", "version",
];

/// Lowercase words of 4+ letters or digits (names split on spaces, _, -, .)
fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 4)
        .map(|w| w.to_lowercase())
        .collect()
}

/// Files in folders read earlier in this chat that the prompt names in plain
/// words. A full name or stem in the prompt counts; otherwise a word counts
/// only if exactly one file's name has it ("brief" yes, "fire" no: several).
pub fn named_files(prompt: &str, folders: &[PathBuf]) -> Vec<PathBuf> {
    let low = prompt.to_lowercase();
    let mut all: Vec<(PathBuf, String, Vec<String>)> = Vec::new();
    for dir in folders.iter().rev() {
        let Ok(list) = entries(dir) else { continue };
        for (name, _, _) in list {
            let p = dir.join(&name);
            if all.iter().any(|(q, _, _)| q == &p) {
                continue;
            }
            let w = words(&name);
            all.push((p, name, w));
        }
    }
    let mut out: Vec<PathBuf> = Vec::new();
    // Whole names first
    for (p, name, _) in &all {
        let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        if stem.chars().count() >= 4 && low.contains(&stem) && !out.contains(p) {
            out.push(p.clone());
        }
    }
    // Then words that fit one file only
    for w in words(prompt) {
        if COMMON.contains(&w.as_str()) {
            continue;
        }
        let hits: Vec<&PathBuf> = all.iter().filter(|(_, _, ws)| ws.contains(&w)).map(|(p, _, _)| p).collect();
        if hits.len() == 1 && !out.contains(hits[0]) {
            out.push(hits[0].clone());
        }
    }
    out.truncate(MAX_BY_NAME);
    out
}

/// Read every path the prompt names, and files it names from folders read
/// earlier in this chat. Empty when it names none.
pub fn read_for_prompt(prompt: &str, known_folders: &[PathBuf]) -> Reading {
    let mut paths = find_paths(prompt);
    // A folder named in this same message counts too ("<folder> give me 3 lines on the brief")
    let mut known: Vec<PathBuf> = known_folders.to_vec();
    known.extend(paths.iter().filter(|p| p.is_dir()).cloned());
    for p in named_files(prompt, &known) {
        if !paths.contains(&p) {
            paths.push(p);
        }
    }
    if paths.is_empty() {
        return Reading::default();
    }
    let folders: Vec<PathBuf> = paths.iter().filter(|p| p.is_dir()).cloned().collect();
    let mut attached = String::from(
        "[Opcode read these paths from DFO's computer for you (read-only). Use them to answer. Nothing else on the computer was read.]\n",
    );
    let mut notes = Vec::new();
    for p in &paths {
        let shown = p.display().to_string();
        let read = if p.is_dir() { read_folder(p) } else { read_file(p) };
        match read {
            Ok((kind, body)) => {
                let room = MAX_TOTAL.saturating_sub(attached.len());
                let mut body = body;
                if body.len() > room {
                    let mut cut = room.saturating_sub(200);
                    while cut > 0 && !body.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    body.truncate(cut);
                    body.push_str("\n(Cut here: too long to send whole.)\n");
                }
                attached.push_str(&format!("\n--- {} ({}) ---\n{}\n--- end of {} ---\n", shown, kind, body.trim_end(), shown));
                notes.push(format!("{} ({})", shown, kind));
            }
            Err(err) => {
                attached.push_str(&format!("\n--- {} ---\nOpcode couldn't read it: {}\n", shown, err));
                notes.push(format!("{} (couldn't read: {})", shown, err));
            }
        }
        if attached.len() >= MAX_TOTAL {
            break;
        }
    }
    Reading { attached, note: format!("Opcode read {} for this message.", notes.join(", ")), folders }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_tree(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("opcode-path-reader-{}-{}", tag, std::process::id())).join("Conan TCG");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Cards").join("Set 1")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("rules.txt"), "Draw 5 cards.").unwrap();
        fs::write(root.join("art.png"), [0x89u8, b'P', b'N', b'G', 0, 0, 0, 1]).unwrap();
        fs::write(root.join("Cards").join("hero.md"), "# Hero").unwrap();
        root
    }

    #[test]
    fn finds_paths_with_spaces_quotes_and_punctuation() {
        let root = fake_tree("find");
        let r = root.display().to_string();
        assert_eq!(find_paths(&format!("\"{}\"\nsummarize this folder", r)), vec![root.clone()]);
        assert_eq!(find_paths(&format!("what's in {}? thanks", r)), vec![root.clone()]);
        assert_eq!(find_paths(&format!("look at {}\\rules.txt and {}", r, r)), vec![root.join("rules.txt"), root.clone()]);
        assert!(find_paths("no path here, just C: drive talk").is_empty());
        assert!(find_paths("Z:\\surely\\not\\here\\at all").is_empty());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn reads_folders_and_files() {
        let root = fake_tree("read");
        let r = root.display().to_string();
        let got = read_for_prompt(&format!("\"{}\" summary please", r), &[]);
        assert_eq!(got.folders, vec![root.clone()]);
        assert!(got.attached.contains("folder, 2 folders and 2 files: 1 .png, 1 .txt"), "{}", got.attached);
        assert!(got.attached.contains("Cards\\  (2 items)"));
        assert!(got.attached.contains("    Set 1\\"));
        assert!(got.attached.contains(".git\\  (not opened)"));
        assert!(got.attached.contains("rules.txt  13 bytes"));
        assert!(got.note.starts_with("Opcode read ") && got.note.contains("Conan TCG"));

        let f = read_for_prompt(&format!("{}\\rules.txt", r), &[]);
        assert!(f.attached.contains("Draw 5 cards."));
        let b = read_for_prompt(&format!("{}\\art.png", r), &[]);
        assert!(b.attached.contains("Not a text file") && !b.attached.contains("PNG\u{0}"));
        assert_eq!(read_for_prompt("hi there", &[]), Reading::default());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn names_files_from_folders_read_before() {
        let root = fake_tree("names");
        fs::write(root.join("Six Realms - Project Brief.md"), "The brief.").unwrap();
        fs::write(root.join("Fire Deck Box.pdf"), b"x").unwrap();
        fs::write(root.join("Fire Deck Ideas.md"), "ideas").unwrap();
        let known = vec![root.clone()];
        assert_eq!(named_files("give me 3 lines on the brief", &known), vec![root.join("Six Realms - Project Brief.md")]);
        assert_eq!(named_files("open rules", &known), vec![root.join("rules.txt")]);
        assert!(named_files("what about the fire deck?", &known).is_empty(), "fire and deck fit two files");
        assert!(named_files("summarize this file please", &known).is_empty());
        assert!(named_files("the brief", &[]).is_empty(), "no folder read yet");
        let got = read_for_prompt("what does the brief say?", &known);
        assert!(got.attached.contains("The brief.") && got.note.contains("Project Brief"));
        // Folder and plain name in one message (DFO's screenshot, 12.31.26)
        let one = read_for_prompt(&format!("\"{}\"\ngive me 3 lines on the brief.", root.display()), &[]);
        assert!(one.attached.contains("The brief.") && one.attached.contains("folder, "), "{}", one.note);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
}
