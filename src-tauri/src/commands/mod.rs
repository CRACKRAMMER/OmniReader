pub mod credentials;
pub mod file_reader;
pub mod http_proxy;
pub mod oauth_loopback;

use std::fs;
use std::io::{self, Write};
use std::path::Path;

/// Keep the last good file intact if staging, syncing or replacing it fails.
fn atomic_write_private(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let directory = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut tmp = tempfile::NamedTempFile::new_in(directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    match fs::symlink_metadata(target) {
        Ok(meta) if !meta.is_file() => return Err(io::ErrorKind::PermissionDenied.into()),
        Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    tmp.persist(target).map_err(|err| err.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_is_private_and_does_not_remove_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("backup.json");
        let unrelated = dir.path().join("other.tmp");
        fs::write(&unrelated, b"untouched").unwrap();
        fs::write(&target, b"original").unwrap();
        atomic_write_private(&target, b"replacement").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"replacement");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let invalid = dir.path().join("directory");
        fs::create_dir(&invalid).unwrap();
        assert!(atomic_write_private(&invalid, b"new").is_err());
        assert_eq!(fs::read(&unrelated).unwrap(), b"untouched");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn replacement_refuses_leaf_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let actual = dir.path().join("original");
        let link = dir.path().join("backup.json");
        fs::write(&actual, b"untouched").unwrap();
        std::os::unix::fs::symlink(&actual, &link).unwrap();
        assert!(atomic_write_private(&link, b"new").is_err());
        assert_eq!(fs::read(&actual).unwrap(), b"untouched");
        assert!(link.is_symlink());
    }
}
