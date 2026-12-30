#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhysicalRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TargetPlacement {
    pub owner_hwnd: isize,
    pub viewport: PhysicalRect,
}

#[cfg(target_os = "windows")]
mod imp {
    use std::os::windows::ffi::OsStrExt;
    use super::{PhysicalRect, TargetPlacement};
    use crate::protocol::{TargetInfo, ViewportInfo};
    use tauri::WebviewWindow;
    use windows::core::{w, BOOL};
    use windows::Win32::Foundation::{COLORREF, ERROR_SUCCESS, HWND, LPARAM, POINT, RECT};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_SZ,
    };
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetClientRect, GetForegroundWindow, GetWindow,
        GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, IsIconic,
        IsWindow, IsWindowVisible, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
        GWL_EXSTYLE, GWLP_HWNDPARENT, GW_HWNDPREV, HWND_TOP, LWA_ALPHA, SWP_FRAMECHANGED,
        SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW,
        WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    fn class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn window_title(hwnd: HWND) -> String {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }

    fn window_rect(hwnd: HWND) -> Option<PhysicalRect> {
        let mut r = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut r) }.is_err() {
            return None;
        }
        let width = r.right - r.left;
        let height = r.bottom - r.top;
        if width <= 0 || height <= 0 {
            return None;
        }
        Some(PhysicalRect {
            left: r.left,
            top: r.top,
            width,
            height,
        })
    }

    fn client_screen_rect(hwnd: HWND) -> Option<PhysicalRect> {
        let mut cr = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut cr) }.is_err() {
            return None;
        }
        let width = cr.right - cr.left;
        let height = cr.bottom - cr.top;
        if width <= 0 || height <= 0 {
            return None;
        }
        let mut origin = POINT { x: 0, y: 0 };
        if !unsafe { ClientToScreen(hwnd, &mut origin) }.as_bool() {
            return None;
        }
        Some(PhysicalRect {
            left: origin.x,
            top: origin.y,
            width,
            height,
        })
    }

    // Modern Chromium Viz windows do not always host a visible Chrome_RenderWidgetHostHWND child.
    // The web viewport sits at the bottom-left of the browser's client area, beneath tabs/toolbar.
    fn compute_viewport_rect(owner: HWND, expected: Option<&ViewportInfo>) -> Option<PhysicalRect> {
        let client = client_screen_rect(owner)?;
        let Some(vp) = expected else {
            return Some(client);
        };
        if vp.width <= 0.0 || vp.height <= 0.0 {
            return Some(client);
        }
        let dpr = if vp.dpr > 0.0 { vp.dpr } else { 1.0 };
        let width = ((vp.width * dpr).round() as i32).clamp(1, client.width);
        let height = ((vp.height * dpr).round() as i32).clamp(1, client.height);
        let top = client.top + (client.height - height);
        Some(PhysicalRect {
            left: client.left,
            top,
            width,
            height,
        })
    }

    pub fn configure_click_through(window: &WebviewWindow) -> Result<(), String> {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            // Set WS_EX_LAYERED | WS_EX_TRANSPARENT directly and initialize LWA_ALPHA=255.
            // Tao's set_ignore_cursor_events adds WS_EX_LAYERED asynchronously without calling
            // SetLayeredWindowAttributes, leaving DWM alpha at 0 (completely invisible).
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next = (ex
                | WS_EX_NOACTIVATE.0 as isize
                | WS_EX_TOOLWINDOW.0 as isize
                | WS_EX_TRANSPARENT.0 as isize
                | WS_EX_LAYERED.0 as isize)
                & !(WS_EX_APPWINDOW.0 as isize);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
            );
        }
        Ok(())
    }

    pub fn find_target_placement(
        target: &TargetInfo,
        exclude_owners: &[isize],
    ) -> Option<TargetPlacement> {
        struct Candidate {
            hwnd: HWND,
            score: i64,
            viewport: PhysicalRect,
        }

        struct Search<'a> {
            target: &'a TargetInfo,
            exclude_owners: &'a [isize],
            foreground: HWND,
            best: Option<Candidate>,
        }

        unsafe extern "system" fn enum_top(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let search = unsafe { &mut *(lparam.0 as *mut Search<'_>) };
            if search.exclude_owners.contains(&(hwnd.0 as isize)) {
                return BOOL(1);
            }
            if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
                return BOOL(1);
            }
            if class_name(hwnd) != "Chrome_WidgetWin_1" {
                return BOOL(1);
            }
            let Some(rect) = window_rect(hwnd) else {
                return BOOL(1);
            };
            let Some(viewport) = compute_viewport_rect(hwnd, search.target.viewport.as_ref()) else {
                return BOOL(1);
            };

            let title = window_title(hwnd);
            if title.is_empty() {
                return BOOL(1);
            }

            let mut score: i64 = 0;

            if let Some(want_title) = search.target.title.as_deref() {
                if !want_title.is_empty() {
                    if title == want_title || title.starts_with(&format!("{want_title} - ")) {
                        score += 1000;
                    } else if title.contains(want_title) {
                        score += 400;
                    } else {
                        // A non-matching active tab title means this Chrome window is not showing the target tab.
                        score -= 1000;
                    }
                }
            }

            if let Some(want_rect) = &search.target.window_rect {
                let dpi = unsafe { GetDpiForWindow(hwnd) };
                let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
                let err = (rect.left as f64 - want_rect.left * scale).abs()
                    + (rect.top as f64 - want_rect.top * scale).abs()
                    + (rect.width as f64 - want_rect.width * scale).abs()
                    + (rect.height as f64 - want_rect.height * scale).abs();
                if err <= 48.0 {
                    score += 500 - (err as i64 * 4);
                } else {
                    score -= (err as i64).min(500);
                }
            }

            if search.target.focused == Some(true) && hwnd == search.foreground {
                score += 200;
            }

            if score > 0 {
                let replace = search
                    .best
                    .as_ref()
                    .map(|prev| score > prev.score)
                    .unwrap_or(true);
                if replace {
                    search.best = Some(Candidate {
                        hwnd,
                        score,
                        viewport,
                    });
                }
            }

            BOOL(1)
        }

        let mut search = Search {
            target,
            exclude_owners,
            foreground: unsafe { GetForegroundWindow() },
            best: None,
        };
        let _ = unsafe {
            EnumWindows(
                Some(enum_top),
                LPARAM(&mut search as *mut Search<'_> as isize),
            )
        };

        search.best.map(|c| TargetPlacement {
            owner_hwnd: c.hwnd.0 as isize,
            viewport: c.viewport,
        })
    }

    pub fn refresh_owner_viewport(
        owner_hwnd: isize,
        expected: Option<&ViewportInfo>,
    ) -> Option<PhysicalRect> {
        let hwnd = HWND(owner_hwnd as *mut core::ffi::c_void);
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool()
            || !unsafe { IsWindowVisible(hwnd) }.as_bool()
            || unsafe { IsIconic(hwnd) }.as_bool()
        {
            return None;
        }
        compute_viewport_rect(hwnd, expected)
    }

    pub fn show_over_target(
        window: &WebviewWindow,
        placement: TargetPlacement,
        current_owner: &mut Option<isize>,
        current_rect: &mut Option<PhysicalRect>,
        currently_visible: &mut bool,
    ) -> Result<(), String> {
        let overlay_hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let owner_hwnd = HWND(placement.owner_hwnd as *mut core::ffi::c_void);

        let owner_changed = *current_owner != Some(placement.owner_hwnd);
        if owner_changed {
            unsafe {
                SetWindowLongPtrW(overlay_hwnd, GWLP_HWNDPARENT, placement.owner_hwnd);
            }
            *current_owner = Some(placement.owner_hwnd);
        }

        let rect_changed = *current_rect != Some(placement.viewport);
        let visibility_changed = !*currently_visible;

        if owner_changed || rect_changed || visibility_changed {
            let vp = placement.viewport;
            unsafe {
                if visibility_changed {
                    let _ = SetLayeredWindowAttributes(overlay_hwnd, COLORREF(0), 255, LWA_ALPHA);
                }
                let mut flags = SWP_NOACTIVATE | SWP_SHOWWINDOW;
                let insert_after = if owner_changed || visibility_changed {
                    match GetWindow(owner_hwnd, GW_HWNDPREV) {
                        Ok(prev) if !prev.0.is_null() && prev != overlay_hwnd => Some(prev),
                        Ok(prev) if prev == overlay_hwnd => {
                            flags |= SWP_NOZORDER;
                            None
                        }
                        _ => Some(HWND_TOP),
                    }
                } else {
                    flags |= SWP_NOZORDER;
                    None
                };

                let _ = SetWindowPos(
                    overlay_hwnd,
                    insert_after,
                    vp.left,
                    vp.top,
                    vp.width,
                    vp.height,
                    flags,
                );
            }
            *current_rect = Some(vp);
            *currently_visible = true;
        }

        Ok(())
    }

    pub fn hide_overlay(
        window: &WebviewWindow,
        current_owner: &mut Option<isize>,
        current_rect: &mut Option<PhysicalRect>,
        currently_visible: &mut bool,
    ) -> Result<(), String> {
        if !*currently_visible && current_owner.is_none() {
            return Ok(());
        }
        let overlay_hwnd = window.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            let _ = SetWindowPos(
                overlay_hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_HIDEWINDOW,
            );
            if current_owner.is_some() {
                SetWindowLongPtrW(overlay_hwnd, GWLP_HWNDPARENT, 0);
            }
        }
        *current_owner = None;
        *current_rect = None;
        *currently_visible = false;
        Ok(())
    }

    pub fn sync_auto_start(enabled: bool) {
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
                None,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return;
        }

        if enabled {
            if let Ok(exe) = std::env::current_exe() {
                let mut wide: Vec<u16> = Vec::new();
                wide.push('"' as u16);
                wide.extend(exe.as_os_str().encode_wide());
                wide.push('"' as u16);
                wide.push(0);
                let bytes = unsafe {
                    std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2)
                };
                unsafe {
                    let _ = RegSetValueExW(hkey, w!("OverlayDisplay"), None, REG_SZ, Some(bytes));
                }
            }
        } else {
            unsafe {
                let _ = RegDeleteValueW(hkey, w!("OverlayDisplay"));
            }
        }

        unsafe {
            let _ = RegCloseKey(hkey);
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::{PhysicalRect, TargetPlacement};
    use crate::protocol::{TargetInfo, ViewportInfo};
    use tauri::WebviewWindow;

    pub fn configure_click_through(_window: &WebviewWindow) -> Result<(), String> {
        Ok(())
    }
    pub fn find_target_placement(
        _target: &TargetInfo,
        _exclude_owners: &[isize],
    ) -> Option<TargetPlacement> {
        None
    }
    pub fn refresh_owner_viewport(
        _owner_hwnd: isize,
        _expected: Option<&ViewportInfo>,
    ) -> Option<PhysicalRect> {
        None
    }
    pub fn show_over_target(
        _window: &WebviewWindow,
        _placement: TargetPlacement,
        _current_owner: &mut Option<isize>,
        _current_rect: &mut Option<PhysicalRect>,
        _currently_visible: &mut bool,
    ) -> Result<(), String> {
        Ok(())
    }
    pub fn hide_overlay(
        _window: &WebviewWindow,
        _current_owner: &mut Option<isize>,
        _current_rect: &mut Option<PhysicalRect>,
        _currently_visible: &mut bool,
    ) -> Result<(), String> {
        Ok(())
    }
    pub fn sync_auto_start(_enabled: bool) {}
}

pub use imp::{
    configure_click_through, find_target_placement, hide_overlay, refresh_owner_viewport,
    show_over_target, sync_auto_start,
};
