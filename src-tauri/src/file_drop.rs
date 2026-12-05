//! Keeps a file dropped from the OS file manager on its way to the page.
//!
//! wry (0.55.1) hands such a drop to the page through an OLE drop target of its
//! own, put on the windows a webview consists of at the moment it is created.
//! A webview created while the app is already running can be inspected before
//! WebView2 has made its inner windows. WebView2 then registers a drop target
//! of its own on `Chrome_RenderWidgetHostHWND`, the innermost window, which
//! sits ahead of wry's and refuses the drop (wry turns external drops off in
//! WebView2). Removing that registration hands the drop back to wry's target.
//!
//! Only WebView2 has this registration; the webviews of the other platforms
//! have no such window and nothing to remove.

use tauri::Window;

/// Hands the drops landing on `window`'s workspaces back to wry's drop target.
///
/// Safe to call again and for a workspace that never had the problem: the
/// registration is gone after the first call, and it does not come back when
/// the page reloads or a tab is switched to.
pub fn reclaim_from_webview2(window: &Window) {
    #[cfg(windows)]
    {
        let label = window.label().to_string();
        let target = window.clone();
        // wry registers its target from the main thread; removing a
        // registration belongs there too.
        if let Err(err) = window.run_on_main_thread(move || webview2::remove_content_drop_targets(&target)) {
            eprintln!("[file-drop] could not reach the main thread for {label}: {err}");
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

#[cfg(windows)]
mod webview2 {
    use tauri::Window;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{DRAGDROP_E_NOTREGISTERED, HWND, LPARAM, RPC_E_WRONG_THREAD};
    use windows::Win32::System::Ole::RevokeDragDrop;
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetClassNameW};

    /// WebView2's innermost window, the one that holds the rendered page.
    const CONTENT_WINDOW_CLASS: &str = "Chrome_RenderWidgetHostHWND";
    /// Longer than the class name above, so a longer class never matches by truncation.
    const CLASS_NAME_CAPACITY: usize = 64;

    pub fn remove_content_drop_targets(window: &Window) {
        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd,
            Err(err) => {
                eprintln!("[file-drop] no window handle for {}: {err}", window.label());
                return;
            }
        };
        // The return value only says whether the walk was cut short.
        let _ = unsafe { EnumChildWindows(Some(hwnd), Some(visit), LPARAM(0)) };
    }

    unsafe extern "system" fn visit(hwnd: HWND, _: LPARAM) -> BOOL {
        let mut class = [0u16; CLASS_NAME_CAPACITY];
        let length = usize::try_from(GetClassNameW(hwnd, &mut class)).unwrap_or(0);
        if String::from_utf16_lossy(&class[..length]) == CONTENT_WINDOW_CLASS {
            revoke(hwnd);
        }
        true.into()
    }

    fn revoke(hwnd: HWND) {
        match unsafe { RevokeDragDrop(hwnd) } {
            Ok(()) => {}
            // Nothing registered: this workspace never had the problem.
            Err(err) if err.code() == DRAGDROP_E_NOTREGISTERED => {}
            // The window belongs to the browser process, so releasing its target
            // object fails here after the registration itself is removed.
            Err(err) if err.code() == RPC_E_WRONG_THREAD => {}
            Err(err) => eprintln!("[file-drop] could not remove a drop target: {err}"),
        }
    }
}
