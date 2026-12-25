//! Text file commands with Node-style error codes.
use crate::{Fail, Gate};
use serde::Serialize;
use std::fs;
use std::io::Write;
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    is_file: bool,
    is_directory: bool,
    is_symbolic_link: bool,
}

#[tauri::command(async)]
pub fn fs_read_text(gate: State<'_, Gate>, path: String) -> Result<String, Fail> {
    Ok(String::from_utf8_lossy(&fs::read(gate.expand(&path))?).into_owned())
}

#[tauri::command(async)]
pub fn fs_write_text(gate: State<'_, Gate>, path: String, data: String) -> Result<(), Fail> {
    Ok(fs::write(gate.expand(&path), data)?)
}

#[tauri::command(async)]
pub fn fs_append_text(gate: State<'_, Gate>, path: String, data: String) -> Result<(), Fail> {
    let mut file = fs::OpenOptions::new().append(true).create(true).open(gate.expand(&path))?;
    Ok(file.write_all(data.as_bytes())?)
}

#[tauri::command(async)]
pub fn fs_list(gate: State<'_, Gate>, path: String) -> Result<Vec<Entry>, Fail> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(gate.expand(&path))? {
        let entry = entry?;
        let kind = entry.file_type()?;
        entries.push(Entry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_file: kind.is_file(),
            is_directory: kind.is_dir(),
            is_symbolic_link: kind.is_symlink(),
        });
    }
    Ok(entries)
}

#[tauri::command(async)]
pub fn fs_exists(gate: State<'_, Gate>, path: String) -> bool {
    fs::symlink_metadata(gate.expand(&path)).is_ok()
}

#[tauri::command(async)]
pub fn fs_mkdirp(gate: State<'_, Gate>, path: String) -> Result<(), Fail> {
    Ok(fs::create_dir_all(gate.expand(&path))?)
}

/// Keep discarded files in app storage when using the real home.
#[tauri::command(async)]
pub fn fs_trash(gate: State<'_, Gate>, path: String) -> Result<(), Fail> {
    let source = gate.expand(&path);
    let folder = if gate.options.is_empty() {
        gate.home.join(".stasiunai/trash")
    } else {
        gate.home.join(".Trash")
    };
    fs::create_dir_all(&folder)?;
    let name = source.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_nanos()).unwrap_or(0);
    Ok(fs::rename(&source, folder.join(format!("{stamp} {name}")))?)
}

#[tauri::command(async)]
pub fn fs_rename(gate: State<'_, Gate>, from: String, to: String) -> Result<(), Fail> {
    Ok(fs::rename(gate.expand(&from), gate.expand(&to))?)
}

#[tauri::command(async)]
pub fn fs_home(gate: State<'_, Gate>) -> String {
    gate.home.to_string_lossy().into_owned()
}
