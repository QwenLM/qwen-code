#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_state;
mod runtime;
mod skydive;

use command_group::GroupChild;
use desktop_state::{default_window_size, restore_window, zoom_after, SettingsStore, DEFAULT_ZOOM};
use runtime::{resolve_workspace, stop_runtime_handle, DesktopRuntime, SkydiveWorkspaceRequest};
use serde::{Deserialize, Serialize};
use skydive::{
    check_model_modes, HotkeyAction, ModelModes, SkydiveMode, SkydivePosition, SkydivePreview,
};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{
    AppHandle, Emitter, Listener, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

#[cfg(target_os = "windows")]
const BOOTSTRAP_URL: &str = "http://tauri.localhost";
#[cfg(not(target_os = "windows"))]
const BOOTSTRAP_URL: &str = "tauri://localhost";
#[cfg(target_os = "macos")]
static FULLSCREEN_HIDE_PENDING: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static FULLSCREEN_HIDE_GENERATION: AtomicU64 = AtomicU64::new(0);
// Keep the default first-launch workspace aligned with the Electron shell's
// getDefaultConversationWorkspacePath(), in the removed Electron package's
// packages/shared/src/config/storage.ts (PR 9085): ~/Documents/Qwen,
// relocatable through QWEN_DEFAULT_WORKSPACE_DIR (see default_workspace).
const DEFAULT_WORKSPACE_DIRECTORY: &str = "Qwen";
const DESKTOP_DOWNLOAD_URL: &str =
    "https://github.com/QwenLM/qwen-code/releases/tag/desktop-latest";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(3);
const UPDATE_FEED_URLS: [&str; 2] = [
    "https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/desktop/latest/desktop-latest.json",
    "https://github.com/QwenLM/qwen-code/releases/download/desktop-latest/desktop-latest.json",
];
// Managed deployments pin the app version and apply updates themselves; this
// is their hard off-switch for the startup update check (#12575).
const DISABLE_UPDATES_ENV: &str = "QWEN_DESKTOP_DISABLE_UPDATES";
const MAX_PREVIEW_ORIGINS: usize = 64;
// The webview engines expose no zoom UI, and the daemon-served Web Shell has
// no zoom setting of its own, so the shortcuts are captured in the page and
// handed to the shell, which owns and persists the factor. Tauri's own
// zoom_hotkeys_enabled polyfill is deliberately not used: it tracks the level
// in page-local state that resets on every document load and cannot be seeded
// with the persisted value.
const ZOOM_HOTKEY_SCRIPT: &str = r#"
(() => {
  if (window.self !== window.top) return;
  const send = (action) => {
    window.__TAURI__?.core?.invoke('change_zoom', { action })?.catch(() => {});
  };
  const zoomFor = (key) => {
    if (key === '-') return 'out';
    if (key === '=' || key === '+') return 'in';
    if (key === '0') return 'reset';
    return undefined;
  };
  window.addEventListener(
    'keydown',
    (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const action = zoomFor(event.key);
      if (!action) return;
      event.preventDefault();
      send(action);
    },
    true,
  );
  // A trackpad pinch reaches the page as a burst of ctrlKey wheel events whose
  // per-event deltaY is small, while a mouse notch arrives as a single large
  // one. Accumulate the deltas so one zoom step corresponds to one notch worth
  // of movement instead of one step per event: a gentle pinch would otherwise
  // sweep the factor to the clamp and persist it.
  const WHEEL_ZOOM_THRESHOLD = 60;
  let wheelDelta = 0;
  window.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey || event.shiftKey) {
        wheelDelta = 0;
        return;
      }
      // A horizontal swipe carries no deltaY: leave it and its scroll alone.
      if (event.deltaY === 0) return;
      wheelDelta += event.deltaY;
      // The gesture is ours from its first owned event, not only from the one
      // that commits a step. preventDefault just cancels the native scroll, so
      // without this the page's own wheel consumers still read the pinch - and
      // every sub-threshold accumulation event inside it - as a scroll that
      // provably will not happen: they drop the transcript selection and
      // anchor, and page older/newer history in. Both unowned early returns
      // sit above this, so a gesture the shell does not zoom on keeps
      // propagating untouched.
      event.preventDefault();
      event.stopPropagation();
      if (Math.abs(wheelDelta) < WHEEL_ZOOM_THRESHOLD) return;
      send(wheelDelta < 0 ? 'in' : 'out');
      wheelDelta = 0;
    },
    { capture: true, passive: false },
  );
})();
"#;
#[cfg(target_os = "macos")]
const MACOS_TITLEBAR_INIT_SCRIPT: &str = "window.__QWEN_CODE_MACOS_TITLEBAR__ = true;";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ErrorKind {
    Generic,
    RosettaMismatch,
}

#[derive(Clone, Serialize)]
struct RuntimeFailure {
    message: String,
    kind: ErrorKind,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapState {
    desktop_version: String,
    status: &'static str,
    workspace: Option<String>,
    error: Option<String>,
    error_kind: Option<ErrorKind>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationsDirState {
    /// The persisted Desktop choice; `None` means the daemon default root.
    configured_dir: Option<String>,
    /// The root the current runtime actually uses, for display only.
    effective_dir: Option<String>,
}

// The wire names are the strings ZOOM_HOTKEY_SCRIPT sends.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ZoomAction {
    In,
    Out,
    Reset,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStopped {
    runtime_id: u64,
    status: String,
}

// A runtime that has spawned but may still be inside DesktopRuntime::start's
// startup wait. Shares the child handle with the DesktopRuntime it becomes,
// so a stop during that window kills the in-flight daemon instead of
// orphaning it in its own process group.
struct PendingRuntime {
    generation: u64,
    child: Arc<Mutex<Option<GroupChild>>>,
    stopping: Arc<AtomicBool>,
}

impl PendingRuntime {
    fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        stop_runtime_handle(&self.child);
    }
}

struct ApplicationState {
    runtime: Mutex<Option<DesktopRuntime>>,
    pending_runtime: Mutex<Option<PendingRuntime>>,
    skydive: Mutex<SkydivePreview>,
    settings: SettingsStore,
    log_path: PathBuf,
    origin: Arc<Mutex<Option<Url>>>,
    preview_origins: Arc<Mutex<HashMap<String, Url>>>,
    last_error: Mutex<Option<RuntimeFailure>>,
    last_workspace: Mutex<Option<(PathBuf, bool)>>,
    last_conversations_dir: Mutex<Option<PathBuf>>,
    window_dirty: AtomicBool,
    start_generation: AtomicU64,
    starting: AtomicU64,
    is_rosetta: bool,
}

fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            bootstrap_state,
            change_zoom,
            choose_conversations_dir,
            choose_workspace,
            conversations_dir_state,
            open_download_page,
            open_logs,
            open_skydive,
            reset_conversations_dir,
            restart_runtime,
            set_skydive_position,
            set_web_preview_origin,
            install_update,
        ])
        .setup(setup_app);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Failed to initialize Qwen Code desktop: {error}");
            return;
        }
    };

    app.run(|app_handle, event| match event {
        RunEvent::WindowEvent { label, event, .. } if label == "main" => match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                app_handle
                    .state::<ApplicationState>()
                    .window_dirty
                    .store(true, Ordering::Relaxed);
            }
            #[cfg(target_os = "macos")]
            WindowEvent::Focused(true) => {
                cancel_pending_fullscreen_hide();
            }
            #[cfg(target_os = "macos")]
            WindowEvent::CloseRequested { api, .. } => {
                save_window_state(app_handle);
                api.prevent_close();
                if let Some(window) = app_handle.get_webview_window("main") {
                    if FULLSCREEN_HIDE_PENDING.load(Ordering::Acquire) {
                        return;
                    }
                    if window.is_fullscreen().unwrap_or(false) {
                        if window.set_fullscreen(false).is_err() {
                            FULLSCREEN_HIDE_PENDING.store(false, Ordering::Release);
                            return;
                        }
                        let hide_generation =
                            FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
                        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
                        let app = app_handle.clone();
                        let win = window.clone();
                        // ponytail: remove this delay when Tauri exposes fullscreen-exit events.
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_secs(2));
                            let _ = app.run_on_main_thread(move || {
                                if take_pending_fullscreen_hide(hide_generation) {
                                    let _ = win.hide();
                                }
                            });
                        });
                    } else {
                        let _ = window.hide();
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            WindowEvent::CloseRequested { .. } => save_window_state(app_handle),
            _ => {}
        },
        RunEvent::Exit | RunEvent::ExitRequested { .. } => {
            save_window_state(app_handle);
            stop_runtime(app_handle);
            if let Some(state) = app_handle.try_state::<ApplicationState>() {
                let mut preview = std::mem::take(&mut *lock(&state.skydive));
                preview.shutdown();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } if should_restore_main_window(
            has_visible_windows,
            app_handle.get_webview_window("main").is_some_and(|window| {
                !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false)
            }),
        ) =>
        {
            focus_main_window(app_handle)
        }
        _ => {}
    });
}

