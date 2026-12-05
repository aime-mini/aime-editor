//! Keeps a file dropped from the OS file manager on its way to the page.
//!
//! wry (0.55.1) hands such a drop to the page through an OLE drop target of its
//! own, registered on the windows of the webview that exist when it is created.
//! The window under the pointer is not one of them: WebView2 puts the rendered
//! page in `Chrome_RenderWidgetHostHWND`, a child window owned by its browser
//! process and made after the webview. The OLE drag loop asks that window for a
//! drop target and does not go on to wry's target on its parent, so a drop from
//! Explorer is refused (measured with Explorer on Windows 11 26100 and WebView2
//! 158). In a webview created while the app is running, WebView2 also registers
//! a target of its own there, which refuses the drop as well, because wry turns
//! external drops off in WebView2.
//!
//! The fix registers wry's own target on that page window, replacing whatever
//! was there. The target keeps reporting positions relative to its webview,
//! which the page window covers exactly.
//!
//! Only WebView2 has such a window; the webviews of the other platforms receive
//! the drop on a window of their own and need nothing here.

use tauri::Window;

/// Hands the drops landing on `window`'s workspaces to wry's drop target.
///
/// Safe to call again: a page window that already carries wry's target gets it
/// registered once more in place of itself. A registration lasts as long as its
/// page window, so a page loading again or a tab switched to keeps it.
pub fn reclaim_from_webview2(window: &Window) {
    #[cfg(windows)]
    {
        let label = window.label().to_string();
        let target = window.clone();
        // wry registers its targets from the main thread; this one belongs there too.
        if let Err(err) = window.run_on_main_thread(move || webview2::route_page_drops_to_wry(&target)) {
            eprintln!("[file-drop] could not reach the main thread for {label}: {err}");
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

#[cfg(windows)]
mod webview2 {
    use tauri::Window;
    use windows::core::{w, Interface, BOOL, PCWSTR};
    use windows::Win32::Foundation::{DRAGDROP_E_NOTREGISTERED, HWND, LPARAM, RPC_E_WRONG_THREAD};
    use windows::Win32::System::Ole::{IDropTarget, RegisterDragDrop, RevokeDragDrop};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, GetParent, GetPropW, GetWindowThreadProcessId,
    };

    /// WebView2's innermost window, the one that holds the rendered page.
    const CONTENT_WINDOW_CLASS: &str = "Chrome_RenderWidgetHostHWND";
    /// Longer than the class name above, so a longer class never matches by truncation.
    const CLASS_NAME_CAPACITY: usize = 64;
    /// The window property under which OLE keeps the drop target registered on a window.
    const DROP_TARGET_PROPERTY: PCWSTR = w!("OleDropTargetInterface");

    pub fn route_page_drops_to_wry(window: &Window) {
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
            hand_to_wry(hwnd);
        }
        true.into()
    }

    /// Registers on `page` the drop target wry put on the nearest window above it.
    fn hand_to_wry(page: HWND) {
        let Some(owner) = wry_target_window(page) else {
            eprintln!("[file-drop] no drop target of this app above a page window");
            return;
        };
        revoke(page);
        // A target registered from this process, as `wry_target_window` checked;
        // `RegisterDragDrop` takes its own reference to it.
        let registered = unsafe { GetPropW(owner, DROP_TARGET_PROPERTY) };
        let Some(target) = (unsafe { IDropTarget::from_raw_borrowed(&registered.0) }) else {
            return;
        };
        if let Err(err) = unsafe { RegisterDragDrop(page, target) } {
            eprintln!("[file-drop] could not register on a page window: {err}");
        }
    }

    /// The nearest ancestor of `page` holding a drop target registered by this
    /// process. Only those properties point into this address space: a window of
    /// the browser process holds a pointer into that process instead.
    fn wry_target_window(page: HWND) -> Option<HWND> {
        let this_process = std::process::id();
        let mut hwnd = page;
        loop {
            hwnd = unsafe { GetParent(hwnd) }.ok()?;
            let mut owner_process = 0;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner_process)) };
            let has_target = !unsafe { GetPropW(hwnd, DROP_TARGET_PROPERTY) }.0.is_null();
            if owner_process == this_process && has_target {
                return Some(hwnd);
            }
        }
    }

    fn revoke(hwnd: HWND) {
        match unsafe { RevokeDragDrop(hwnd) } {
            Ok(()) => {}
            // Nothing registered yet.
            Err(err) if err.code() == DRAGDROP_E_NOTREGISTERED => {}
            // WebView2's own target belongs to the browser process, so releasing
            // its object fails here after the registration itself is removed.
            Err(err) if err.code() == RPC_E_WRONG_THREAD => {}
            Err(err) => eprintln!("[file-drop] could not remove a drop target: {err}"),
        }
    }
}
