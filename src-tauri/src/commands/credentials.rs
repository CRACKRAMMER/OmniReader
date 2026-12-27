use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

const CREDENTIALS_FILENAME: &str = "source_credentials_v1.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceCredentialEntry {
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub base_url: String,
    pub auth_type: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub user_email: Option<String>,
    #[serde(default)]
    pub user_name: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct CredentialsFile {
    pub active_sync_source_id: Option<String>,
    pub credentials: HashMap<String, SourceCredentialEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SourceCredentialsSnapshot {
    pub active_sync_source_id: Option<String>,
    pub credentials: Vec<SourceCredentialEntry>,
}

pub struct CredentialsStore {
    directory: PathBuf,
    mutex: Mutex<()>,
}

impl CredentialsStore {
    pub fn new(directory: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&directory)
            .map_err(|e| format!("Cannot create credentials directory: {e}"))?;
        enforce_private_dir_mode(&directory);
        Ok(Self {
            directory,
            mutex: Mutex::new(()),
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, ()>, String> {
        Ok(self.mutex.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn read_locked(&self) -> Result<CredentialsFile, String> {
        let path = self.directory.join(CREDENTIALS_FILENAME);
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_file() => return Err("Invalid credentials file".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(CredentialsFile::default())
            }
            Err(err) => return Err(format!("Cannot inspect credentials file: {err}")),
            _ => {}
        }
        let raw =
            fs::read_to_string(&path).map_err(|e| format!("Cannot read credentials file: {e}"))?;
        if raw.trim().is_empty() {
            return Ok(CredentialsFile::default());
        }
        serde_json::from_str(&raw).map_err(|e| format!("Corrupted credentials file: {e}"))
    }

    fn write_locked(&self, data: &CredentialsFile) -> Result<(), String> {
        fs::create_dir_all(&self.directory)
            .map_err(|e| format!("Cannot create credentials directory: {e}"))?;
        let payload = serde_json::to_vec_pretty(data)
            .map_err(|e| format!("Cannot serialize credentials: {e}"))?;
        let target = self.directory.join(CREDENTIALS_FILENAME);
        super::atomic_write_private(&target, &payload)
            .map_err(|err| format!("Cannot persist credentials: {err}"))
    }

    pub fn snapshot(&self) -> Result<SourceCredentialsSnapshot, String> {
        let _guard = self.lock()?;
        let data = self.read_locked()?;
        let mut credentials: Vec<SourceCredentialEntry> = data.credentials.into_values().collect();
        credentials.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(SourceCredentialsSnapshot {
            active_sync_source_id: data.active_sync_source_id,
            credentials,
        })
    }

    pub fn save(
        &self,
        mut entry: SourceCredentialEntry,
        set_active_sync: Option<bool>,
    ) -> Result<SourceCredentialsSnapshot, String> {
        let _guard = self.lock()?;
        entry.source_id = entry.source_id.trim().to_string();
        entry.base_url = entry.base_url.trim().trim_end_matches('/').to_string();
        if entry.source_id.is_empty() || entry.base_url.is_empty() {
            return Err("source_id and base_url are required".into());
        }

        let mut data = self.read_locked()?;
        let sid = entry.source_id.clone();
        data.credentials.insert(sid.clone(), entry);
        if set_active_sync == Some(true) {
            data.active_sync_source_id = Some(sid);
        }
        self.write_locked(&data)?;

        let mut credentials: Vec<SourceCredentialEntry> = data.credentials.into_values().collect();
        credentials.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(SourceCredentialsSnapshot {
            active_sync_source_id: data.active_sync_source_id,
            credentials,
        })
    }

    pub fn remove(&self, source_id: &str) -> Result<SourceCredentialsSnapshot, String> {
        let _guard = self.lock()?;
        let key = source_id.trim();
        let mut data = self.read_locked()?;
        data.credentials.remove(key);
        if data.active_sync_source_id.as_deref() == Some(key) {
            data.active_sync_source_id = None;
        }
        self.write_locked(&data)?;

        let mut credentials: Vec<SourceCredentialEntry> = data.credentials.into_values().collect();
        credentials.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(SourceCredentialsSnapshot {
            active_sync_source_id: data.active_sync_source_id,
            credentials,
        })
    }

    pub fn set_active_sync(
        &self,
        source_id: Option<String>,
    ) -> Result<SourceCredentialsSnapshot, String> {
        let _guard = self.lock()?;
        let mut data = self.read_locked()?;
        data.active_sync_source_id = source_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.write_locked(&data)?;

        let mut credentials: Vec<SourceCredentialEntry> = data.credentials.into_values().collect();
        credentials.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(SourceCredentialsSnapshot {
            active_sync_source_id: data.active_sync_source_id,
            credentials,
        })
    }
}

fn enforce_private_dir_mode(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = dir;
}

#[tauri::command]
pub async fn get_source_credentials(
    store: tauri::State<'_, Arc<CredentialsStore>>,
) -> Result<SourceCredentialsSnapshot, String> {
    let store = Arc::clone(store.inner());
    tauri::async_runtime::spawn_blocking(move || store.snapshot())
        .await
        .map_err(|e| format!("Credential store task failed: {e}"))?
}

#[tauri::command]
pub async fn save_source_credential(
    store: tauri::State<'_, Arc<CredentialsStore>>,
    entry: SourceCredentialEntry,
    set_active_sync: Option<bool>,
) -> Result<SourceCredentialsSnapshot, String> {
    let store = Arc::clone(store.inner());
    tauri::async_runtime::spawn_blocking(move || store.save(entry, set_active_sync))
        .await
        .map_err(|e| format!("Credential store task failed: {e}"))?
}

#[tauri::command]
pub async fn remove_source_credential(
    store: tauri::State<'_, Arc<CredentialsStore>>,
    source_id: String,
) -> Result<SourceCredentialsSnapshot, String> {
    let store = Arc::clone(store.inner());
    tauri::async_runtime::spawn_blocking(move || store.remove(&source_id))
        .await
        .map_err(|e| format!("Credential store task failed: {e}"))?
}

#[tauri::command]
pub async fn set_active_sync_source(
    store: tauri::State<'_, Arc<CredentialsStore>>,
    source_id: Option<String>,
) -> Result<SourceCredentialsSnapshot, String> {
    let store = Arc::clone(store.inner());
    tauri::async_runtime::spawn_blocking(move || store.set_active_sync(source_id))
        .await
        .map_err(|e| format!("Credential store task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_multiple_sources_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let store = CredentialsStore::new(dir.path().to_path_buf()).unwrap();

        let snap = store
            .save(
                SourceCredentialEntry {
                    source_id: "src_1".into(),
                    connection_id: Some("connection-1".into()),
                    base_url: "https://vault.example.com/".into(),
                    auth_type: "oauth2_pkce".into(),
                    access_token: "cit_at_secret".into(),
                    refresh_token: Some("cit_rt_secret".into()),
                    expires_at: Some(1_900_000_000_000),
                    session_id: None,
                    user_id: Some("uid-1".into()),
                    user_email: Some("a@b.com".into()),
                    user_name: Some("Alice".into()),
                    updated_at: 1000,
                },
                Some(true),
            )
            .unwrap();
        assert_eq!(snap.active_sync_source_id.as_deref(), Some("src_1"));
        assert_eq!(snap.credentials.len(), 1);
        assert_eq!(
            snap.credentials[0].connection_id.as_deref(),
            Some("connection-1")
        );
        assert_eq!(snap.credentials[0].base_url, "https://vault.example.com");

        let json_val = serde_json::to_value(&snap).unwrap();
        assert_eq!(json_val["active_sync_source_id"], "src_1");
        assert_eq!(json_val["credentials"][0]["source_id"], "src_1");
        assert_eq!(json_val["credentials"][0]["refresh_token"], "cit_rt_secret");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join(CREDENTIALS_FILENAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let after_clear = store.set_active_sync(None).unwrap();
        assert_eq!(after_clear.active_sync_source_id, None);
        assert_eq!(after_clear.credentials.len(), 1);

        let after_rm = store.remove("src_1").unwrap();
        assert!(after_rm.credentials.is_empty());
        assert_eq!(after_rm.active_sync_source_id, None);
    }
}