fn setup_app(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let settings = SettingsStore::load(&handle).map_err(std::io::Error::other)?;
    let window_state = settings.window();
    let zoom = settings.zoom().unwrap_or(DEFAULT_ZOOM);
    let log_path = desktop_log_path(&handle).map_err(std::io::Error::other)?;
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&log_path, b"");
    let origin = Arc::new(Mutex::new(None));
    let navigation_origin = Arc::clone(&origin);
    let preview_origins = Arc::new(Mutex::new(HashMap::new()));
    let navigation_preview_origins = Arc::clone(&preview_origins);
    let runtime_exit_handle = handle.clone();
    handle.listen("runtime-process-stopped", move |event| {
        let Ok(stopped) = serde_json::from_str::<RuntimeStopped>(event.payload()) else {
            return;
        };
        let state = runtime_exit_handle.state::<ApplicationState>();
        if lock(&state.runtime).as_ref().map(DesktopRuntime::id) != Some(stopped.runtime_id) {
            return;
        }
        stop_runtime(&runtime_exit_handle);
        *lock(&state.origin) = None;
        lock(&state.preview_origins).clear();
        let failure = RuntimeFailure {
            message: format!("Qwen Code stopped: {}", stopped.status),
            kind: classify_failure(state.is_rosetta, false),
        };
        *lock(&state.last_error) = Some(failure.clone());
        let _ = navigate_to_bootstrap(&runtime_exit_handle);
        let _ = runtime_exit_handle.emit("runtime-failed", failure);
    });
    let (width, height) = default_window_size();

    let window_builder =
        WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("index.html".into()))
            .title("Qwen Code")
            .inner_size(width, height)
            .min_inner_size(900.0, 600.0)
            // The native handler swallows OS file drops before the page sees them;
            // Web Shell owns drag-and-drop through HTML5 events.
            .disable_drag_drop_handler()
            .initialization_script(ZOOM_HOTKEY_SCRIPT)
            .on_page_load(|webview, payload| {
                if matches!(payload.event(), PageLoadEvent::Started) {
                    if let Some(state) = webview.try_state::<ApplicationState>() {
                        lock(&state.skydive).stop();
                    }
                }
                // Re-apply on every document: the bootstrap page and the
                // daemon-served Web Shell are separate loads of the same webview.
                if !matches!(payload.event(), PageLoadEvent::Finished) {
                    return;
                }
                if let Some(state) = webview.try_state::<ApplicationState>() {
                    let _ = webview.set_zoom(state.settings.zoom().unwrap_or(DEFAULT_ZOOM));
                    if let Some(origin) = lock(&state.origin)
                        .as_ref()
                        .filter(|origin| is_same_origin(payload.url(), origin))
                    {
                        if let Some(token) = lock(&state.skydive).authorize_document() {
                            let origin =
                                serde_json::to_string(origin.as_str().trim_end_matches('/'))
                                    .expect("serialize Web Shell origin");
                            let _ = webview.eval(format!(
                        "if (window.self === window.top && location.origin === {origin}) {{\
                            window.__QWEN_CODE_SKYDIVE__ = '{token}';\
                            window.dispatchEvent(new Event('qwen-skydive-ready'));\
                        }}"
                    ));
                        }
                    }
                }
            })
            .on_navigation(move |url| {
                is_allowed_navigation(url, &navigation_origin, &navigation_preview_origins)
            })
            .on_new_window(|url, _features| {
                if is_safe_external_url(&url) {
                    let _ = open::that_detached(url.as_str());
                }
                NewWindowResponse::Deny
            })
            .on_download(|webview, event| match event {
                DownloadEvent::Requested { url, .. } => webview
                    .url()
                    .ok()
                    .and_then(|current| origin_of(&current).ok())
                    .is_some_and(|current_origin| {
                        url.scheme() == "blob"
                            && lock(&webview.app_handle().state::<ApplicationState>().origin)
                                .as_ref()
                                .is_some_and(|runtime_origin| current_origin == *runtime_origin)
                    }),
                DownloadEvent::Finished { .. } => true,
                _ => false,
            });
    #[cfg(target_os = "macos")]
    let window_builder = window_builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .initialization_script(MACOS_TITLEBAR_INIT_SCRIPT);
    let window = window_builder.build()?;
    restore_window(&window, window_state.as_ref());
    // Applied before the first document loads; on_page_load re-applies it for
    // every later document, including the daemon-served Web Shell.
    let _ = window.set_zoom(zoom);

    handle.manage(ApplicationState {
        runtime: Mutex::new(None),
        pending_runtime: Mutex::new(None),
        skydive: Mutex::new(SkydivePreview::for_desktop(&handle)),
        settings,
        log_path,
        origin,
        preview_origins,
        last_error: Mutex::new(None),
        last_workspace: Mutex::new(None),
        last_conversations_dir: Mutex::new(None),
        window_dirty: AtomicBool::new(false),
        start_generation: AtomicU64::new(0),
        starting: AtomicU64::new(0),
        is_rosetta: is_running_under_rosetta(),
    });
    let hotkey_app = handle.clone();
    let state = handle.state::<ApplicationState>();
    let hotkeys = lock(&state.skydive).start_hotkeys(move |action| {
        let app = hotkey_app.clone();
        let _ = hotkey_app.run_on_main_thread(move || match action {
            HotkeyAction::Entry => reveal_skydive_entry(&app),
            HotkeyAction::Stop => {
                if let Some(state) = app.try_state::<ApplicationState>() {
                    lock(&state.skydive).stop_from_shortcut();
                }
            }
        });
    });
    if let Err(error) = hotkeys {
        eprintln!("{error}");
    }

    match initial_workspace(&handle) {
        Ok((workspace, create_if_missing)) => {
            start_runtime_async(handle.clone(), workspace, create_if_missing)
        }
        Err(error) => {
            let failure = RuntimeFailure {
                message: error,
                kind: ErrorKind::Generic,
            };
            *lock(&handle.state::<ApplicationState>().last_error) = Some(failure.clone());
            let _ = handle.emit("runtime-failed", failure);
        }
    }
    check_updates_silently(handle.clone());
    spawn_window_state_flusher(handle);
    Ok(())
}

#[tauri::command]
fn bootstrap_state(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
) -> Result<BootstrapState, String> {
    require_bootstrap_origin(&webview)?;
    let starting = state.starting.load(Ordering::SeqCst) != 0;
    let running = lock(&state.runtime).is_some();
    let workspace = bootstrap_workspace(
        lock(&state.last_workspace).clone(),
        state.settings.workspace(),
    );
    let last_error = lock(&state.last_error).clone();
    Ok(BootstrapState {
        desktop_version: env!("CARGO_PKG_VERSION").to_string(),
        status: if running {
            "ready"
        } else if starting {
            "starting"
        } else {
            "idle"
        },
        workspace: workspace.map(|path| path.to_string_lossy().into_owned()),
        error: last_error.as_ref().map(|failure| failure.message.clone()),
        error_kind: last_error.map(|failure| failure.kind),
    })
}

fn bootstrap_workspace(
    last_workspace: Option<(PathBuf, bool)>,
    persisted_workspace: Option<PathBuf>,
) -> Option<PathBuf> {
    last_workspace
        .map(|(workspace, _)| workspace)
        .or(persisted_workspace)
}

