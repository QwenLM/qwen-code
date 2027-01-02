use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

const DEFAULT_WIDTH: u32 = 1280;
const DEFAULT_HEIGHT: u32 = 820;
const MIN_WIDTH: u32 = 900;
const MIN_HEIGHT: u32 = 600;
// Same step and bounds as the Electron shell this one replaced, whose zoom
// handlers moved the webContents zoom factor by 0.1 within [0.5, 3.0].
pub const DEFAULT_ZOOM: f64 = 1.0;
const MIN_ZOOM: f64 = 0.5;
const MAX_ZOOM: f64 = 3.0;
const ZOOM_STEP: f64 = 0.1;
const ZOOM_GRID: f64 = 10.0;
const DISABLE_SETTINGS_PERSISTENCE_ENV: &str = "QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE";
/// The only keys the daemon-served Web Shell may persist through
/// `shell_state_*`. Everything else is rejected so this surface cannot become a
/// general-purpose file store.
pub const REMOTE_CONNECTIONS_KEY: &str = "qwen-remote-connections";
pub const WORKSPACE_HOSTS_KEY: &str = "qwen-workspace-hosts";
const SHELL_STATE_KEYS: &[&str] = &[REMOTE_CONNECTIONS_KEY, WORKSPACE_HOSTS_KEY];
/// Caps one catalog's value so a runaway page cannot grow it without bound. This
/// measures the string; `desktop-state.json` holds its JSON-escaped form, which
/// can be larger.
pub const SHELL_STATE_MAX_VALUE_BYTES: usize = 256 * 1024;
static NEXT_WRITE_ID: AtomicU64 = AtomicU64::new(1);

// A stored null carries an explicit reset to a port with stale localStorage.
pub type UiPreferences = BTreeMap<String, Option<String>>;

fn allowed_preference(key: &str, value: Option<&str>) -> bool {
    let limit = match key {
        "qwen-code-web-shell-font-scale"
        | "qwen-code-web-shell-chat-width"
        | "qwen-code-web-shell-chat-noise-mode"
        | "qwen-code-web-shell-care-mode"
        | "qwen-code-web-shell-theme"
        | "qwen-code-web-shell-theme-migrated"
        | "qwen-code-web-shell-sidebar-collapsed"
        | "qwen-code-web-shell-sidebar-width"
        | "qwen-code-web-shell-arrow-key-history"
        | "qwen-code-web-shell-browser-notifications" => 64,
        "qwen-code-web-shell-presets"
        | "qwen-code-web-shell-read-aloud"
        | "qwen-code-web-shell-markdown-selection-actions"
        | "qwen-code-web-shell-collapsed-session-groups"
        | "qwen.web-shell.sidebar.expanded-working-sections"
        | "qwen-code-web-shell-environment-panel-open" => 64 * 1024,
        "qwen-code-web-shell-right-panel-state" => 256 * 1024,
        _ => return false,
    };
    value.map_or(true, |value| value.len() <= limit)
}

// A bad preference must not invalidate the saved workspace or window.
fn read_preferences<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<UiPreferences, D::Error> {
    let mut preferences = UiPreferences::new();
    if let serde_json::Value::Object(entries) = serde_json::Value::deserialize(deserializer)? {
        for (key, entry) in entries {
            let value = match entry {
                serde_json::Value::String(value) => Some(value),
                serde_json::Value::Null => None,
                _ => continue,
            };
            if allowed_preference(&key, value.as_deref()) {
                preferences.insert(key, value);
            }
        }
    }
    Ok(preferences)
}

