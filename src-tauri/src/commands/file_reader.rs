use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use tauri_plugin_fs::FsExt;

const MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;
const ACCESS_DENIED_MSG: &str = "Access denied: file was not granted through the file picker";

pub(crate) fn is_allowed_book_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref(),
        Some("txt" | "md" | "markdown" | "epub" | "pdf")
    )
}

pub(crate) fn is_allowed_export_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref(),
        Some("json" | "md" | "txt")
    )
}

pub(crate) fn write_validated_export_file(
    path: &str,
    content: &[u8],
    scope_allowed: impl Fn(&Path) -> bool,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("Export file path is required".into());
    }
    if content.len() > MAX_EXPORT_BYTES {
        return Err("Export content exceeds 50 MiB safety limit".into());
    }
    let raw_path = Path::new(path);
    if !is_allowed_export_extension(raw_path) {
        return Err("Unsupported export file extension".into());
    }
    let file_name = raw_path
        .file_name()
        .ok_or_else(|| "Export path must include a filename".to_string())?;
    let parent = raw_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| ACCESS_DENIED_MSG.to_string())?;
    let canonical_parent = fs::canonicalize(parent).map_err(|_| ACCESS_DENIED_MSG.to_string())?;
    let resolved_target = canonical_parent.join(file_name);
    if !scope_allowed(&resolved_target) && !scope_allowed(raw_path) {
        return Err(ACCESS_DENIED_MSG.into());
    }
    if let Ok(meta) = fs::symlink_metadata(&resolved_target) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(ACCESS_DENIED_MSG.into());
        }
    }
    fs::write(&resolved_target, content).map_err(|e| format!("Failed to write export file: {e}"))
}

pub(crate) fn open_validated_book_file(
    path: &str,
    scope_allowed: impl FnOnce(&Path) -> bool,
) -> Result<File, String> {
    if path.trim().is_empty() {
        return Err("File path is required".into());
    }
    let canonical = fs::canonicalize(Path::new(path)).map_err(|_| ACCESS_DENIED_MSG.to_string())?;
    // Strictly require the canonical target path itself to be allowed in the fs scope so a
    // symlink placed inside a granted path cannot escape to an arbitrary host file.
    if !scope_allowed(&canonical) {
        return Err(ACCESS_DENIED_MSG.into());
    }
    if !is_allowed_book_extension(&canonical) {
        return Err("Unsupported book file extension".into());
    }
    let file = File::open(&canonical).map_err(|_| ACCESS_DENIED_MSG.to_string())?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("Failed to read metadata: {e}"))?;
    if !metadata.is_file() {
        return Err("Book path must reference a regular file".into());
    }
    Ok(file)
}

fn open_scoped_book_file(app: &tauri::AppHandle, path: &str) -> Result<File, String> {
    let scope = app.fs_scope();
    open_validated_book_file(path, |canonical| scope.is_allowed(canonical))
}

pub(crate) fn read_bounded_from_file(
    file: &mut File,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("Failed to seek: {e}"))?;
    let mut bytes = Vec::new();
    file.take(length.min(MAX_CHUNK_BYTES))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read: {e}"))?;
    Ok(bytes)
}

#[tauri::command]
pub fn get_file_size(app: tauri::AppHandle, path: String) -> Result<u64, String> {
    let file = open_scoped_book_file(&app, &path)?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("Failed to read metadata: {e}"))?;
    Ok(metadata.len())
}

/// Read bounded raw binary chunks over IPC (`ArrayBuffer` in WebView) for user-selected book files.
#[tauri::command]
pub fn read_file_bytes(
    app: tauri::AppHandle,
    path: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    let mut file = open_scoped_book_file(&app, &path)?;
    let bytes = read_bounded_from_file(&mut file, offset, length)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Write UTF-8 backup or notes export data to a file path explicitly chosen via the native save dialog.
#[tauri::command]
pub fn save_export_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
) -> Result<(), String> {
    let scope = app.fs_scope();
    write_validated_export_file(&path, content.as_bytes(), |p| scope.is_allowed(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unscoped_paths_and_disallowed_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let book = dir.path().join("sample.epub");
        let secret = dir.path().join("id_rsa");
        fs::write(&book, b"epub-data").unwrap();
        fs::write(&secret, b"private-key").unwrap();

        assert_eq!(
            open_validated_book_file(book.to_str().unwrap(), |_| false).unwrap_err(),
            ACCESS_DENIED_MSG
        );
        assert_eq!(
            open_validated_book_file("/nonexistent/path/secret.epub", |_| false).unwrap_err(),
            ACCESS_DENIED_MSG
        );
        assert!(open_validated_book_file(secret.to_str().unwrap(), |_| true).is_err());
        assert!(open_validated_book_file(dir.path().to_str().unwrap(), |_| true).is_err());

        let mut f = open_validated_book_file(book.to_str().unwrap(), |_| true).unwrap();
        assert_eq!(read_bounded_from_file(&mut f, 0, 4).unwrap(), b"epub");
        assert_eq!(read_bounded_from_file(&mut f, 5, 100).unwrap(), b"data");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_checked_against_canonical_target_only() {
        let allowed_dir = tempfile::tempdir().unwrap();
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_book = secret_dir.path().join("private.txt");
        fs::write(&secret_book, b"top-secret").unwrap();
        let link = allowed_dir.path().join("innocent.txt");
        std::os::unix::fs::symlink(&secret_book, &link).unwrap();

        let allowed_root = fs::canonicalize(allowed_dir.path()).unwrap();
        let res = open_validated_book_file(link.to_str().unwrap(), |canonical| {
            canonical.starts_with(&allowed_root)
        });
        assert_eq!(res.unwrap_err(), ACCESS_DENIED_MSG);
    }

    #[test]
    fn validates_export_file_scope_extension_and_writes_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("backup.json");
        let disallowed = dir.path().join("evil.sh");

        assert_eq!(
            write_validated_export_file(target.to_str().unwrap(), b"{}", |_| false).unwrap_err(),
            ACCESS_DENIED_MSG
        );
        assert!(
            write_validated_export_file(disallowed.to_str().unwrap(), b"echo hi", |_| true)
                .is_err()
        );

        write_validated_export_file(target.to_str().unwrap(), br#"{"ok":true}"#, |_| true).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"ok":true}"#);
    }
}