// Unlike the commands above, this one is reachable from the daemon-served Web
// Shell as well as the bootstrap page: the shortcuts are captured inside
// whichever document currently fills the window. Both origins are listed in
// capabilities/, which is what keeps other pages from reaching it.
#[tauri::command]
fn change_zoom(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
    action: ZoomAction,
) -> Result<(), String> {
    let current = state.settings.zoom().unwrap_or(DEFAULT_ZOOM);
    let zoom = match action {
        ZoomAction::In => zoom_after(current, 1),
        ZoomAction::Out => zoom_after(current, -1),
        ZoomAction::Reset => DEFAULT_ZOOM,
    };
    webview
        .set_zoom(zoom)
        .map_err(|error| format!("Failed to set zoom: {error}"))?;
    state.settings.stage_zoom(zoom);
    state.window_dirty.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
async fn choose_workspace(
    webview: WebviewWindow,
    app: AppHandle,
) -> Result<Option<String>, String> {
    require_bootstrap_origin(&webview)?;
    let folder = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            app.dialog()
                .file()
                .set_title("Choose a Qwen Code workspace")
                .blocking_pick_folder()
        }
    })
    .await
    .map_err(|error| format!("Failed to show workspace picker: {error}"))?;
    let Some(folder) = folder else {
        return Ok(None);
    };
    let workspace = folder
        .into_path()
        .map_err(|error| format!("Failed to read selected workspace: {error}"))?;
    start_runtime_async(app, workspace.clone(), false);
    Ok(Some(workspace.to_string_lossy().into_owned()))
}

// Reachable from the daemon-served Web Shell (Settings panel) as well as the
// bootstrap page; capabilities/ lists both origins. Picking a folder persists
// the choice and restarts the runtime, because the daemon pins the
// Conversations root for its whole lifetime (#15298). Nothing is moved or
// deleted: existing conversations stay under the previous root.
#[tauri::command]
async fn choose_conversations_dir(
    webview: WebviewWindow,
    app: AppHandle,
) -> Result<Option<String>, String> {
    require_desktop_origin(&webview)?;
    let folder = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            app.dialog()
                .file()
                .set_title("Choose a Conversations folder")
                .blocking_pick_folder()
        }
    })
    .await
    .map_err(|error| format!("Failed to show Conversations folder picker: {error}"))?;
    let Some(folder) = folder else {
        return Ok(None);
    };
    let dir = folder
        .into_path()
        .map_err(|error| format!("Failed to read selected Conversations folder: {error}"))?;
    if apply_conversations_dir(&app, Some(dir.clone()))? {
        return Ok(Some(dir.to_string_lossy().into_owned()));
    }
    Ok(None)
}

#[tauri::command]
fn reset_conversations_dir(webview: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_desktop_origin(&webview)?;
    apply_conversations_dir(&app, None).map(|_| ())
}

#[tauri::command]
fn conversations_dir_state(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
) -> Result<ConversationsDirState, String> {
    require_desktop_origin(&webview)?;
    let configured_dir = state.settings.conversations_dir();
    let effective_dir = lock(&state.last_conversations_dir).clone();
    Ok(ConversationsDirState {
        configured_dir: configured_dir.map(|path| path.to_string_lossy().into_owned()),
        effective_dir: effective_dir.map(|path| path.to_string_lossy().into_owned()),
    })
}

// Live Web Preview tabs in Web Shell render an outer `about:srcdoc` iframe
// containing an inner `<iframe src="<preview url>">`. WebKitGTK and WKWebView
// invoke `on_navigation` for subframe loads too, so Web Shell registers each
// open preview tab's origin here before mounting the frame and clears it on
// change or unmount.
#[tauri::command]
fn set_web_preview_origin(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
    id: String,
    url: Option<String>,
) -> Result<(), String> {
    let runtime_origin = require_runtime_origin(&webview)?;
    let mut origins = lock(&state.preview_origins);
    update_web_preview_origin(&mut origins, &id, url.as_deref(), &runtime_origin)
}

// Persists the selection before restarting so a failed start cannot lose the
// choice, then restarts the current runtime against the new root. The daemon
// creates the root lazily on first use; the shell must not pre-create it.
fn apply_conversations_dir(app: &AppHandle, dir: Option<PathBuf>) -> Result<bool, String> {
    let state = app.state::<ApplicationState>();
    if state.settings.conversations_dir() == dir {
        // Re-selecting the current folder (or resetting when already on the
        // default) must not restart the runtime and interrupt live sessions.
        return Ok(false);
    }
    match &dir {
        Some(dir) => state.settings.set_conversations_dir(dir.clone())?,
        None => state.settings.clear_conversations_dir()?,
    }
    // The running daemon is about to be superseded, so its root is now stale.
    // Clear it so the panel reports the transition (the pending choice for
    // select, "Daemon default" for reset) instead of the old path until the
    // new runtime reaches runtime-ready.
    *lock(&state.last_conversations_dir) = None;
    let last_workspace = lock(&state.last_workspace).clone();
    let (workspace, create_if_missing) = match last_workspace {
        Some(workspace) => workspace,
        None => initial_workspace(app)?,
    };
    start_runtime_async(app.clone(), workspace, create_if_missing);
    Ok(true)
}

#[tauri::command]
fn restart_runtime(webview: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    let last_workspace = lock(&app.state::<ApplicationState>().last_workspace).clone();
    let (workspace, create_if_missing) = match last_workspace {
        Some(workspace) => workspace,
        None => initial_workspace(&app)?,
    };
    start_runtime_async(app, workspace, create_if_missing);
    Ok(())
}

#[tauri::command]
fn open_download_page(webview: WebviewWindow) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    open::that_detached(DESKTOP_DOWNLOAD_URL).map_err(|error| {
        format!(
            "Failed to open download page: {error}. Open {DESKTOP_DOWNLOAD_URL} in your browser."
        )
    })
}

#[tauri::command]
fn open_logs(webview: WebviewWindow, state: State<'_, ApplicationState>) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    if let Some(parent) = state.log_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create desktop log directory: {error}"))?;
    }
    if !state.log_path.exists() {
        fs::write(&state.log_path, b"")
            .map_err(|error| format!("Failed to create desktop log: {error}"))?;
    }
    open::that_detached(&state.log_path)
        .map_err(|error| format!("Failed to open desktop logs: {error}"))
}

#[tauri::command]
async fn install_update(webview: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    let update = check_for_update(&app)
        .await?
        .ok_or_else(|| "No desktop update is available.".to_string())?;
    let version = update.version.clone();
    let confirmed = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            app.dialog()
                .message(format!(
                    "Install Qwen Code Desktop {version} and restart now?"
                ))
                .title("Qwen Code update")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Install and restart".to_string(),
                    "Cancel".to_string(),
                ))
                .blocking_show()
        }
    })
    .await
    .map_err(|error| format!("Failed to show update confirmation: {error}"))?;
    if !confirmed {
        return Ok(());
    }
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| format!("Failed to install update: {error}"))?;
    app.request_restart();
    Ok(())
}

fn start_runtime_async(app: AppHandle, workspace: PathBuf, create_if_missing: bool) {
    stop_runtime(&app);
    let generation = {
        let state = app.state::<ApplicationState>();
        *lock(&state.last_workspace) = Some((workspace.clone(), create_if_missing));
        let generation = state.start_generation.fetch_add(1, Ordering::SeqCst) + 1;
        state.starting.store(generation, Ordering::SeqCst);
        generation
    };
    *lock(&app.state::<ApplicationState>().last_error) = None;
    let _ = app.emit("runtime-starting", workspace.to_string_lossy().into_owned());
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ApplicationState>();
        // Read the persisted root inside the start task so a restart always
        // uses the latest choice, even when several restarts race.
        let conversations_dir = state.settings.conversations_dir();
        // Creating the default workspace touches ~/Documents, which can raise
        // the macOS TCC prompt, so it runs here (off the main thread) instead
        // of during setup.
        if create_if_missing {
            if let Err(error) = ensure_workspace_dir(&workspace) {
                emit_runtime_failure(&app, generation, error, false);
                return;
            }
        }
        let canonical = match resolve_workspace(&workspace) {
            Ok(path) => path,
            Err(error) => {
                emit_runtime_failure(&app, generation, error, false);
                return;
            }
        };
        if let Err(error) = state.settings.set_workspace(canonical.clone()) {
            emit_runtime_failure(&app, generation, error, false);
            return;
        }
        let registered = app.clone();
        match DesktopRuntime::start(
            &app,
            &canonical,
            conversations_dir.as_deref(),
            &state.log_path,
            move |child, stopping| {
                let state = registered.state::<ApplicationState>();
                let pending = PendingRuntime {
                    generation,
                    child,
                    stopping,
                };
                let mut slot = lock(&state.pending_runtime);
                if state.start_generation.load(Ordering::SeqCst) == generation {
                    *slot = Some(pending);
                } else {
                    drop(slot);
                    pending.stop();
                }
            },
        ) {
            Ok(runtime) => {
                if state.start_generation.load(Ordering::SeqCst) != generation {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    return;
                }
                let origin = match origin_of(runtime.base_url()) {
                    Ok(origin) => origin,
                    Err(error) => {
                        runtime.stop();
                        clear_pending_runtime(&state, generation);
                        emit_runtime_failure(&app, generation, error, false);
                        return;
                    }
                };
                *lock(&state.origin) = Some(origin);
                let Some(window) = app.get_webview_window("main") else {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    emit_runtime_failure(
                        &app,
                        generation,
                        "Desktop window is unavailable.".to_string(),
                        false,
                    );
                    return;
                };
                if let Err(error) = window.navigate(runtime.authenticated_web_url()) {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    emit_runtime_failure(
                        &app,
                        generation,
                        format!("Failed to authenticate and load Web Shell: {error}"),
                        false,
                    );
                    return;
                }
                let mut runtime_slot = lock(&state.runtime);
                if state.start_generation.load(Ordering::SeqCst) != generation {
                    drop(runtime_slot);
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    return;
                }
                *runtime_slot = Some(runtime);
                drop(runtime_slot);
                clear_pending_runtime(&state, generation);
                if state
                    .starting
                    .compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    // Only a runtime that actually reached "ready" becomes the
                    // effective Conversations root; a failed start must not
                    // report the pending choice as in use.
                    *lock(&state.last_conversations_dir) = conversations_dir.clone();
                    let _ = app.emit("runtime-ready", canonical.to_string_lossy().into_owned());
                }
            }
            Err(error) => {
                clear_pending_runtime(&state, generation);
                emit_runtime_failure(&app, generation, error, true);
            }
        }
    });
}

