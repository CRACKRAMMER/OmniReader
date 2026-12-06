// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
fn configure_linux_webkit_env() {
    // Use XDG Desktop Portal for GTK file pickers so KDE Plasma opens Dolphin/KDialog
    // and GNOME opens GNOME Files natively.
    if std::env::var_os("GTK_USE_PORTAL").is_none() {
        std::env::set_var("GTK_USE_PORTAL", "1");
    }

    // WebKitGTK 4.1's DMABUF renderer frequently causes blank/white windows on
    // GNOME/KDE Wayland and hybrid/NVIDIA GPU setups. Fall back to the stable SHM
    // renderer on Wayland unless the user explicitly overrides this variable.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
        && (std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var("XDG_SESSION_TYPE")
                .map(|v| v.eq_ignore_ascii_case("wayland"))
                .unwrap_or(false))
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    configure_linux_webkit_env();

    omnireader_lib::run()
}
