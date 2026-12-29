#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(target_os = "windows")]
fn main() -> windows::core::Result<()> {
    use std::io::{Read, Write};
    use windows::{
        core::Error,
        Win32::{
            Foundation::{LPARAM, WPARAM},
            Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE},
            System::{
                Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
                Threading::GetCurrentThreadId,
            },
            UI::{
                Input::KeyboardAndMouse::{
                    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
                    MOD_SHIFT, VK_F10, VK_F9,
                },
                WindowsAndMessaging::{
                    GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY,
                    WM_QUIT,
                },
            },
        },
    };

    unsafe {
        if std::env::args_os().len() != 1
            || GetFileType(GetStdHandle(STD_INPUT_HANDLE)?) != FILE_TYPE_PIPE
            || GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)?) != FILE_TYPE_PIPE
        {
            return Ok(());
        }
        let modifiers = MOD_CONTROL | MOD_ALT | MOD_SHIFT;
        let chords = [(1, VK_F9, b'1', b'!', b'e'), (2, VK_F10, b'2', b'?', b's')];
        let mut active = Vec::new();
        let mut output = std::io::stdout().lock();
        let run = (|| -> windows::core::Result<()> {
            let mut message = MSG::default();
            let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
            for (id, key, ready, unavailable, event) in chords {
                let registered =
                    RegisterHotKey(None, id, modifiers | MOD_NOREPEAT, u32::from(key.0));
                let tag = if registered.is_ok() {
                    active.push((id, key, event));
                    ready
                } else {
                    unavailable
                };
                if output
                    .write_all(&[tag])
                    .and_then(|()| output.flush())
                    .is_err()
                {
                    return Ok(());
                }
            }
            if active.is_empty() {
                return Ok(());
            }
            let thread_id = GetCurrentThreadId();
            std::thread::spawn(move || {
                let mut input = std::io::stdin().lock();
                let mut buffer = [0; 16];
                while matches!(input.read(&mut buffer), Ok(count) if count > 0) {}
                let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            });
            loop {
                let result = GetMessageW(&mut message, None, 0, 0).0;
                if result == 0 {
                    return Ok(());
                }
                if result < 0 {
                    return Err(Error::from_win32());
                }
                if message.message != WM_HOTKEY {
                    continue;
                }
                let tag = active.iter().find_map(|(id, key, event)| {
                    let expected = (u32::from(key.0) << 16) | modifiers.0;
                    (message.wParam.0 == *id as usize && message.lParam.0 as u32 == expected)
                        .then_some(*event)
                });
                if let Some(tag) = tag {
                    if output
                        .write_all(&[tag])
                        .and_then(|()| output.flush())
                        .is_err()
                    {
                        return Ok(());
                    }
                }
            }
        })();
        for (id, _, _) in active {
            let _ = UnregisterHotKey(None, id);
        }
        run
    }
}

#[cfg(not(target_os = "windows"))]
fn main() {}