fn classify_failure(is_rosetta: bool, is_runtime_failure: bool) -> ErrorKind {
    if is_rosetta && is_runtime_failure {
        ErrorKind::RosettaMismatch
    } else {
        ErrorKind::Generic
    }
}

fn emit_runtime_failure(app: &AppHandle, generation: u64, error: String, is_runtime_failure: bool) {
    let state = app.state::<ApplicationState>();
    if state.start_generation.load(Ordering::SeqCst) != generation {
        return;
    }
    state
        .starting
        .compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst)
        .ok();
    *lock(&state.origin) = None;
    lock(&state.preview_origins).clear();
    *lock(&state.last_conversations_dir) = None;
    let failure = RuntimeFailure {
        message: error,
        kind: classify_failure(state.is_rosetta, is_runtime_failure),
    };
    *lock(&state.last_error) = Some(failure.clone());
    let _ = navigate_to_bootstrap(app);
    let _ = app.emit("runtime-failed", failure);
}

fn stop_runtime(app: &AppHandle) {
    let state = app.state::<ApplicationState>();
    state.start_generation.fetch_add(1, Ordering::SeqCst);
    state.starting.store(0, Ordering::SeqCst);
    lock(&state.preview_origins).clear();
    let runtime = lock(&state.runtime).take();
    lock(&state.skydive).stop();
    if let Some(runtime) = runtime {
        runtime.stop();
    }
    // Kill any daemon still inside DesktopRuntime::start's startup wait.
    // Shares the child handle with a live runtime, so the take() inside
    // stop_runtime_handle keeps this idempotent.
    let pending = lock(&state.pending_runtime).take();
    if let Some(pending) = pending {
        pending.stop();
    }
}

fn clear_pending_runtime(state: &ApplicationState, generation: u64) {
    let mut pending = lock(&state.pending_runtime);
    if pending.as_ref().map(|runtime| runtime.generation) == Some(generation) {
        pending.take();
    }
}

// Resolves the initial workspace and whether it is the derived first-launch
// default that must be created before starting the runtime. Path resolution
// only: directory creation happens off the main thread in start_runtime_async
// because the first touch of ~/Documents can trigger the macOS TCC prompt.
fn initial_workspace(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    if let Some(workspace) = std::env::var_os("QWEN_DESKTOP_WORKSPACE") {
        return Ok((PathBuf::from(workspace), false));
    }
    if let Some(workspace) = app.state::<ApplicationState>().settings.workspace() {
        return Ok((workspace, false));
    }
    default_workspace(app)
}

fn default_workspace(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    // Matches the Electron shell, where an empty override falls back to the
    // ~/Documents/Qwen default.
    let override_dir =
        default_workspace_override_dir(std::env::var_os("QWEN_DEFAULT_WORKSPACE_DIR"));
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("Failed to resolve the home directory: {error}"))?;
    Ok((default_workspace_path(&home, override_dir.as_deref()), true))
}

// An empty override is treated as unset so the ~/Documents/Qwen default wins,
// mirroring the Electron shell's `||` fallback.
fn default_workspace_override_dir(value: Option<OsString>) -> Option<PathBuf> {
    value
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

fn default_workspace_path(home: &Path, override_dir: Option<&Path>) -> PathBuf {
    match override_dir {
        Some(dir) => dir.to_path_buf(),
        None => home.join("Documents").join(DEFAULT_WORKSPACE_DIRECTORY),
    }
}

// Creates the default workspace directory. Kept separate from path
// resolution so it can run off the main thread and be tested on its own.
fn ensure_workspace_dir(workspace: &Path) -> Result<(), String> {
    fs::create_dir_all(workspace).map_err(|error| {
        format!(
            "Failed to create the default workspace {}: {error}",
            workspace.display()
        )
    })
}

fn desktop_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_log_dir()
        .map(|path| path.join("desktop-runtime.log"))
        .map_err(|error| format!("Failed to resolve desktop log directory: {error}"))
}

fn save_window_state(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = app
            .state::<ApplicationState>()
            .settings
            .save_window(&window);
    }
}

fn spawn_window_state_flusher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(300));
        let state = app.state::<ApplicationState>();
        if state.window_dirty.swap(false, Ordering::Relaxed) {
            save_window_state(&app);
        }
    });
}

fn focus_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    cancel_pending_fullscreen_hide();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

const FOCUS_SKYDIVE_ENTRY_SCRIPT: &str = r#"
(() => {
  const entries = [...document.querySelectorAll(
    '[data-web-shell-root] button[data-web-shell-skydive-button]:enabled'
  )].filter((button) =>
    !button.closest('[hidden], [inert], [aria-hidden="true"]') &&
    button.getClientRects().length > 0 &&
    getComputedStyle(button).visibility === 'visible'
  );
  const activeEntry = entries.find((button) =>
    button.closest('[data-web-shell-chat-pane][data-pane-active]')
  );
  (activeEntry ?? entries[0])?.focus();
})();
"#;

fn reveal_skydive_entry(app: &AppHandle) {
    focus_main_window(app);
    if let Some(window) = app.get_webview_window("main") {
        if require_runtime_origin(&window).is_ok() {
            let _ = window.eval(FOCUS_SKYDIVE_ENTRY_SCRIPT);
        }
    }
}

#[cfg(target_os = "macos")]
fn cancel_pending_fullscreen_hide() {
    FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel);
    FULLSCREEN_HIDE_PENDING.store(false, Ordering::Release);
}

#[cfg(target_os = "macos")]
fn take_pending_fullscreen_hide(generation: u64) -> bool {
    FULLSCREEN_HIDE_GENERATION.load(Ordering::Acquire) == generation
        && FULLSCREEN_HIDE_PENDING.swap(false, Ordering::AcqRel)
}

#[cfg(target_os = "macos")]
fn should_restore_main_window(has_visible_windows: bool, main_needs_restore: bool) -> bool {
    !has_visible_windows || main_needs_restore || FULLSCREEN_HIDE_PENDING.load(Ordering::Relaxed)
}

fn navigate_to_bootstrap(app: &AppHandle) -> Result<(), String> {
    let url = Url::parse(BOOTSTRAP_URL)
        .map_err(|error| format!("Failed to construct bootstrap URL: {error}"))?;
    app.get_webview_window("main")
        .ok_or_else(|| "Desktop window is unavailable.".to_string())?
        .navigate(url)
        .map_err(|error| format!("Failed to show desktop recovery page: {error}"))
}

fn require_bootstrap_origin(webview: &WebviewWindow) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|error| format!("Failed to read calling webview URL: {error}"))?;
    if is_bootstrap_url(&url) {
        Ok(())
    } else {
        Err("This command is only available from the desktop shell.".to_string())
    }
}