fn read_shell_state<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    let mut catalogs = BTreeMap::new();
    if let serde_json::Value::Object(entries) = serde_json::Value::deserialize(deserializer)? {
        for (key, entry) in entries {
            if let serde_json::Value::String(value) = entry {
                if validate_shell_state(&key, &value).is_ok() {
                    catalogs.insert(key, value);
                }
            }
        }
    }
    Ok(catalogs)
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct DesktopSettings {
    pub workspace: Option<PathBuf>,
    pub conversations_dir: Option<PathBuf>,
    pub window: Option<WindowState>,
    pub zoom: Option<f64>,
    #[serde(
        default,
        deserialize_with = "read_preferences",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    ui_preferences: UiPreferences,
    #[serde(
        default,
        rename = "shellState",
        deserialize_with = "read_shell_state",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    shell_state: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

pub struct SettingsStore {
    path: PathBuf,
    settings: Mutex<DesktopSettings>,
}

#[cfg(test)]
impl SettingsStore {
    pub(crate) fn for_test() -> Self {
        Self {
            path: PathBuf::from("/tmp/qwen-desktop-test-settings.json"),
            settings: Mutex::new(DesktopSettings::default()),
        }
    }
}

impl SettingsStore {
    pub fn load(app: &AppHandle) -> Result<Self, String> {
        Self::load_from_path(settings_path(app)?)
    }

    pub(crate) fn load_from_path(path: PathBuf) -> Result<Self, String> {
        let settings = match fs::read_to_string(&path) {
            Ok(contents) => parse_settings(&contents),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                DesktopSettings::default()
            }
            Err(error) => return Err(format!("Failed to read desktop settings: {error}")),
        };
        Ok(Self {
            path,
            settings: Mutex::new(settings),
        })
    }

    pub fn workspace(&self) -> Option<PathBuf> {
        self.with_settings(|settings| settings.workspace.clone())
    }

    pub fn set_workspace(&self, workspace: PathBuf) -> Result<(), String> {
        self.update(|settings| settings.workspace = Some(workspace))
    }

    pub fn conversations_dir(&self) -> Option<PathBuf> {
        self.with_settings(|settings| settings.conversations_dir.clone())
    }

    pub fn set_conversations_dir(&self, dir: PathBuf) -> Result<(), String> {
        self.update(|settings| settings.conversations_dir = Some(dir))
    }

    pub fn clear_conversations_dir(&self) -> Result<(), String> {
        self.update(|settings| settings.conversations_dir = None)
    }

    pub fn window(&self) -> Option<WindowState> {
        self.with_settings(|settings| settings.window.clone())
    }

    pub fn zoom(&self) -> Option<f64> {
        self.with_settings(|settings| settings.zoom.map(|zoom| zoom.clamp(MIN_ZOOM, MAX_ZOOM)))
    }

    /// A catalog the daemon-served Web Shell persisted. Its page origin changes
    /// every launch (the runtime binds an ephemeral loopback port), so browser
    /// storage cannot carry these catalogs across restarts.
    pub fn shell_state(&self, key: &str) -> Option<String> {
        self.with_settings(|settings| settings.shell_state.get(key).cloned())
    }

    pub fn set_shell_state(&self, key: &str, value: &str) -> Result<(), String> {
        validate_shell_state(key, value)?;
        let key = key.to_string();
        let value = value.to_string();
        self.update(move |settings| {
            settings.shell_state.insert(key, value);
        })
    }

    /// Records a new zoom factor without writing it. Holding a zoom shortcut
    /// repeats far faster than the settings file should be rewritten, so the
    /// caller marks the window dirty and the existing flusher persists it
    /// together with the window geometry.
    pub fn stage_zoom(&self, zoom: f64) {
        self.with_settings_mut(|settings| settings.zoom = Some(zoom));
    }

    pub fn ui_preferences(&self) -> UiPreferences {
        self.with_settings(|settings| settings.ui_preferences.clone())
    }

    pub fn stage_ui_preference(&self, key: String, value: Option<String>) -> Result<bool, String> {
        if !allowed_preference(&key, value.as_deref()) {
            return Err("Unsupported desktop UI preference or value size.".to_string());
        }
        Ok(self.with_settings_mut(|settings| {
            if settings.ui_preferences.get(&key) == Some(&value) {
                return false;
            }
            settings.ui_preferences.insert(key, value);
            true
        }))
    }

    pub fn save_window(&self, window: &WebviewWindow) -> Result<(), String> {
        let position = window
            .outer_position()
            .map_err(|error| format!("Failed to read window position: {error}"))?;
        let size = window
            .inner_size()
            .map_err(|error| format!("Failed to read window size: {error}"))?;
        let maximized = window
            .is_maximized()
            .map_err(|error| format!("Failed to read window maximized state: {error}"))?;
        self.update(|settings| {
            settings.window = Some(saved_window_state(
                settings.window.as_ref(),
                position,
                size,
                maximized,
            ));
        })
    }

    fn update(&self, update: impl FnOnce(&mut DesktopSettings)) -> Result<(), String> {
        if settings_persistence_disabled() {
            return Ok(());
        }
        // Serialize *and* replace the file while holding the lock: the flusher
        // thread, the exit-path save and `set_workspace` all reach `update`, so
        // releasing the guard before the rename lets two writers land their
        // snapshots in the opposite order and persist the older settings over
        // the newer one.
        self.with_settings_mut(|settings| {
            let mut next = settings.clone();
            update(&mut next);
            let serialized = serde_json::to_string_pretty(&next)
                .map_err(|error| format!("Failed to serialize desktop settings: {error}"))?;
            write_atomic(&self.path, format!("{serialized}\n").as_bytes())?;
            // Catalog reads must only confirm settings that reached disk.
            *settings = next;
            Ok(())
        })
    }

    fn with_settings<T>(&self, read: impl FnOnce(&DesktopSettings) -> T) -> T {
        self.with_settings_mut(|settings| read(&*settings))
    }

    fn with_settings_mut<T>(&self, update: impl FnOnce(&mut DesktopSettings) -> T) -> T {
        let mut settings = match self.settings.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        update(&mut settings)
    }
}

