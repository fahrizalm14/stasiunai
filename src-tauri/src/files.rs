//! Text file commands with Node-style error codes.
use crate::{Fail, Host};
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
pub fn fs_read_text(gate: State<'_, Host>, path: String) -> Result<String, Fail> {
    Ok(String::from_utf8_lossy(&fs::read(gate.expand(&path))?).into_owned())
}

#[tauri::command(async)]
pub fn fs_write_text(gate: State<'_, Host>, path: String, data: String) -> Result<(), Fail> {
    Ok(fs::write(gate.expand(&path), data)?)
}

#[tauri::command(async)]
pub fn fs_append_text(gate: State<'_, Host>, path: String, data: String) -> Result<(), Fail> {
    let mut file = fs::OpenOptions::new().append(true).create(true).open(gate.expand(&path))?;
    Ok(file.write_all(data.as_bytes())?)
}

#[tauri::command(async)]
pub fn fs_list(gate: State<'_, Host>, path: String) -> Result<Vec<Entry>, Fail> {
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
pub fn fs_exists(gate: State<'_, Host>, path: String) -> Result<bool, Fail> {
    match fs::symlink_metadata(gate.expand(&path)) {
        Ok(_) => Ok(true),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR)) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

#[tauri::command(async)]
pub fn fs_mkdirp(gate: State<'_, Host>, path: String) -> Result<(), Fail> {
    Ok(fs::create_dir_all(gate.expand(&path))?)
}

#[tauri::command(async)]
pub fn fs_trash(gate: State<'_, Host>, path: String) -> Result<(), Fail> {
    let source = std::path::absolute(gate.expand(&path))?;
    fs::symlink_metadata(&source)?;
    if gate.mock_home {
        let folder = gate.home.join(".Trash");
        fs::create_dir_all(&folder)?;
        let name = source.file_name().ok_or_else(|| Fail::new("EINVAL", "Path tidak valid."))?;
        return Ok(fs::rename(&source, folder.join(format!("{} {}", uuid::Uuid::new_v4(), name.to_string_lossy())))?);
    }
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&source.to_string_lossy()));
    NSFileManager::defaultManager().trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command(async)]
pub fn fs_rename(gate: State<'_, Host>, from: String, to: String) -> Result<(), Fail> {
    Ok(fs::rename(gate.expand(&from), gate.expand(&to))?)
}

#[tauri::command(async)]
pub fn fs_home(gate: State<'_, Host>) -> String {
    gate.home.to_string_lossy().into_owned()
}