// Desktop-owned settings commands accept the bootstrap page and the
// daemon-served Web Shell (the Settings panel lives there). The capability
// files already restrict which origins may invoke them; this guards against
// any other document loaded into the window.
fn require_desktop_origin(webview: &WebviewWindow) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|error| format!("Failed to read calling webview URL: {error}"))?;
    if is_bootstrap_url(&url) {
        return Ok(());
    }
    let state = webview.app_handle().state::<ApplicationState>();
    if lock(&state.origin)
        .as_ref()
        .is_some_and(|allowed| is_same_origin(&url, allowed))
    {
        Ok(())
    } else {
        Err("This command is only available from the desktop shell.".to_string())
    }
}

fn require_runtime_origin(webview: &WebviewWindow) -> Result<Url, String> {
    let url = webview
        .url()
        .map_err(|error| format!("Failed to read calling webview URL: {error}"))?;
    let state = webview.app_handle().state::<ApplicationState>();
    if let Some(allowed) = lock(&state.origin).clone() {
        if is_same_origin(&url, &allowed) {
            return Ok(allowed);
        }
    }
    Err("This command is only available from the daemon-served Web Shell.".to_string())
}

#[tauri::command]
async fn open_skydive(
    webview: WebviewWindow,
    document_token: String,
    workspace: Option<SkydiveWorkspaceRequest>,
    mode: Option<SkydiveMode>,
) -> Result<Option<ModelModes>, String> {
    if webview.label() != "main" {
        return Err("Skydive can only open from the main desktop window.".to_string());
    }
    let origin = require_runtime_origin(&webview)?;
    let (runtime_id, lookup, generation) = {
        let state = webview.state::<ApplicationState>();
        let generation = lock(&state.skydive).begin_open(&document_token)?;
        let runtime = lock(&state.runtime);
        let runtime = runtime
            .as_ref()
            .filter(|runtime| is_same_origin(runtime.base_url(), &origin))
            .ok_or_else(|| "The desktop runtime is unavailable.".to_string())?;
        (runtime.id(), runtime.skydive_workspace_lookup(), generation)
    };
    let request = workspace.unwrap_or_default();
    let workspace = {
        let lookup = lookup.clone();
        let request = request.clone();
        tauri::async_runtime::spawn_blocking(move || lookup.resolve(request))
            .await
            .map_err(|_| "The Skydive workspace could not be verified.".to_string())??
    };
    let runtime_is_current = |runtime: &Option<DesktopRuntime>, origin: &Url| {
        runtime.as_ref().is_some_and(|runtime| {
            runtime.id() == runtime_id && is_same_origin(runtime.base_url(), origin)
        })
    };
    let (worker, supports_live) = {
        let origin = require_runtime_origin(&webview)?;
        let state = webview.state::<ApplicationState>();
        let runtime = lock(&state.runtime);
        if !runtime_is_current(&runtime, &origin) {
            return Err("The desktop runtime is unavailable.".to_string());
        }
        let mut preview = lock(&state.skydive);
        if preview.reveal_existing(&document_token, generation, &workspace, mode)? {
            return Ok(None);
        }
        (preview.model_worker(), preview.supports_live())
    };
    let (modes, mut workspace) = if mode == Some(SkydiveMode::Local) {
        (ModelModes::default(), workspace)
    } else {
        let lookup = lookup.clone();
        let request = request.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let modes = check_model_modes(worker, supports_live);
            if mode.is_some() {
                let current = lookup.resolve(request)?;
                if workspace.id != current.id {
                    return Err("The Skydive workspace changed before opening.".to_string());
                }
                Ok((modes, current))
            } else {
                Ok((modes, workspace))
            }
        })
        .await
        .map_err(|_| "The Skydive model configuration could not be checked.".to_string())??
    };
    loop {
        let stopping = {
            let origin = require_runtime_origin(&webview)?;
            let state = webview.state::<ApplicationState>();
            let runtime = lock(&state.runtime);
            if !runtime_is_current(&runtime, &origin) {
                return Err("The desktop runtime is unavailable.".to_string());
            }
            let mut preview = lock(&state.skydive);
            if preview.reveal_existing(&document_token, generation, &workspace, mode)? {
                return Ok(None);
            }
            if let Some(stopping) =
                preview.prepare_start(&document_token, generation, &workspace, mode, modes)?
            {
                stopping
            } else if let Some(mode) = mode {
                preview.start(&workspace, mode, modes)?;
                return Ok(None);
            } else {
                return Ok(Some(modes));
            }
        };
        let lookup = lookup.clone();
        let request = request.clone();
        let current = tauri::async_runtime::spawn_blocking(move || {
            if !stopping.wait() {
                return Err("The previous Skydive preview could not be stopped.".to_string());
            }
            lookup.resolve(request)
        })
        .await
        .map_err(|_| "The Skydive workspace could not be rechecked.".to_string())??;
        if workspace.id != current.id {
            return Err("The Skydive workspace changed before opening.".to_string());
        }
        workspace = current;
    }
}

#[tauri::command]
async fn set_skydive_position(
    webview: WebviewWindow,
    document_token: String,
    workspace: Option<SkydiveWorkspaceRequest>,
    position: SkydivePosition,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err(
            "Skydive positions are only available from the main desktop window.".to_string(),
        );
    }
    let origin = require_runtime_origin(&webview)?;
    let (runtime_id, lookup, target) = {
        let state = webview.state::<ApplicationState>();
        let runtime = lock(&state.runtime);
        let runtime = runtime
            .as_ref()
            .filter(|runtime| is_same_origin(runtime.base_url(), &origin))
            .ok_or_else(|| "The desktop runtime is unavailable.".to_string())?;
        let target = lock(&state.skydive).begin_position(&document_token)?;
        (runtime.id(), runtime.skydive_workspace_lookup(), target)
    };
    let workspace =
        tauri::async_runtime::spawn_blocking(move || lookup.resolve(workspace.unwrap_or_default()))
            .await
            .map_err(|_| "The Skydive workspace could not be verified.".to_string())??;
    let origin = require_runtime_origin(&webview)?;
    let state = webview.state::<ApplicationState>();
    let runtime = lock(&state.runtime);
    if !runtime.as_ref().is_some_and(|runtime| {
        runtime.id() == runtime_id && is_same_origin(runtime.base_url(), &origin)
    }) {
        return Err("The desktop runtime is unavailable.".to_string());
    }
    let mut preview = lock(&state.skydive);
    preview.set_position(&document_token, target, &workspace, position)
}

fn is_allowed_navigation(
    url: &Url,
    origin: &Mutex<Option<Url>>,
    preview_origins: &Mutex<HashMap<String, Url>>,
) -> bool {
    let runtime_origin = lock(origin).clone();
    is_bootstrap_url(url)
        // Untrusted srcdoc previews in packages/web-shell rely on CSP and
        // sandbox="allow-scripts" without allow-same-origin; keep their origin
        // isolated from the daemon-served shell.
        || url.as_str() == "about:srcdoc"
        || runtime_origin
            .as_ref()
            .is_some_and(|allowed| is_same_origin(url, allowed))
        // `on_navigation` receives only the target URL, so registered preview
        // origins cannot be confined to subframes here; the preview frame's own
        // sandbox omits allow-top-navigation, which is the real guard.
        || (runtime_origin.is_some()
            && lock(preview_origins)
                .values()
                .any(|allowed| is_same_origin(url, allowed)))
}

fn is_loopback_preview_host(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    host.eq_ignore_ascii_case("localhost")
        || host == "[::1]"
        || host == "0.0.0.0"
        || host.eq_ignore_ascii_case("host.docker.internal")
        || host.to_ascii_lowercase().ends_with(".localhost")
        || host.starts_with("127.")
}

fn preview_origin_of(raw: &str, runtime_origin: &Url) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|error| format!("Invalid preview URL: {error}"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Preview URL must be an http or https URL without credentials.".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("Preview URL must include a host.".to_string());
    };
    if host.ends_with('.') {
        return Err("Preview URL host must not end with a trailing dot.".to_string());
    }
    // Reject the daemon's own origin (including loopback aliases and HTTPS
    // upgrades on the same port), matching web-preview.ts's protectedOrigin().
    if is_loopback_preview_host(host)
        && parsed.port_or_known_default() == runtime_origin.port_or_known_default()
    {
        return Err("Refusing to preview the daemon origin.".to_string());
    }
    let mut origin = parsed;
    origin.set_path("/");
    origin.set_query(None);
    origin.set_fragment(None);
    Ok(origin)
}

