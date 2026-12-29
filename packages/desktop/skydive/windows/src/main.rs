#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(any(target_os = "windows", test))]
mod action_batch;
#[cfg(target_os = "windows")]
mod action_fixture;
#[cfg(any(target_os = "windows", test))]
mod canvas;
#[cfg(target_os = "windows")]
mod capture;
#[cfg(any(target_os = "windows", test))]
mod geometry;
#[cfg(target_os = "windows")]
mod h264;
#[cfg(target_os = "windows")]
mod ink;
#[cfg(any(target_os = "windows", test))]
mod live_audio;
#[cfg(any(target_os = "windows", test))]
mod live_finish;
#[cfg(any(target_os = "windows", test))]
mod live_ink;
#[cfg(any(target_os = "windows", test))]
mod live_ink_feedback;
#[cfg(any(target_os = "windows", test))]
mod live_line_ink;
#[cfg(any(target_os = "windows", test))]
mod live_loopback;
#[cfg(any(target_os = "windows", test))]
mod live_peer;
#[cfg(any(target_os = "windows", test))]
mod live_response_cancel;
#[cfg(target_os = "windows")]
mod live_window;
#[cfg(target_os = "windows")]
mod microphone;
#[cfg(any(target_os = "windows", test))]
mod picture_controls;
#[cfg(any(target_os = "windows", test))]
mod picture_model;
#[cfg(target_os = "windows")]
mod picture_window;
#[cfg(target_os = "windows")]
mod preview;
#[cfg(any(target_os = "windows", test))]
mod room_peer;
#[cfg(target_os = "windows")]
mod screens;
#[cfg(target_os = "windows")]
mod speaker;
#[cfg(any(target_os = "windows", test))]
mod task_store;
#[cfg(target_os = "windows")]
mod task_vault;
#[cfg(target_os = "windows")]
mod text_dialog;
#[cfg(any(target_os = "windows", test))]
mod video;
#[cfg(any(target_os = "windows", test))]
mod worker_pipe;

#[cfg(target_os = "windows")]
fn main() -> windows::core::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    let mode = mode.as_deref().and_then(std::ffi::OsStr::to_str);
    if args.next().is_none() {
        match mode {
            Some("--desktop-preview") => preview::run()?,
            Some("--test-actions") => action_fixture::run()?,
            Some("--test-h264") => h264::self_test()?,
            Some("--test-room-client") => room_peer::self_test().map_err(|_| {
                windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL)
            })?,
            Some("--test-wasapi") => speaker::self_test()?,
            Some(
                "--test-live"
                | "--test-voice"
                | "--test-live-displays"
                | "--test-live-ink"
                | "--test-live-cancel"
                | "--test-live-playback",
            ) => {
                let samples = h264::with_media_foundation(|| {
                    if mode == Some("--test-live-displays") {
                        h264::synthetic_composite()
                    } else {
                        h264::synthetic_annex_b(video::Size {
                            width: 320,
                            height: 240,
                        })
                    }
                })?;
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|_| {
                        windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL)
                    })?;
                let fixture = match mode {
                    Some("--test-voice") => live_loopback::Fixture::with_voice(),
                    Some("--test-live-ink") => live_loopback::Fixture::with_ink(),
                    Some("--test-live-cancel") => live_loopback::Fixture::with_cancel(),
                    Some("--test-live-playback") => live_loopback::Fixture::with_playback(true),
                    _ => live_loopback::Fixture::default(),
                };
                runtime.block_on(live_loopback::run(&samples, fixture));
                if mode == Some("--test-live-ink") {
                    println!("Skydive Live Ink loopback passed.");
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn main() {}
