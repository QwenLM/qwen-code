use crate::preview::{capture_excluded, child};
use windows::{
    core::{w, Result, PCWSTR},
    Win32::{
        Foundation::{
            GetLastError, SetLastError, COLORREF, ERROR_SUCCESS, HWND, LPARAM, RECT, WPARAM,
        },
        Graphics::Gdi::{GetStockObject, DEFAULT_GUI_FONT},
        UI::{Controls::EM_SETLIMITTEXT, WindowsAndMessaging::*},
    },
};

const TEXT: i32 = 100;
const FORGET: i32 = 101;
const NOTE_LIMIT: usize = 1000;
const LABEL_LIMIT: usize = 80;

pub(crate) enum Choice {
    Submit(String),
    Forget,
    Cancel,
}

#[repr(C, align(4))]
struct DialogTemplate {
    layout: DLGTEMPLATE,
    menu_class_title: [u16; 3],
}

struct Dialog<'a> {
    ink_label: bool,
    restored: Option<&'a str>,
    active: &'a dyn Fn() -> bool,
    note: Option<String>,
}

pub(crate) unsafe fn show_note(
    owner: HWND,
    restored: Option<&str>,
    active: &dyn Fn() -> bool,
) -> Choice {
    show(owner, restored, active, false)
}

pub(crate) unsafe fn show_ink_label(owner: HWND, active: &dyn Fn() -> bool) -> Option<String> {
    match show(owner, None, active, true) {
        Choice::Submit(text) => Some(text),
        _ => None,
    }
}