fn update_web_preview_origin(
    origins: &mut HashMap<String, Url>,
    id: &str,
    url: Option<&str>,
    runtime_origin: &Url,
) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid preview tab id.".to_string());
    }
    let Some(raw) = url.map(str::trim).filter(|value| !value.is_empty()) else {
        origins.remove(id);
        return Ok(());
    };
    let preview_origin = preview_origin_of(raw, runtime_origin)?;
    if !origins.contains_key(id) && origins.len() >= MAX_PREVIEW_ORIGINS {
        return Err("Too many active preview origins.".to_string());
    }
    origins.insert(id.to_string(), preview_origin);
    Ok(())
}

fn is_bootstrap_url(url: &Url) -> bool {
    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return true;
    }
    cfg!(target_os = "windows")
        && matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
}

fn origin_of(url: &Url) -> Result<Url, String> {
    let mut origin = url.clone();
    origin.set_path("/");
    origin.set_query(None);
    origin.set_fragment(None);
    if origin.scheme() != "http" || origin.host_str() != Some("127.0.0.1") {
        return Err(format!("Refusing non-loopback runtime URL: {origin}"));
    }
    Ok(origin)
}

fn is_same_origin(url: &Url, origin: &Url) -> bool {
    url.scheme() == origin.scheme()
        && url.host_str() == origin.host_str()
        && url.port_or_known_default() == origin.port_or_known_default()
}

fn updates_disabled() -> bool {
    updates_disabled_value(std::env::var_os(DISABLE_UPDATES_ENV).as_deref())
}

fn updates_disabled_value(value: Option<&OsStr>) -> bool {
    value == Some(OsStr::new("1"))
}

fn check_updates_silently(app: AppHandle) {
    if cfg!(debug_assertions) || updates_disabled() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let Ok(Some(update)) = check_for_update(&app).await else {
            return;
        };
        let _ = app.emit("update-available", update.version.clone());
        let version = update.version.clone();
        let confirmed = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            let version = version.clone();
            move || {
                app.dialog()
                    .message(format!(
                        "Qwen Code Desktop {version} is available. Install and restart now?"
                    ))
                    .title("Qwen Code update")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Install and restart".to_string(),
                        "Later".to_string(),
                    ))
                    .blocking_show()
            }
        })
        .await;
        if !matches!(confirmed, Ok(true)) {
            return;
        }
        if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
            let _ = tauri::async_runtime::spawn_blocking({
                let app = app.clone();
                let version = version.clone();
                move || {
                    app.dialog()
                        .message(format!(
                            "Qwen Code Desktop {version} could not be installed.\n\n{error}\n\nSave your work before quitting. Reinstall Qwen Code if it does not reopen."
                        ))
                        .title("Qwen Code update failed")
                        .kind(MessageDialogKind::Error)
                        .blocking_show()
                }
            })
            .await;
            return;
        }
        app.request_restart();
    });
}

fn configured_updater_endpoints(app: &AppHandle) -> Option<Vec<String>> {
    let updater = app.config().plugins.0.get("updater")?;
    let endpoints = updater.get("endpoints")?.as_array()?;
    Some(
        endpoints
            .iter()
            .filter_map(|endpoint| endpoint.as_str().map(|url| url.to_string()))
            .collect(),
    )
}

fn configured_updater_target_from_plugins(
    plugins: &HashMap<String, serde_json::Value>,
) -> Option<String> {
    let target = plugins
        .get("qwenDesktop")?
        .get("updaterTarget")?
        .as_str()?
        .trim();
    if target.is_empty() {
        None
    } else {
        Some(target.to_string())
    }
}

fn configured_updater_target(app: &AppHandle) -> Option<String> {
    configured_updater_target_from_plugins(&app.config().plugins.0)
}

fn resolve_update_endpoints(configured: Option<Vec<String>>) -> Vec<String> {
    match configured {
        Some(endpoints) => endpoints,
        None => UPDATE_FEED_URLS
            .iter()
            .map(|feed| (*feed).to_string())
            .collect(),
    }
}

async fn check_for_update(app: &AppHandle) -> Result<Option<Update>, String> {
    let app = app.clone();
    let endpoints = resolve_update_endpoints(configured_updater_endpoints(&app));
    if endpoints.is_empty() {
        // A branded build that ships no updater feed must not check updates.
        return Ok(None);
    }
    let target = configured_updater_target(&app);
    let endpoint_refs: Vec<&str> = endpoints.iter().map(String::as_str).collect();
    check_update_feeds(&endpoint_refs, |endpoint| {
        let app = app.clone();
        let endpoint = endpoint.to_string();
        let target = target.clone();
        async move {
            let endpoint = Url::parse(&endpoint)
                .map_err(|error| format!("Invalid updater endpoint {endpoint}: {error}"))?;
            let builder = app.updater_builder().timeout(UPDATE_CHECK_TIMEOUT);
            let builder = match target {
                Some(target) => builder.target(target),
                None => builder,
            };
            builder
                .endpoints(vec![endpoint])
                .map_err(|error| format!("Failed to configure updater: {error}"))?
                .build()
                .map_err(|error| format!("Failed to initialize updater: {error}"))?
                .check()
                .await
                .map_err(|error| error.to_string())
        }
    })
    .await
}

async fn check_update_feeds<T, F, Fut>(
    endpoints: &[&str],
    mut check: F,
) -> Result<Option<T>, String>
where
    F: FnMut(&str) -> Fut,
    Fut: Future<Output = Result<Option<T>, String>>,
{
    let mut successful_check = false;
    let mut errors = Vec::new();
    // Tauri stops at the first valid manifest, even when that feed has no
    // update. Check each feed independently: a feed reporting no update no
    // longer ends the search, and the first feed that offers an update wins.
    for endpoint in endpoints {
        match check(endpoint).await {
            Ok(Some(update)) => return Ok(Some(update)),
            Ok(None) => successful_check = true,
            Err(error) => errors.push(error),
        }
    }
    if successful_check {
        return Ok(None);
    }
    Err(format!(
        "Failed to check for updates: {}",
        errors.join("; ")
    ))
}

fn is_safe_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http" | "mailto")
}

