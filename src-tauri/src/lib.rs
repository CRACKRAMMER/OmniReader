mod commands;

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

use commands::credentials;
use commands::file_reader;
use commands::http_proxy;
use commands::oauth_loopback;

pub(crate) fn is_trusted_app_url(url: &tauri::Url) -> bool {
    let scheme = url.scheme();
    if scheme == "about" {
        return url.as_str() == "about:blank";
    }
    let host = url.host_str().unwrap_or("");
    if scheme == "tauri" && host == "localhost" {
        return true;
    }
    if matches!(scheme, "http" | "https") && host == "tauri.localhost" {
        return true;
    }
    #[cfg(debug_assertions)]
    if scheme == "http" && matches!(host, "localhost" | "127.0.0.1") {
        return true;
    }
    false
}

fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("nav-guard")
        .on_navigation(|webview, url| {
            if is_trusted_app_url(url) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") {
                let _ = webview
                    .app_handle()
                    .opener()
                    .open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(navigation_guard_plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let base_dir = app.path().app_data_dir()?;
            #[cfg(target_os = "android")]
            let directory = {
                let files_dir = base_dir.join("files");
                if std::fs::create_dir_all(&files_dir).is_ok() {
                    files_dir
                } else {
                    base_dir
                }
            };
            #[cfg(not(target_os = "android"))]
            let directory = base_dir;
            app.manage(credentials::CredentialsStore::new(directory)?);
            app.manage(oauth_loopback::OAuthLoopbackState::default());

            // On Linux desktops (KDE Plasma, GNOME, etc.), use OmniReader's unified
            // borderless warm-paper window chrome instead of GTK3's GNOME-only CSD bar.
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_decorations(false);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            file_reader::get_file_size,
            file_reader::read_file_bytes,
            credentials::get_source_credentials,
            credentials::save_source_credential,
            credentials::remove_source_credential,
            http_proxy::native_http_request,
            oauth_loopback::start_oauth_loopback,
            oauth_loopback::cancel_oauth_loopback,
            oauth_loopback::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_guard_permits_only_bundled_app_origins() {
        assert!(is_trusted_app_url(
            &tauri::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_trusted_app_url(
            &tauri::Url::parse("http://tauri.localhost/").unwrap()
        ));
        assert!(is_trusted_app_url(
            &tauri::Url::parse("https://tauri.localhost/").unwrap()
        ));
        assert!(is_trusted_app_url(
            &tauri::Url::parse("about:blank").unwrap()
        ));
        assert!(!is_trusted_app_url(
            &tauri::Url::parse("https://evil.example.com/").unwrap()
        ));
        assert!(!is_trusted_app_url(
            &tauri::Url::parse("http://evil.tauri.localhost/").unwrap()
        ));
        assert!(!is_trusted_app_url(
            &tauri::Url::parse("file:///etc/passwd").unwrap()
        ));
        assert!(!is_trusted_app_url(
            &tauri::Url::parse("javascript:alert(1)").unwrap()
        ));
    }
}