unsafe fn show(
    owner: HWND,
    restored: Option<&str>,
    active: &dyn Fn() -> bool,
    ink_label: bool,
) -> Choice {
    let template = DialogTemplate {
        layout: DLGTEMPLATE {
            style: (WS_POPUP | WS_CAPTION | WS_SYSMENU).0 | (DS_MODALFRAME | DS_CENTER) as u32,
            cx: 256,
            cy: 66,
            ..Default::default()
        },
        menu_class_title: [0; 3],
    };
    let mut dialog = Dialog {
        ink_label,
        restored,
        active,
        note: None,
    };
    let outcome = DialogBoxIndirectParamW(
        None,
        &template.layout,
        Some(owner),
        Some(dialog_proc),
        LPARAM((&mut dialog as *mut Dialog<'_>) as isize),
    );
    if outcome == IDOK.0 as isize {
        dialog.note.map_or(Choice::Cancel, Choice::Submit)
    } else if outcome == FORGET as isize {
        Choice::Forget
    } else {
        Choice::Cancel
    }
}

unsafe fn controls(hwnd: HWND, dialog: &Dialog<'_>) -> Result<HWND> {
    let position = |x, y, width, height| -> Result<RECT> {
        let mut rect = RECT {
            left: x,
            top: y,
            right: x + width,
            bottom: y + height,
        };
        MapDialogRect(hwnd, &mut rect)?;
        Ok(rect)
    };
    let make = |id, class, title, x, y, width, height| {
        let rect = position(x, y, width, height)?;
        child(
            hwnd,
            id,
            class,
            title,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        )
    };
    let (title, label, submit) = if dialog.ink_label {
        (
            w!("Draw Ink"),
            w!("Annotation text (local only)"),
            w!("Draw"),
        )
    } else {
        (
            w!("Share live video"),
            w!("Task note (local only)"),
            w!("Share live video"),
        )
    };
    SetWindowTextW(hwnd, title)?;
    make(0, w!("STATIC"), label, 8, 6, 240, 10)?;
    let text: Vec<_> = dialog
        .restored
        .unwrap_or_default()
        .encode_utf16()
        .chain([0])
        .collect();
    let edit_area = position(8, 18, 240, 14)?;
    let edit = CreateWindowExW(
        WS_EX_CLIENTEDGE,
        w!("EDIT"),
        PCWSTR(text.as_ptr()),
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
        edit_area.left,
        edit_area.top,
        edit_area.right - edit_area.left,
        edit_area.bottom - edit_area.top,
        Some(hwnd),
        Some(HMENU(TEXT as usize as *mut _)),
        None,
        None,
    )?;
    let font = GetStockObject(DEFAULT_GUI_FONT);
    SendMessageW(
        edit,
        WM_SETFONT,
        Some(WPARAM(font.0 as usize)),
        Some(LPARAM(1)),
    );
    let limit = if dialog.ink_label {
        LABEL_LIMIT
    } else {
        NOTE_LIMIT
    };
    SendMessageW(edit, EM_SETLIMITTEXT, Some(WPARAM(limit)), None);
    let cancel = make(
        IDCANCEL.0 as usize,
        w!("BUTTON"),
        w!("Cancel"),
        204,
        42,
        44,
        16,
    )?;
    make(IDOK.0 as usize, w!("BUTTON"), submit, 130, 42, 70, 16)?;
    if dialog.restored.is_some() && !dialog.ink_label {
        make(
            FORGET as usize,
            w!("BUTTON"),
            w!("Forget local note…"),
            8,
            42,
            104,
            16,
        )?;
    }
    Ok(if dialog.ink_label { edit } else { cancel })
}

unsafe extern "system" fn dialog_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> isize {
    if msg == WM_INITDIALOG {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, lparam.0);
        let dialog = &*(lparam.0 as *const Dialog<'_>);
        // Display-affinity readback requires a layered top-level window.
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
        if (dialog.active)()
            && SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA).is_ok()
            && capture_excluded(hwnd)
            && SetTimer(Some(hwnd), 1, 75, None) != 0
        {
            if let Ok(focus) = controls(hwnd, dialog) {
                let default = if dialog.ink_label { IDOK } else { IDCANCEL };
                SendMessageW(hwnd, DM_SETDEFID, Some(WPARAM(default.0 as usize)), None);
                SendMessageW(
                    hwnd,
                    WM_NEXTDLGCTL,
                    Some(WPARAM(focus.0 as usize)),
                    Some(LPARAM(1)),
                );
                return 0;
            }
        }
        let _ = EndDialog(hwnd, IDCANCEL.0 as isize);
        return 1;
    }
    let dialog = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Dialog<'_>;
    if dialog.is_null() {
        return 0;
    }
    let outcome = match msg {
        WM_TIMER if !((*dialog).active)() => IDCANCEL.0,
        WM_CLOSE => IDCANCEL.0,
        WM_COMMAND if wparam.0 >> 16 == 0 => {
            let id = wparam.0 as i32;
            if !((*dialog).active)() || !capture_excluded(hwnd) {
                IDCANCEL.0
            } else if id == IDOK.0 {
                let Ok(edit) = GetDlgItem(Some(hwnd), TEXT) else {
                    let _ = EndDialog(hwnd, IDCANCEL.0 as isize);
                    return 1;
                };
                let mut text = [0u16; NOTE_LIMIT + 2];
                SetLastError(ERROR_SUCCESS);
                let length = GetWindowTextW(edit, &mut text).max(0) as usize;
                if length == 0 && GetLastError() != ERROR_SUCCESS {
                    let _ = EndDialog(hwnd, IDCANCEL.0 as isize);
                    return 1;
                }
                let limit = if (*dialog).ink_label {
                    LABEL_LIMIT
                } else {
                    NOTE_LIMIT
                };
                if let Some(note) = String::from_utf16(&text[..length])
                    .ok()
                    .filter(|_| length <= limit)
                {
                    (*dialog).note = Some(note.trim().to_owned());
                    IDOK.0
                } else {
                    IDCANCEL.0
                }
            } else if id == FORGET && !(*dialog).ink_label && (*dialog).restored.is_some() {
                FORGET
            } else if id == IDCANCEL.0 {
                IDCANCEL.0
            } else {
                return 0;
            }
        }
        _ => return 0,
    };
    let _ = EndDialog(hwnd, outcome as isize);
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::Cell,
        time::{Duration, Instant},
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetActiveWindow, GetFocus};

    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn ink_label_dialog_submits_with_edit_focus_and_respects_cancellation() {
        unsafe {
            let oversized = "中".repeat(LABEL_LIMIT + 1);
            for (command, value, expected) in [
                (Some(IDOK.0), "这里是导出按钮 🎨", Some("这里是导出按钮 🎨")),
                (Some(IDOK.0), "", Some("")),
                (Some(IDCANCEL.0), "取消的标签", None),
                (Some(IDOK.0), oversized.as_str(), None),
                (None, "失效的标签", None),
            ] {
                let verified = Cell::new(false);
                let deadline = Instant::now() + Duration::from_secs(3);
                let label = show_ink_label(HWND::default(), &|| {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if verified.get() {
                        return command.is_some();
                    }
                    let dialog = GetActiveWindow();
                    let Ok(edit) = GetDlgItem(Some(dialog), TEXT) else {
                        return true;
                    };
                    let default = SendMessageW(dialog, DM_GETDEFID, None, None).0 as u32 & 0xffff;
                    if GetFocus() != edit
                        || default != IDOK.0 as u32
                        || GetDlgItem(Some(dialog), FORGET).is_ok()
                    {
                        return false;
                    }
                    verified.set(true);
                    let Some(command) = command else { return false };
                    let text: Vec<_> = value.encode_utf16().chain([0]).collect();
                    SetWindowTextW(edit, PCWSTR(text.as_ptr())).is_ok()
                        && PostMessageW(
                            Some(dialog),
                            WM_COMMAND,
                            WPARAM(command as usize),
                            LPARAM(0),
                        )
                        .is_ok()
                });
                assert!(verified.get());
                assert_eq!(label.as_deref(), expected);
            }
        }
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn live_note_dialog_reviews_edits_and_closes_on_revocation() {
        unsafe {
            let restored = "原有本机笔记";
            for (command, next) in [
                (Some(IDOK.0), "新的本机任务笔记"),
                (Some(IDOK.0), ""),
                (Some(IDCANCEL.0), "取消的修改"),
                (Some(FORGET), restored),
                (None, restored),
            ] {
                let verified = Cell::new(false);
                let deadline = Instant::now() + Duration::from_secs(3);
                let decision = show_note(HWND::default(), Some(restored), &|| {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if verified.get() {
                        return command.is_some();
                    }
                    let hwnd = GetActiveWindow();
                    let Ok(edit) = GetDlgItem(Some(hwnd), TEXT) else {
                        return true;
                    };
                    let mut text = [0u16; NOTE_LIMIT + 2];
                    let written = GetWindowTextW(edit, &mut text).max(0) as usize;
                    let default = SendMessageW(hwnd, DM_GETDEFID, None, None).0 as u32 & 0xffff;
                    if String::from_utf16(&text[..written]).ok().as_deref() != Some(restored)
                        || default != IDCANCEL.0 as u32
                        || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_LAYERED.0 as isize == 0
                        || !capture_excluded(hwnd)
                    {
                        return false;
                    }
                    verified.set(true);
                    let Some(command) = command else {
                        return false;
                    };
                    let text: Vec<_> = next.encode_utf16().chain([0]).collect();
                    SetWindowTextW(edit, PCWSTR(text.as_ptr())).is_ok()
                        && PostMessageW(Some(hwnd), WM_COMMAND, WPARAM(command as usize), LPARAM(0))
                            .is_ok()
                });
                assert!(verified.get());
                match (command, decision) {
                    (Some(id), Choice::Submit(note)) if id == IDOK.0 => assert_eq!(note, next),
                    (Some(FORGET), Choice::Forget) | (None, Choice::Cancel) => {}
                    (Some(id), Choice::Cancel) if id == IDCANCEL.0 => {}
                    _ => panic!("Unexpected note dialog decision"),
                }
            }
        }
    }
}