fn settings_persistence_disabled() -> bool {
    settings_persistence_disabled_value(
        std::env::var_os(DISABLE_SETTINGS_PERSISTENCE_ENV).as_deref(),
    )
}

fn settings_persistence_disabled_value(value: Option<&OsStr>) -> bool {
    value == Some(OsStr::new("1"))
}

pub fn restore_window(window: &WebviewWindow, state: Option<&WindowState>) {
    let Some(state) = state else {
        let _ = window.center();
        return;
    };
    let size = PhysicalSize::new(state.width.max(MIN_WIDTH), state.height.max(MIN_HEIGHT));
    let _ = window.set_size(size);
    if window
        .monitor_from_point(f64::from(state.x), f64::from(state.y))
        .ok()
        .flatten()
        .is_some()
    {
        let _ = window.set_position(PhysicalPosition::new(state.x, state.y));
    } else {
        let _ = window.center();
    }
    if state.maximized {
        let _ = window.maximize();
    }
}

pub fn default_window_size() -> (f64, f64) {
    (f64::from(DEFAULT_WIDTH), f64::from(DEFAULT_HEIGHT))
}

/// Applies `steps` zoom steps to `current`, snapping the result back onto the
/// 0.1 grid so repeated steps do not accumulate binary float drift.
pub fn zoom_after(current: f64, steps: i32) -> f64 {
    let next = current + f64::from(steps) * ZOOM_STEP;
    ((next * ZOOM_GRID).round() / ZOOM_GRID).clamp(MIN_ZOOM, MAX_ZOOM)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join("desktop-state.json"))
        .map_err(|error| format!("Failed to resolve desktop settings directory: {error}"))
}

fn parse_settings(contents: &str) -> DesktopSettings {
    serde_json::from_str(contents).unwrap_or_default()
}

pub fn is_shell_state_key_allowed(key: &str) -> bool {
    SHELL_STATE_KEYS.contains(&key)
}

/// Shape checks shared by the command and the store, so a caller cannot bypass
/// the allowlist by reaching `SettingsStore` directly.
pub fn validate_shell_state(key: &str, value: &str) -> Result<(), String> {
    if !is_shell_state_key_allowed(key) {
        return Err(format!("Unsupported desktop shell state key: {key}"));
    }
    if value.len() > SHELL_STATE_MAX_VALUE_BYTES {
        return Err(format!(
            "Desktop shell state value for {key} exceeds {SHELL_STATE_MAX_VALUE_BYTES} bytes"
        ));
    }
    Ok(())
}

fn saved_window_state(
    previous: Option<&WindowState>,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
) -> WindowState {
    if maximized {
        if let Some(previous) = previous {
            return WindowState {
                maximized: true,
                ..previous.clone()
            };
        }
        return WindowState {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: position.x,
            y: position.y,
            maximized: true,
        };
    }
    WindowState {
        width: size.width.max(MIN_WIDTH),
        height: size.height.max(MIN_HEIGHT),
        x: position.x,
        y: position.y,
        maximized,
    }
}

fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Desktop settings path has no parent directory.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Failed to create desktop settings directory: {error}"))?;
    let temporary = path.with_extension(format!(
        "json.{}.tmp",
        NEXT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&temporary, contents)
        .map_err(|error| format!("Failed to write desktop settings: {error}"))?;
    if let Err(error) = fs::rename(&temporary, path) {
        if cfg!(windows) && path.exists() {
            let backup = path.with_extension(format!(
                "json.{}.bak",
                NEXT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::rename(path, &backup).map_err(|backup_error| {
                format!("Failed to prepare desktop settings replacement: {backup_error}")
            })?;
            if let Err(rename_error) = fs::rename(&temporary, path) {
                let _ = fs::rename(&backup, path);
                return Err(format!(
                    "Failed to replace desktop settings: {rename_error}"
                ));
            }
            let _ = fs::remove_file(backup);
        } else {
            return Err(format!("Failed to replace desktop settings: {error}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        is_shell_state_key_allowed, parse_settings, saved_window_state,
        settings_persistence_disabled, settings_persistence_disabled_value, validate_shell_state,
        write_atomic, zoom_after, DesktopSettings, SettingsStore, WindowState, DEFAULT_ZOOM,
        DISABLE_SETTINGS_PERSISTENCE_ENV, MAX_ZOOM, MIN_ZOOM, SHELL_STATE_MAX_VALUE_BYTES,
    };
    use std::ffi::OsStr;
    use std::fs;
    use tauri::{PhysicalPosition, PhysicalSize};

    #[test]
    fn settings_remain_backward_compatible_when_fields_are_missing() {
        let settings: DesktopSettings = serde_json::from_str("{}").expect("settings");
        assert!(settings.ui_preferences.is_empty());
        assert!(settings.workspace.is_none());
        assert!(settings.conversations_dir.is_none());
        assert!(settings.window.is_none());
        assert!(settings.zoom.is_none());
        assert!(settings.shell_state.is_empty());
    }

    #[test]
    fn ui_preferences_survive_the_window_flush_and_explicit_reset() {
        let root = std::env::temp_dir().join(format!("qwen-ui-prefs-{}", std::process::id()));
        let store = super::SettingsStore {
            path: root.join("desktop-state.json"),
            ..super::SettingsStore::for_test()
        };
        let font = "qwen-code-web-shell-font-scale";
        let width = "qwen-code-web-shell-chat-width";
        for (key, value) in [(font, "large"), (width, "wide")] {
            assert!(store
                .stage_ui_preference(key.into(), Some(value.into()))
                .unwrap());
        }
        store.stage_zoom(1.2);
        store.update(|_| {}).unwrap();
        let saved = parse_settings(&fs::read_to_string(&store.path).unwrap());
        assert_eq!(saved.zoom, Some(1.2));
        assert_eq!(saved.ui_preferences[font].as_deref(), Some("large"));
        assert_eq!(saved.ui_preferences[width].as_deref(), Some("wide"));
        assert!(store.stage_ui_preference(font.into(), None).unwrap());
        store.update(|_| {}).unwrap();
        let reset = parse_settings(&fs::read_to_string(&store.path).unwrap());
        assert_eq!(reset.ui_preferences[font], None);
        assert_eq!(reset.ui_preferences[width].as_deref(), Some("wide"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ui_preferences_reject_unrelated_or_oversized_entries_in_both_directions() {
        let store = super::SettingsStore::for_test();
        let untrusted = serde_json::json!({
            "qwen-remote-connections": "[]",
            "qwen-code-web-shell-font-scale": "x".repeat(65),
            "qwen-code-web-shell-draft": "content",
        });
        for (key, value) in untrusted.as_object().unwrap() {
            assert!(store
                .stage_ui_preference(key.clone(), Some(value.as_str().unwrap().into()))
                .is_err());
        }
        assert!(store.ui_preferences().is_empty());
        let saved = parse_settings(
            &serde_json::json!({ "ui_preferences": untrusted, "zoom": 1.1 }).to_string(),
        );
        assert_eq!(saved.zoom, Some(1.1));
        assert!(saved.ui_preferences.is_empty());
    }

    #[test]
    fn corrupt_settings_fall_back_to_defaults() {
        let settings = parse_settings("{");
        assert!(settings.workspace.is_none());
        assert!(settings.conversations_dir.is_none());
        assert!(settings.window.is_none());
        assert!(settings.zoom.is_none());
        assert!(settings.shell_state.is_empty());
    }

    #[test]
    fn invalid_catalogs_do_not_discard_preferences_or_valid_catalogs() {
        let saved = serde_json::json!({
            "ui_preferences": {"qwen-code-web-shell-font-scale": "large"},
            "shellState": {
                "qwen-remote-connections": "[]",
                "qwen-workspace-hosts": "x".repeat(SHELL_STATE_MAX_VALUE_BYTES + 1),
                "unrelated": "[]",
                "invalid": 42,
            }
        });
        let settings = parse_settings(&saved.to_string());
        assert_eq!(settings.shell_state.len(), 1);
        assert_eq!(settings.shell_state["qwen-remote-connections"], "[]");
        assert_eq!(
            settings.ui_preferences["qwen-code-web-shell-font-scale"].as_deref(),
            Some("large")
        );
    }

    #[test]
    fn shell_state_round_trips_through_settings_json() {
        let settings: DesktopSettings = serde_json::from_str(
            r#"{"shellState":{"qwen-remote-connections":"[\"https://remote.example\"]"}}"#,
        )
        .expect("settings with shell state");

        assert_eq!(
            settings
                .shell_state
                .get("qwen-remote-connections")
                .map(String::as_str),
            Some("[\"https://remote.example\"]"),
        );
        let serialized = serde_json::to_string(&settings).expect("serialize");
        assert!(serialized.contains("\"shellState\""));
        assert!(serialized.contains("\"conversations_dir\""));
    }

    #[test]
    fn shell_state_rejects_unknown_keys_and_oversized_values() {
        assert!(is_shell_state_key_allowed("qwen-remote-connections"));
        assert!(is_shell_state_key_allowed("qwen-workspace-hosts"));
        assert!(!is_shell_state_key_allowed("unrelated"));
        assert!(validate_shell_state("unrelated", "[]").is_err());
        assert!(validate_shell_state("qwen-remote-connections", "[]").is_ok());
        assert!(validate_shell_state(
            "qwen-remote-connections",
            &"x".repeat(SHELL_STATE_MAX_VALUE_BYTES),
        )
        .is_ok());
        assert!(validate_shell_state(
            "qwen-remote-connections",
            &"x".repeat(SHELL_STATE_MAX_VALUE_BYTES + 1),
        )
        .is_err());
    }

    #[test]
    fn shell_state_survives_a_settings_reload() {
        // This test needs a write that lands; the debug switch makes `update`
        // return Ok without writing, which would fail the reload below for a
        // reason the assertion does not name.
        assert!(
            !settings_persistence_disabled(),
            "{DISABLE_SETTINGS_PERSISTENCE_ENV} must be unset for this test"
        );
        let root =
            std::env::temp_dir().join(format!("qwen-desktop-shell-state-{}", std::process::id()));
        let path = root.join("desktop-state.json");
        {
            let store = SettingsStore::load_from_path(path.clone()).expect("store");
            store
                .set_shell_state("qwen-remote-connections", "[\"https://remote.example\"]")
                .expect("persist catalog");
            assert!(store.set_shell_state("unrelated", "[]").is_err());
        }

        let reloaded = SettingsStore::load_from_path(path).expect("reload");
        assert_eq!(
            reloaded.shell_state("qwen-remote-connections").as_deref(),
            Some("[\"https://remote.example\"]"),
        );
        assert_eq!(reloaded.shell_state("unrelated"), None);
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn failed_shell_state_write_keeps_the_saved_catalog() {
        assert!(
            !settings_persistence_disabled(),
            "{DISABLE_SETTINGS_PERSISTENCE_ENV} must be unset for this test"
        );
        let root = std::env::temp_dir().join(format!(
            "qwen-desktop-shell-state-write-failure-{}",
            std::process::id()
        ));
        let path = root.join("desktop-state.json");
        let key = "qwen-remote-connections";
        let saved = r#"["https://old.example"]"#;
        let pending = r#"["https://old.example","https://new.example"]"#;
        let mut store = SettingsStore::load_from_path(path.clone()).expect("store");
        store.set_shell_state(key, saved).expect("persist catalog");

        // A regular file cannot be the parent of the destination settings file.
        store.path = path.join("unwritable.json");
        assert!(store.set_shell_state(key, pending).is_err());
        assert_eq!(store.shell_state(key).as_deref(), Some(saved));

        store.path = path.clone();
        store
            .set_shell_state(key, pending)
            .expect("retry catalog write");
        let reloaded = SettingsStore::load_from_path(path.clone()).expect("reload");
        assert_eq!(reloaded.shell_state(key).as_deref(), Some(pending));
        fs::remove_file(path).expect("remove settings file");
        fs::remove_dir(root).expect("remove settings directory");
    }

    #[test]
    fn conversations_dir_round_trips_and_clears() {
        let settings: DesktopSettings =
            serde_json::from_str(r#"{"conversations_dir":"/Users/dev/QwenConversations"}"#)
                .expect("settings");
        assert_eq!(
            settings.conversations_dir,
            Some(std::path::PathBuf::from("/Users/dev/QwenConversations"))
        );
        let mut cleared = settings;
        cleared.conversations_dir = None;
        let restored: DesktopSettings =
            serde_json::from_str(&serde_json::to_string(&cleared).expect("serialize"))
                .expect("deserialize");
        assert!(restored.conversations_dir.is_none());
    }

    #[test]
    fn zoom_steps_snap_to_the_grid_and_stay_in_bounds() {
        assert_eq!(zoom_after(DEFAULT_ZOOM, 1), 1.1);
        assert_eq!(zoom_after(1.1, -1), DEFAULT_ZOOM);
        assert_eq!(zoom_after(MAX_ZOOM, 1), MAX_ZOOM);
        assert_eq!(zoom_after(MIN_ZOOM, -1), MIN_ZOOM);
        assert_eq!(zoom_after(2.95, 1), MAX_ZOOM);

        let mut zoom = DEFAULT_ZOOM;
        for _ in 0..3 {
            zoom = zoom_after(zoom, 1);
        }
        assert_eq!(zoom, 1.3);
    }

    #[test]
    fn window_state_round_trips() {
        let state = WindowState {
            width: 1200,
            height: 800,
            x: 20,
            y: 40,
            maximized: true,
        };
        let json = serde_json::to_string(&state).expect("serialize");
        let restored: WindowState = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(restored.width, 1200);
        assert!(restored.maximized);
    }

    #[test]
    fn maximized_save_preserves_previous_normal_bounds() {
        let previous = WindowState {
            width: 1000,
            height: 700,
            x: 10,
            y: 20,
            maximized: false,
        };
        let state = saved_window_state(
            Some(&previous),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            true,
        );
        assert_eq!(state.width, 1000);
        assert_eq!(state.height, 700);
        assert_eq!(state.x, 10);
        assert_eq!(state.y, 20);
        assert!(state.maximized);
    }

    #[test]
    fn maximized_first_save_uses_default_normal_size() {
        let state = saved_window_state(
            None,
            PhysicalPosition::new(40, 50),
            PhysicalSize::new(2560, 1440),
            true,
        );
        assert_eq!(state.width, 1280);
        assert_eq!(state.height, 820);
        assert_eq!(state.x, 40);
        assert_eq!(state.y, 50);
        assert!(state.maximized);
    }

    #[test]
    fn atomic_write_replaces_existing_contents() {
        let root = std::env::temp_dir().join(format!("qwen-desktop-state-{}", std::process::id()));
        let path = root.join("desktop-state.json");
        write_atomic(&path, b"first").expect("first write");
        write_atomic(&path, b"second").expect("second write");
        assert_eq!(fs::read_to_string(&path).expect("read"), "second");
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn smoke_can_disable_settings_persistence() {
        assert!(settings_persistence_disabled_value(Some(OsStr::new("1"))));
        assert!(!settings_persistence_disabled_value(Some(OsStr::new("0"))));
        assert!(!settings_persistence_disabled_value(None));
    }
}