#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
fn is_running_under_rosetta() -> bool {
    std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "sysctl.proc_translated"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .is_some_and(|output| is_rosetta_sysctl_output(&output.stdout))
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
fn is_running_under_rosetta() -> bool {
    false
}

#[cfg(any(test, all(target_os = "macos", target_arch = "x86_64")))]
fn is_rosetta_sysctl_output(stdout: &[u8]) -> bool {
    String::from_utf8_lossy(stdout).trim() == "1"
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        bootstrap_workspace, check_update_feeds, classify_failure,
        configured_updater_target_from_plugins, default_workspace_override_dir,
        default_workspace_path, ensure_workspace_dir, is_allowed_navigation, is_bootstrap_url,
        is_rosetta_sysctl_output, is_safe_external_url, is_same_origin, origin_of,
        preview_origin_of, resolve_update_endpoints, update_web_preview_origin,
        updates_disabled_value, BootstrapState, ErrorKind, RuntimeFailure, BOOTSTRAP_URL,
        DESKTOP_DOWNLOAD_URL, UPDATE_FEED_URLS,
    };
    #[cfg(target_os = "macos")]
    use super::{
        cancel_pending_fullscreen_hide, should_restore_main_window, take_pending_fullscreen_hide,
        FULLSCREEN_HIDE_GENERATION, FULLSCREEN_HIDE_PENDING,
    };
    use serde_json::json;
    use std::collections::HashMap;
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::path::PathBuf;
    #[cfg(target_os = "macos")]
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;
    use url::Url;

    #[test]
    fn updater_continues_after_a_stale_feed() {
        let mut checked = Vec::new();
        let result: Result<Option<&str>, String> =
            tauri::async_runtime::block_on(check_update_feeds(&["oss", "github"], |endpoint| {
                checked.push(endpoint.to_string());
                std::future::ready(match endpoint {
                    "oss" => Ok(None),
                    "github" => Ok(Some("0.29.5")),
                    _ => unreachable!(),
                })
            }));

        assert_eq!(result, Ok(Some("0.29.5")));
        assert_eq!(checked, ["oss", "github"]);
    }

    #[test]
    fn updater_returns_current_when_another_feed_answers() {
        let result: Result<Option<&str>, String> =
            tauri::async_runtime::block_on(check_update_feeds(&["oss", "github"], |endpoint| {
                std::future::ready(match endpoint {
                    "oss" => Err("OSS unavailable".to_string()),
                    "github" => Ok(None),
                    _ => unreachable!(),
                })
            }));

        assert_eq!(result, Ok(None));
    }

    #[test]
    fn updater_stops_at_the_first_feed_with_an_update() {
        let mut checked = Vec::new();
        let result =
            tauri::async_runtime::block_on(check_update_feeds(&["oss", "github"], |endpoint| {
                checked.push(endpoint.to_string());
                std::future::ready::<Result<Option<&str>, String>>(Ok(Some("0.29.5")))
            }));

        assert_eq!(result, Ok(Some("0.29.5")));
        assert_eq!(checked, ["oss"]);
    }

    #[test]
    fn updater_surfaces_errors_when_every_feed_fails() {
        let result = tauri::async_runtime::block_on(check_update_feeds::<(), _, _>(
            &["oss", "github"],
            |endpoint| std::future::ready(Err(format!("{endpoint} unavailable"))),
        ));

        assert_eq!(
            result,
            Err("Failed to check for updates: oss unavailable; github unavailable".to_string())
        );
    }

    #[test]
    fn updater_uses_configured_endpoints_over_the_default_feeds() {
        assert_eq!(
            resolve_update_endpoints(Some(vec!["https://brand.example/feed.json".to_string()])),
            vec!["https://brand.example/feed.json".to_string()]
        );
    }

    #[test]
    fn updater_disables_the_check_when_no_endpoints_are_configured() {
        assert!(resolve_update_endpoints(Some(Vec::new())).is_empty());
    }

    #[test]
    fn updater_falls_back_to_the_default_feeds_when_unconfigured() {
        assert_eq!(
            resolve_update_endpoints(None),
            UPDATE_FEED_URLS
                .iter()
                .map(|feed| (*feed).to_string())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn updater_reads_configured_target_from_plugin_config() {
        let mut plugins = HashMap::new();
        plugins.insert(
            "qwenDesktop".to_string(),
            json!({ "updaterTarget": " linux-x86_64-rpm-fedora44 " }),
        );
        assert_eq!(
            configured_updater_target_from_plugins(&plugins),
            Some("linux-x86_64-rpm-fedora44".to_string())
        );
    }

    #[test]
    fn updater_ignores_absent_or_blank_configured_target() {
        assert_eq!(
            configured_updater_target_from_plugins(&HashMap::new()),
            None
        );

        let mut blank = HashMap::new();
        blank.insert("qwenDesktop".to_string(), json!({ "updaterTarget": "   " }));
        assert_eq!(configured_updater_target_from_plugins(&blank), None);

        let mut non_string = HashMap::new();
        non_string.insert("qwenDesktop".to_string(), json!({ "updaterTarget": 42 }));
        assert_eq!(configured_updater_target_from_plugins(&non_string), None);
    }

    #[test]
    fn bootstrap_prefers_the_workspace_being_started() {
        let attempted = PathBuf::from("/tmp/attempted");
        let persisted = PathBuf::from("/tmp/persisted");
        assert_eq!(
            bootstrap_workspace(Some((attempted.clone(), false)), Some(persisted.clone())),
            Some(attempted),
        );
        assert_eq!(
            bootstrap_workspace(None, Some(persisted.clone())),
            Some(persisted)
        );
        assert_eq!(
            bootstrap_workspace(Some((PathBuf::from("/tmp/first-launch"), true)), None),
            Some(PathBuf::from("/tmp/first-launch")),
        );
        assert_eq!(bootstrap_workspace(None, None), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn fullscreen_hide_lifecycle_state() {
        // has_visible, main_needs_restore, FULLSCREEN_PENDING → expected
        let cases: &[(bool, bool, bool, bool)] = &[
            (true, false, false, false),
            (true, false, true, true),
            (true, true, false, true),
            (true, true, true, true),
            (false, false, false, true),
            (false, false, true, true),
            (false, true, false, true),
            (false, true, true, true),
        ];
        for (has_visible, needs_restore, pending, expected) in cases {
            FULLSCREEN_HIDE_PENDING.store(*pending, Ordering::Relaxed);
            assert_eq!(
                should_restore_main_window(*has_visible, *needs_restore),
                *expected,
                "has_visible={}, needs_restore={}, pending={}",
                has_visible,
                needs_restore,
                pending,
            );
        }
        FULLSCREEN_HIDE_PENDING.store(false, Ordering::Relaxed);

        FULLSCREEN_HIDE_GENERATION.store(0, Ordering::Relaxed);
        let first_hide = FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
        cancel_pending_fullscreen_hide();
        let second_hide = FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
        assert!(!take_pending_fullscreen_hide(first_hide));
        assert!(FULLSCREEN_HIDE_PENDING.load(Ordering::Relaxed));
        assert!(take_pending_fullscreen_hide(second_hide));
    }

    #[test]
    fn allows_only_the_daemon_origin_in_the_main_window() {
        let origin = Url::parse("http://127.0.0.1:49152/").expect("origin");
        assert!(is_same_origin(
            &Url::parse("http://127.0.0.1:49152/session/123").expect("same origin"),
            &origin,
        ));
        assert!(!is_same_origin(
            &Url::parse("http://127.0.0.1:49153/").expect("different port"),
            &origin,
        ));
        assert!(!is_same_origin(
            &Url::parse("https://example.com/").expect("external"),
            &origin,
        ));
    }

    #[test]
    fn creates_and_reuses_the_default_workspace() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);

        let workspace = default_workspace_path(&home, None);
        assert_eq!(workspace, home.join("Documents/Qwen"));
        ensure_workspace_dir(&workspace).expect("create workspace");
        ensure_workspace_dir(&workspace).expect("reuse workspace");

        assert!(workspace.is_dir());
        fs::remove_dir_all(home).expect("cleanup");
    }

    #[test]
    fn reports_an_uncreatable_default_workspace() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-error-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).expect("create home");
        fs::write(home.join("Documents"), b"not a directory").expect("block Documents");

        let workspace = default_workspace_path(&home, None);
        assert!(ensure_workspace_dir(&workspace).is_err());
        fs::remove_dir_all(home).expect("cleanup");
    }

    #[test]
    fn treats_an_unset_or_empty_workspace_override_as_absent() {
        assert_eq!(default_workspace_override_dir(None), None);
        assert_eq!(default_workspace_override_dir(Some(OsString::new())), None);
    }

    #[test]
    fn uses_a_non_empty_workspace_override_verbatim() {
        let custom = PathBuf::from("/tmp/qwen-custom-workspace");
        assert_eq!(
            default_workspace_override_dir(Some(OsString::from(custom.clone()))),
            Some(custom)
        );
    }

    #[test]
    fn honors_the_default_workspace_directory_override() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-override-home-{}",
            std::process::id()
        ));
        let custom = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-override-target-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&custom);
        fs::create_dir_all(&home).expect("create home");

        let workspace = default_workspace_path(&home, Some(&custom));
        assert_eq!(workspace, custom);
        ensure_workspace_dir(&workspace).expect("create override workspace");

        assert!(custom.is_dir());
        assert!(!home.join("Documents").exists());
        fs::remove_dir_all(home).expect("cleanup home");
        fs::remove_dir_all(custom).expect("cleanup override");
    }

    #[test]
    fn disables_updates_only_on_explicit_opt_out() {
        assert!(!updates_disabled_value(None));
        assert!(!updates_disabled_value(Some(OsStr::new(""))));
        assert!(!updates_disabled_value(Some(OsStr::new("0"))));
        assert!(updates_disabled_value(Some(OsStr::new("1"))));
    }

    #[test]
    fn allows_platform_bootstrap_origins() {
        assert!(is_bootstrap_url(
            &Url::parse("tauri://localhost/").expect("tauri bootstrap")
        ));
        if cfg!(target_os = "windows") {
            assert!(is_bootstrap_url(
                &Url::parse("http://tauri.localhost/").expect("windows bootstrap")
            ));
        } else {
            assert!(!is_bootstrap_url(
                &Url::parse("http://tauri.localhost/").expect("not a bootstrap origin")
            ));
        }
    }

    #[test]
    fn recovery_uses_the_platform_bootstrap_origin() {
        let expected = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        assert_eq!(BOOTSTRAP_URL, expected);
    }

    #[test]
    fn rejects_non_loopback_runtime_origins() {
        let error = origin_of(&Url::parse("http://0.0.0.0:4170/").expect("url"))
            .expect_err("non-loopback origin");
        assert!(error.contains("non-loopback"));
    }

    #[test]
    fn new_windows_allow_only_browser_safe_schemes() {
        assert!(is_safe_external_url(
            &Url::parse("https://qwen.ai/").expect("https")
        ));
        assert!(is_safe_external_url(
            &Url::parse("mailto:test@example.com").expect("mailto")
        ));
        assert!(!is_safe_external_url(
            &Url::parse("file:///etc/passwd").expect("file")
        ));
        assert!(!is_safe_external_url(
            &Url::parse("javascript:alert(1)").expect("javascript")
        ));
    }

    #[test]
    fn allows_bootstrap_but_not_a_runtime_url_before_origin_is_set() {
        let origin = Mutex::new(None);
        let preview_origins = Mutex::new(HashMap::new());
        assert!(is_allowed_navigation(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap"),
            &origin,
            &preview_origins,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49152/").expect("runtime"),
            &origin,
            &preview_origins,
        ));
    }

    #[test]
    fn allows_only_the_recorded_origin_once_it_is_set() {
        let origin = Mutex::new(Some(Url::parse("http://127.0.0.1:49152/").expect("origin")));
        let preview_origins = Mutex::new(HashMap::new());
        assert!(is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49152/session/123").expect("same origin"),
            &origin,
            &preview_origins,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49153/").expect("different port"),
            &origin,
            &preview_origins,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("https://example.com/").expect("external"),
            &origin,
            &preview_origins,
        ));
    }

    #[test]
    fn allows_bootstrap_even_after_origin_is_set() {
        let origin = Mutex::new(Some(Url::parse("http://127.0.0.1:49152/").expect("origin")));
        let preview_origins = Mutex::new(HashMap::new());
        assert!(is_allowed_navigation(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap"),
            &origin,
            &preview_origins,
        ));
    }

    #[test]
    fn allows_saved_preview_srcdoc_frames() {
        let preview_origins = Mutex::new(HashMap::new());
        for runtime_origin in [
            None,
            Some(Url::parse("http://127.0.0.1:49152/").expect("origin")),
        ] {
            assert!(is_allowed_navigation(
                &Url::parse("about:srcdoc").expect("srcdoc"),
                &Mutex::new(runtime_origin),
                &preview_origins,
            ));
        }
    }

    #[test]
    fn srcdoc_exception_does_not_allow_other_navigation() {
        let origin = Mutex::new(Some(Url::parse("http://127.0.0.1:49152/").expect("origin")));
        let preview_origins = Mutex::new(HashMap::new());
        for url in [
            "about:blank",
            "about:config",
            "about:srcdoc/other",
            "data:text/html,<p>preview</p>",
            "blob:http://127.0.0.1:49152/preview",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_allowed_navigation(&Url::parse(url).expect("url"), &origin, &preview_origins),
                "unexpectedly allowed {url}",
            );
        }
    }

    #[test]
    fn allows_registered_live_web_preview_origins_per_tab() {
        let runtime = Url::parse("http://127.0.0.1:49152/").expect("runtime");
        let origin = Mutex::new(Some(runtime.clone()));
        let preview_origins = Mutex::new(HashMap::new());

        update_web_preview_origin(
            &mut preview_origins.lock().expect("lock"),
            "tab-1",
            Some("http://localhost:3000/dashboard?q=1#top"),
            &runtime,
        )
        .expect("register tab-1");
        update_web_preview_origin(
            &mut preview_origins.lock().expect("lock"),
            "tab-2",
            Some("http://localhost:5173/"),
            &runtime,
        )
        .expect("register tab-2");

        assert!(is_allowed_navigation(
            &Url::parse("http://localhost:3000/login").expect("tab-1 route"),
            &origin,
            &preview_origins,
        ));
        assert!(is_allowed_navigation(
            &Url::parse("http://localhost:5173/app").expect("tab-2 route"),
            &origin,
            &preview_origins,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("http://localhost:3001/").expect("unregistered port"),
            &origin,
            &preview_origins,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("https://localhost:3000/").expect("different scheme"),
            &origin,
            &preview_origins,
        ));

        update_web_preview_origin(
            &mut preview_origins.lock().expect("lock"),
            "tab-1",
            None,
            &runtime,
        )
        .expect("clear tab-1");
        assert!(!is_allowed_navigation(
            &Url::parse("http://localhost:3000/").expect("cleared tab-1"),
            &origin,
            &preview_origins,
        ));
        assert!(is_allowed_navigation(
            &Url::parse("http://localhost:5173/").expect("tab-2 still allowed"),
            &origin,
            &preview_origins,
        ));
    }

    #[test]
    fn live_web_preview_origins_require_a_recorded_runtime_origin() {
        let runtime = Url::parse("http://127.0.0.1:49152/").expect("runtime");
        let origin = Mutex::new(None);
        let preview_origins = Mutex::new(HashMap::new());
        update_web_preview_origin(
            &mut preview_origins.lock().expect("lock"),
            "tab-1",
            Some("http://localhost:3000/"),
            &runtime,
        )
        .expect("register preview");

        assert!(!is_allowed_navigation(
            &Url::parse("http://localhost:3000/").expect("preview"),
            &origin,
            &preview_origins,
        ));
    }

    #[test]
    fn preview_origin_rejects_daemon_origin_and_unsafe_urls() {
        let runtime = Url::parse("http://127.0.0.1:49152/").expect("runtime");
        for rejected in [
            "http://127.0.0.1:49152/",
            "http://localhost:49152/",
            "https://localhost:49152/",
            "http://[::1]:49152/",
            "http://sub.localhost:49152/",
            "http://0.0.0.0:49152/",
            "http://host.docker.internal:49152/",
            "http://localhost.:3000/",
            "http://user:pass@localhost:3000/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "about:blank",
            "data:text/html,<p>hi</p>",
        ] {
            assert!(
                preview_origin_of(rejected, &runtime).is_err(),
                "unexpectedly accepted {rejected}",
            );
        }
        assert_eq!(
            preview_origin_of("http://localhost:3000/app?a=1#b", &runtime)
                .expect("valid preview")
                .as_str(),
            "http://localhost:3000/",
        );
    }

    #[test]
    fn command_origin_gate_accepts_only_bootstrap() {
        assert!(is_bootstrap_url(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap")
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("http://127.0.0.1:49152/").expect("runtime")
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("https://example.com/").expect("external")
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("about:srcdoc").expect("srcdoc")
        ));
    }

    #[test]
    fn recognizes_rosetta_sysctl_translation_flag() {
        assert!(is_rosetta_sysctl_output(b"1\n"));
        assert!(is_rosetta_sysctl_output(b" 1 \r\n"));
        assert!(!is_rosetta_sysctl_output(b"0\n"));
        assert!(!is_rosetta_sysctl_output(b""));
        assert!(!is_rosetta_sysctl_output(
            b"sysctl: unknown oid 'sysctl.proc_translated'\n"
        ));
    }

    #[test]
    fn desktop_download_url_uses_https_release_page() {
        let url = Url::parse(DESKTOP_DOWNLOAD_URL).expect("download URL");
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("github.com"));
        assert_eq!(url.path(), "/QwenLM/qwen-code/releases/tag/desktop-latest");
        assert!(is_safe_external_url(&url));
    }

    #[test]
    fn classify_failure_requires_both_rosetta_and_runtime_failure() {
        assert_eq!(classify_failure(true, true), ErrorKind::RosettaMismatch);
        assert_eq!(classify_failure(true, false), ErrorKind::Generic);
        assert_eq!(classify_failure(false, true), ErrorKind::Generic);
        assert_eq!(classify_failure(false, false), ErrorKind::Generic);
    }

    #[test]
    fn bootstrap_state_and_failure_serialize_error_kind_kebab_case() {
        let state = BootstrapState {
            desktop_version: "0.0.0".to_string(),
            status: "idle",
            workspace: None,
            error: Some("boom".to_string()),
            error_kind: Some(ErrorKind::RosettaMismatch),
        };
        let state_json = serde_json::to_value(&state).expect("serialize bootstrap state");
        assert_eq!(state_json["errorKind"], "rosetta-mismatch");

        let failure = RuntimeFailure {
            message: "boom".to_string(),
            kind: ErrorKind::Generic,
        };
        let failure_json = serde_json::to_value(&failure).expect("serialize runtime failure");
        assert_eq!(failure_json["message"], "boom");
        assert_eq!(failure_json["kind"], "generic");
    }
}
