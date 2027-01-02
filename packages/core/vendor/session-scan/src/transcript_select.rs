// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Native transcript selection for cold `readRestoreProjection` (`select-restore`)
// and cold `readPage` (`select-transcript-page`).
//
// Scans `[0, snapshot_size)` in parallel across threads, builds a compact
// index strictly in Rust memory, executes the exact active-chain walk,
// API-history selection, backward/anchored/forward page selection, side-artifact
// selection, and sparse branch-point resolution, and emits a tiny JSON
// manifest of selected `(offset, length)` segments for Node to `pread`.
//
// Any unreadable, symlink/non-regular, managed-header, malformed, spliced,
// unknown-subtype, or race-mutated transcript returns `status: "fallback"`
// (fail-closed) so TypeScript executes the authoritative legacy `buildIndex`
// path with zero semantic drift.

use std::collections::{HashMap, HashSet};
use std::fs::File;
#[cfg(not(unix))]
use std::io::Read;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::atomic::AtomicUsize;
#[cfg(unix)]
use std::sync::Mutex;

use crate::json::{
    a_decode_json_str, is_js_whitespace, p_parse_object_members_with_stack, p_skip_val_strict,
    p_skip_ws, parse_strict_iso8601_ms, trim_js_line_bytes, write_json_str, write_opt_json_str,
};
use crate::platform::{default_threads, file_dev_ino, find_lf_fast, open_regular_nofollow, SafeOpen};
#[cfg(unix)]
use crate::platform::{find_next_newline_at, pread_at_unix};
#[cfg(unix)]
use crate::thread_pool::parallel_workers;

const DEFAULT_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MAX_ALL_REPLAY_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_EXPANDED_PAGE_BYTES: usize = 16 * 1024 * 1024;
#[cfg(any(unix, test))]
const PARALLEL_THRESHOLD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;
const READ_BUF_BYTES: usize = 64 * 1024;
const LEGACY_RECORD_REWIND_PREFIX: &str = "legacy-record:";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
enum RecordType {
    User = 0,
    Assistant = 1,
    ToolResult = 2,
    System = 3,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
enum Subtype {
    None = 0,
    ChatCompression,
    Microcompaction,
    MemoryCatalogSnapshot,
    PermissionContextSnapshot,
    SlashCommand,
    SessionClear,
    UiTelemetry,
    AtCommand,
    AttributionSnapshot,
    Notification,
    BackgroundTaskCompleted,
    BackgroundNotificationDelivery,
    Cron,
    MidTurnUserMessage,
    RealtimeMessage,
    CustomTitle,
    ParentSession,
    Rewind,
    AgentBootstrap,
    AgentLaunchPrompt,
    AgentRetry,
    AgentSessionReady,
    FileHistorySnapshot,
    SessionSource,
    SessionModel,
    OmniRecall,
    SessionExecutionEngine,
    SessionSourcesSnapshot,
    GeneratedUiState,
    SessionApprovalMode,
    SessionWorkflowMode,
    BranchCheckpoint,
    GoalState,
    GoalRuntime,
    GoalTurnEnd,
    CodeModeToolResult,
    ToolLoopEnd,
    TurnResult,
    TurnAttempt,
    UserTextElements,
    AgentMention,
    AgentMessage,
    SessionArtifactEvent,
    SessionArtifactSnapshot,
}

impl Subtype {
    fn from_str(s: &str) -> Option<Self> {
        match s {
            "chat_compression" => Some(Self::ChatCompression),
            "microcompaction" => Some(Self::Microcompaction),
            "memory_catalog_snapshot" => Some(Self::MemoryCatalogSnapshot),
            "permission_context_snapshot" => Some(Self::PermissionContextSnapshot),
            "slash_command" => Some(Self::SlashCommand),
            "session_clear" => Some(Self::SessionClear),
            "ui_telemetry" => Some(Self::UiTelemetry),
            "at_command" => Some(Self::AtCommand),
            "attribution_snapshot" => Some(Self::AttributionSnapshot),
            "notification" => Some(Self::Notification),
            "background_task_completed" => Some(Self::BackgroundTaskCompleted),
            "background_notification_delivery" => Some(Self::BackgroundNotificationDelivery),
            "cron" => Some(Self::Cron),
            "mid_turn_user_message" => Some(Self::MidTurnUserMessage),
            "realtime_message" => Some(Self::RealtimeMessage),
            "custom_title" => Some(Self::CustomTitle),
            "parent_session" => Some(Self::ParentSession),
            "rewind" => Some(Self::Rewind),
            "agent_bootstrap" => Some(Self::AgentBootstrap),
            "agent_launch_prompt" => Some(Self::AgentLaunchPrompt),
            "agent_retry" => Some(Self::AgentRetry),
            "agent_session_ready" => Some(Self::AgentSessionReady),
            "file_history_snapshot" => Some(Self::FileHistorySnapshot),
            "session_source" => Some(Self::SessionSource),
            "session_model" => Some(Self::SessionModel),
            "omni_recall" => Some(Self::OmniRecall),
            "session_execution_engine" => Some(Self::SessionExecutionEngine),
            "session_sources_snapshot" => Some(Self::SessionSourcesSnapshot),
            "generated_ui_state" => Some(Self::GeneratedUiState),
            "session_approval_mode" => Some(Self::SessionApprovalMode),
            "session_workflow_mode" => Some(Self::SessionWorkflowMode),
            "branch_checkpoint" => Some(Self::BranchCheckpoint),
            "goal_state" => Some(Self::GoalState),
            "goal_runtime" => Some(Self::GoalRuntime),
            "goal_turn_end" => Some(Self::GoalTurnEnd),
            "code_mode_tool_result" => Some(Self::CodeModeToolResult),
            "tool_loop_end" => Some(Self::ToolLoopEnd),
            "turn_result" => Some(Self::TurnResult),
            "turn_attempt" => Some(Self::TurnAttempt),
            "user_text_elements" => Some(Self::UserTextElements),
            "agent_mention" => Some(Self::AgentMention),
            "agent_message" => Some(Self::AgentMessage),
            "session_artifact_event" => Some(Self::SessionArtifactEvent),
            "session_artifact_snapshot" => Some(Self::SessionArtifactSnapshot),
            // Managed session subtypes and any unknown subtype intentionally
            // return None so the caller falls back to the authoritative TS path.
            _ => None,
        }
    }

    #[inline]
    fn is_artifact(self, record_type: RecordType) -> bool {
        record_type == RecordType::System
            && matches!(
                self,
                Self::SessionArtifactEvent | Self::SessionArtifactSnapshot
            )
    }

    #[inline]
    fn is_conversation(self, record_type: RecordType) -> bool {
        !self.is_artifact(record_type)
            && !(record_type == RecordType::System
                && matches!(self, Self::SessionSourcesSnapshot | Self::GeneratedUiState))
    }

    #[inline]
    fn is_replay_mid_turn_user(self) -> bool {
        matches!(
            self,
            Self::GoalRuntime
                | Self::Notification
                | Self::Cron
                | Self::MidTurnUserMessage
                | Self::AgentMention
                | Self::AgentMessage
        )
    }

    #[inline]
    fn is_replay_turn_start(self, record_type: RecordType) -> bool {
        record_type == RecordType::User && !self.is_replay_mid_turn_user()
    }

    #[inline]
    fn is_replay_page_start(self, record_type: RecordType) -> bool {
        self != Self::RealtimeMessage
            && (record_type == RecordType::Assistant || self.is_replay_turn_start(record_type))
    }

    #[inline]
    fn is_internal_code_mode_tool_result(self, record_type: RecordType) -> bool {
        record_type == RecordType::ToolResult && self == Self::CodeModeToolResult
    }
}

const FLAG_IS_CONVERSATION: u16 = 1 << 0;
const FLAG_INHERITED: u16 = 1 << 1;
const FLAG_SIDE_TASK_SOURCE: u16 = 1 << 2;
const FLAG_COMPRESSION_CANDIDATE: u16 = 1 << 3;
const FLAG_RESUME_TOKEN_CANDIDATE: u16 = 1 << 4;
const FLAG_ATTRIBUTION_CANDIDATE: u16 = 1 << 5;
const FLAG_UI_TELEMETRY_CANDIDATE: u16 = 1 << 6;
const FLAG_GOAL_RECOVERY_CANDIDATE: u16 = 1 << 7;
const FLAG_HAS_USAGE_METADATA: u16 = 1 << 8;
const FLAG_USAGE_HAS_TOKEN_COUNT: u16 = 1 << 9;
const FLAG_COUNTS_AS_USER_PROMPT: u16 = 1 << 10;

#[derive(Clone, Debug)]
struct BranchToolCallId {
    id: Option<Box<str>>,
    name: Option<Box<str>>,
}

#[derive(Clone, Debug)]
enum BranchPart {
    Call(BranchToolCallId),
    Response(BranchToolCallId),
    VisibleText,
}

#[derive(Clone, Debug)]
struct BranchCheckpointPayload {
    start_exclusive_record_uuid: Option<Box<str>>,
    assistant_record_uuid: Box<str>,
}

#[derive(Clone, Debug, Default)]
struct TurnHint {
    prompt_turn: Option<u64>,
    counts_as_user_prompt: bool,
    has_turn_parent: bool,
    turn_parent_uuid: Option<Box<str>>,
    turn_prompt_id: Option<Box<str>>,
    turn_daemon_prompt_id: Option<Box<str>>,
    background_notification_task_id: Option<Box<str>>,
    hook_turn_prompt_id: Option<Box<str>>,
    hook_turn_parent_uuid: Option<Box<str>>,
}

impl TurnHint {
    #[inline]
    fn is_empty(&self) -> bool {
        self.prompt_turn.is_none()
            && !self.counts_as_user_prompt
            && !self.has_turn_parent
            && self.background_notification_task_id.is_none()
            && self.hook_turn_prompt_id.is_none()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ExecutionEngineKind {
    Legacy,
    Managed,
}

impl ExecutionEngineKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Managed => "managed",
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum ExecutionEngineRecord {
    Valid(ExecutionEngineKind),
    Invalid,
}

struct ScannedLine {
    offset: u64,
    length: usize,
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    record_type: RecordType,
    subtype: Subtype,
    timestamp: Option<Box<str>>,
    flags: u16,
    bg_replay_task_id: Option<Box<str>>,
    turn_hint: Option<Box<TurnHint>>,
    branch_parts: Option<Vec<BranchPart>>,
    branch_checkpoint: Option<Box<BranchCheckpointPayload>>,
    deleted_prompt_ids: Option<Vec<Box<str>>>,
    deleted_agent_launch_ids: Option<Vec<Box<str>>>,
    execution_engine: Option<ExecutionEngineRecord>,
}

enum ScanAbort {
    Fallback(&'static str),
    LineTooLarge(usize),
    Io,
    Cancelled,
}

struct UuidEntry {
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    record_type: RecordType,
    subtype: Subtype,
    flags: u16,
    byte_length: usize,
    segments: Vec<(u64, usize)>,
    bg_replay_task_id: Option<Box<str>>,
    turn_hint: Option<Box<TurnHint>>,
    branch_parts: Vec<BranchPart>,
    branch_checkpoint: Option<Box<BranchCheckpointPayload>>,
}

struct PhysicalRef {
    entry_idx: usize,
    record_type: RecordType,
    subtype: Subtype,
    // Only populated for artifact records (the only consumer of physical
    // `parentUuid` in `selectActiveSideArtifactRecordUuids`).
    artifact_parent_uuid: Option<Box<str>>,
}

struct HistoryGap {
    child_uuid: Box<str>,
    missing_parent_uuid: Box<str>,
}

struct BuiltIndex {
    first_record_idx: usize,
    first_record_timestamp: Option<Box<str>>,
    raw_start_time: Option<Box<str>>,
    leaf_idx: usize,
    entries: Vec<UuidEntry>,
    uuid_to_idx: HashMap<Box<str>, usize>,
    physical: Vec<PhysicalRef>,
    runtime_indices: Vec<usize>,
    replay_indices: Vec<usize>,
    gaps: Vec<HistoryGap>,
    deleted_prompt_ids: Vec<Box<str>>,
    deleted_agent_launch_ids: Vec<Box<str>>,
    exec_engine: Option<ExecutionEngineKind>,
    exec_reason: Option<&'static str>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReplayKind {
    None,
    Recent,
    All,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PageDirection {
    Forward,
    Backward,
}

pub(crate) struct SelectRestoreOptions {
    pub(crate) session_id: String,
    pub(crate) snapshot_size: u64,
    pub(crate) expected_dev: Option<u64>,
    pub(crate) expected_ino: Option<u64>,
    pub(crate) replay_kind: ReplayKind,
    pub(crate) replay_limit: usize,
    pub(crate) replay_max_bytes: usize,
    pub(crate) max_all_replay_bytes: usize,
    pub(crate) expanded_page_bytes: usize,
    pub(crate) hide_inherited: bool,
    pub(crate) max_line_bytes: usize,
    pub(crate) threads: usize,
}

pub(crate) struct SelectPageOptions {
    pub(crate) session_id: String,
    pub(crate) snapshot_size: u64,
    pub(crate) expected_dev: Option<u64>,
    pub(crate) expected_ino: Option<u64>,
    pub(crate) direction: PageDirection,
    pub(crate) limit: usize,
    pub(crate) max_bytes: Option<usize>,
    pub(crate) expanded_page_bytes: usize,
    pub(crate) position: Option<usize>,
    pub(crate) before_record_id: Option<String>,
    pub(crate) at_record_id: Option<String>,
    pub(crate) expected_leaf_uuid: Option<String>,
    pub(crate) max_line_bytes: usize,
    pub(crate) threads: usize,
}

// ---------------------------------------------------------------------------
// JSON value helpers
// ---------------------------------------------------------------------------

#[inline]
fn find_member<'a>(members: &[(&'a [u8], &'a [u8])], key: &[u8]) -> Option<&'a [u8]> {
    for &(k, v) in members {
        if k == key {
            return Some(v);
        }
    }
    None
}

fn json_val_is_truthy(val: &[u8]) -> Option<bool> {
    match val {
        b"null" | b"false" => Some(false),
        b"true" => Some(true),
        _ => {
            let first = *val.first()?;
            match first {
                b'{' | b'[' => Some(true),
                b'"' => Some(val.len() > 2),
                b'-' | b'0'..=b'9' => {
                    let s = std::str::from_utf8(val).ok()?;
                    let n = s.parse::<f64>().ok()?;
                    Some(n != 0.0 && !n.is_nan())
                }
                _ => None,
            }
        }
    }
}

fn json_num_eq_one(val: &[u8]) -> bool {
    if val == b"1" {
        return true;
    }
    std::str::from_utf8(val)
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .map(|n| n == 1.0)
        .unwrap_or(false)
}

fn json_finite_nonneg_f64(val: &[u8]) -> Option<f64> {
    let first = *val.first()?;
    if !matches!(first, b'0'..=b'9') {
        return None;
    }
    let s = std::str::from_utf8(val).ok()?;
    let n = s.parse::<f64>().ok()?;
    if n.is_finite() && n >= 0.0 {
        Some(n)
    } else {
        None
    }
}

fn json_is_safe_integer(val: &[u8]) -> bool {
    let Some(first) = val.first().copied() else {
        return false;
    };
    if !matches!(first, b'-' | b'0'..=b'9') {
        return false;
    }
    let Ok(s) = std::str::from_utf8(val) else {
        return false;
    };
    let Ok(n) = s.parse::<f64>() else {
        return false;
    };
    n.is_finite() && n.fract() == 0.0 && n.abs() <= (MAX_SAFE_INTEGER_U64 as f64)
}

// Fast-path check for JS `typeof s === 'string' && s.trim().length > 0`.
// Returns `Some(true|false)`, or `None` if decoding failed (e.g. lone surrogate)
// and the caller must fall back to JS.
fn json_str_has_non_ws(raw: &[u8]) -> Option<bool> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return Some(false);
    }
    if raw.len() == 2 {
        return Some(false);
    }
    let inner = &raw[1..raw.len() - 1];
    // Fast scan: any printable non-space ASCII byte other than backslash
    // guarantees at least one non-whitespace character without allocating.
    let mut has_escape_or_non_ascii = false;
    for &b in inner {
        if b == b'\\' || b >= 0x80 {
            has_escape_or_non_ascii = true;
            break;
        }
        if b > 0x20 {
            return Some(true);
        }
    }
    if !has_escape_or_non_ascii {
        // Pure ASCII whitespace only (0x09..=0x0d, 0x20, or control < 0x20).
        // Note: JS `.trim()` does NOT strip non-whitespace control chars like
        // 0x01, though JSON strings cannot contain unescaped control chars < 0x20.
        return Some(false);
    }
    let decoded = a_decode_json_str(raw)?;
    Some(decoded.chars().any(|c| !is_js_whitespace(c)))
}

fn split_json_array<'a>(raw: &'a [u8], out: &mut Vec<&'a [u8]>) -> Option<()> {
    out.clear();
    let mut i = p_skip_ws(raw, 0);
    if i >= raw.len() || raw[i] != b'[' {
        return None;
    }
    i = p_skip_ws(raw, i + 1);
    if i >= raw.len() {
        return None;
    }
    if raw[i] == b']' {
        return if p_skip_ws(raw, i + 1) == raw.len() {
            Some(())
        } else {
            None
        };
    }
    loop {
        let vs = p_skip_ws(raw, i);
        let ve = p_skip_val_strict(raw, vs)?;
        out.push(&raw[vs..ve]);
        i = p_skip_ws(raw, ve);
        if i >= raw.len() {
            return None;
        }
        match raw[i] {
            b',' => i = p_skip_ws(raw, i + 1),
            b']' => {
                return if p_skip_ws(raw, i + 1) == raw.len() {
                    Some(())
                } else {
                    None
                };
            }
            _ => return None,
        }
    }
}

fn parse_session_prompt_turn(prompt_id: &str, session_id: &str) -> Option<u64> {
    let rest = prompt_id.strip_prefix(session_id)?.strip_prefix("########")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let trimmed = rest.trim_start_matches('0');
    let digits = if trimmed.is_empty() { "0" } else { trimmed };
    let turn = digits.parse::<u64>().ok()?;
    if turn.checked_add(1)? <= MAX_SAFE_INTEGER_U64 {
        Some(turn)
    } else {
        None
    }
}

// Mirrors `parseHookLifecycle` in `hook-lifecycle-contract.ts` on already-parsed
// `uiEvent` object members. Returns `Ok(Some((session_id, prompt_id)))` when valid,
// `Ok(None)` when not a valid hook lifecycle object, and `Err(())` on decode failure.
fn parse_hook_lifecycle_ids_from_members(
    members: &[(&[u8], &[u8])],
) -> Result<Option<(String, String)>, ()> {
    let Some(v_raw) = find_member(members, b"v") else {
        return Ok(None);
    };
    if !json_num_eq_one(v_raw) {
        return Ok(None);
    }
    let Some(kind_raw) = find_member(members, b"kind") else {
        return Ok(None);
    };
    if kind_raw.first() != Some(&b'"') {
        return Ok(None);
    }
    let kind = a_decode_json_str(kind_raw).ok_or(())?;
    if kind != "hook" {
        return Ok(None);
    }
    if find_member(members, b"agentId") != Some(b"null") {
        return Ok(None);
    }
    let mut session_id = String::new();
    let mut prompt_id = String::new();
    for key in [
        &b"executionId"[..],
        b"runtimeId",
        b"sessionId",
        b"promptId",
        b"eventName",
        b"name",
    ] {
        let Some(raw) = find_member(members, key) else {
            return Ok(None);
        };
        if raw.first() != Some(&b'"') {
            return Ok(None);
        }
        let s = a_decode_json_str(raw).ok_or(())?;
        if !s.chars().any(|c| !is_js_whitespace(c)) {
            return Ok(None);
        }
        if key == b"sessionId" {
            session_id = s;
        } else if key == b"promptId" {
            prompt_id = s;
        }
    }
    let Some(ht_raw) = find_member(members, b"hookType") else {
        return Ok(None);
    };
    if ht_raw.first() != Some(&b'"') {
        return Ok(None);
    }
    let hook_type = a_decode_json_str(ht_raw).ok_or(())?;
    if !matches!(
        hook_type.as_str(),
        "command" | "http" | "function" | "prompt"
    ) {
        return Ok(None);
    }
    let Some(src_raw) = find_member(members, b"source") else {
        return Ok(None);
    };
    if src_raw.first() != Some(&b'"') {
        return Ok(None);
    }
    let source = a_decode_json_str(src_raw).ok_or(())?;
    if !matches!(
        source.as_str(),
        "system" | "user" | "project" | "extensions" | "session" | "unknown"
    ) {
        return Ok(None);
    }
    let Some(started_raw) = find_member(members, b"startedAt") else {
        return Ok(None);
    };
    let Some(started_at) = json_finite_nonneg_f64(started_raw) else {
        return Ok(None);
    };
    let Some(phase_raw) = find_member(members, b"phase") else {
        return Ok(None);
    };
    if phase_raw.first() != Some(&b'"') {
        return Ok(None);
    }
    let phase = a_decode_json_str(phase_raw).ok_or(())?;
    match phase.as_str() {
        "started" => Ok(Some((session_id, prompt_id))),
        "dispatched" => {
            let Some(disp_raw) = find_member(members, b"dispatchedAt") else {
                return Ok(None);
            };
            let Some(disp_at) = json_finite_nonneg_f64(disp_raw) else {
                return Ok(None);
            };
            if disp_at < started_at {
                return Ok(None);
            }
            let Some(dur_raw) = find_member(members, b"dispatchDurationMs") else {
                return Ok(None);
            };
            if json_finite_nonneg_f64(dur_raw).is_none() {
                return Ok(None);
            }
            Ok(Some((session_id, prompt_id)))
        }
        "ended" => {
            let Some(ended_raw) = find_member(members, b"endedAt") else {
                return Ok(None);
            };
            let Some(ended_at) = json_finite_nonneg_f64(ended_raw) else {
                return Ok(None);
            };
            if ended_at < started_at {
                return Ok(None);
            }
            let Some(dur_raw) = find_member(members, b"durationMs") else {
                return Ok(None);
            };
            if json_finite_nonneg_f64(dur_raw).is_none() {
                return Ok(None);
            }
            let Some(out_raw) = find_member(members, b"outcome") else {
                return Ok(None);
            };
            if out_raw.first() != Some(&b'"') {
                return Ok(None);
            }
            let outcome = a_decode_json_str(out_raw).ok_or(())?;
            if !matches!(
                outcome.as_str(),
                "success" | "blocked" | "error" | "timeout" | "cancelled"
            ) {
                return Ok(None);
            }
            if let Some(ec_raw) = find_member(members, b"exitCode") {
                if !json_is_safe_integer(ec_raw) {
                    return Ok(None);
                }
            }
            Ok(Some((session_id, prompt_id)))
        }
        _ => Ok(None),
    }
}

fn parse_branch_checkpoint_payload(
    sys_members: &[(&[u8], &[u8])],
) -> Result<Option<BranchCheckpointPayload>, ()> {
    let Some(v_raw) = find_member(sys_members, b"v") else {
        return Ok(None);
    };
    if !json_num_eq_one(v_raw) {
        return Ok(None);
    }
    let Some(start_raw) = find_member(sys_members, b"startExclusiveRecordUuid") else {
        return Ok(None);
    };
    let start_exclusive_record_uuid = if start_raw == b"null" {
        None
    } else if start_raw.first() == Some(&b'"') {
        let s = a_decode_json_str(start_raw).ok_or(())?;
        if s.is_empty() {
            return Ok(None);
        }
        Some(s.into_boxed_str())
    } else {
        return Ok(None);
    };
    let Some(asst_raw) = find_member(sys_members, b"assistantRecordUuid") else {
        return Ok(None);
    };
    if asst_raw.first() != Some(&b'"') {
        return Ok(None);
    }
    let asst = a_decode_json_str(asst_raw).ok_or(())?;
    if asst.is_empty() {
        return Ok(None);
    }
    Ok(Some(BranchCheckpointPayload {
        start_exclusive_record_uuid,
        assistant_record_uuid: asst.into_boxed_str(),
    }))
}

fn parse_tool_call_identity<'a>(
    raw: &'a [u8],
    members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> Result<Option<BranchToolCallId>, ()> {
    let Some(truthy) = json_val_is_truthy(raw) else {
        return Err(());
    };
    if !truthy {
        return Ok(None);
    }
    if raw.first() != Some(&b'{') {
        return Ok(Some(BranchToolCallId {
            id: None,
            name: None,
        }));
    }
    if p_parse_object_members_with_stack(raw, members, stack).is_none() {
        return Err(());
    }
    let id = match find_member(members, b"id") {
        Some(v) if v.first() == Some(&b'"') => {
            let s = a_decode_json_str(v).ok_or(())?;
            if s.is_empty() {
                None
            } else {
                Some(s.into_boxed_str())
            }
        }
        _ => None,
    };
    let name = match find_member(members, b"name") {
        Some(v) if v.first() == Some(&b'"') => {
            let s = a_decode_json_str(v).ok_or(())?;
            if s.is_empty() {
                None
            } else {
                Some(s.into_boxed_str())
            }
        }
        _ => None,
    };
    Ok(Some(BranchToolCallId { id, name }))
}

struct LineScratch<'a> {
    top_members: Vec<(&'a [u8], &'a [u8])>,
    sub_members: Vec<(&'a [u8], &'a [u8])>,
    sub2_members: Vec<(&'a [u8], &'a [u8])>,
    sub3_members: Vec<(&'a [u8], &'a [u8])>,
    arr_elems: Vec<&'a [u8]>,
}

impl<'a> LineScratch<'a> {
    fn new() -> Self {
        Self {
            top_members: Vec::with_capacity(16),
            sub_members: Vec::new(),
            sub2_members: Vec::new(),
            sub3_members: Vec::new(),
            arr_elems: Vec::new(),
        }
    }
}

struct WorkerStacks {
    stack: Vec<bool>,
    sub_stack: Vec<bool>,
}

impl WorkerStacks {
    fn new() -> Self {
        Self {
            stack: Vec::with_capacity(32),
            sub_stack: Vec::with_capacity(32),
        }
    }
}

fn parse_select_line(
    raw_line: &[u8],
    offset: u64,
    expected_session_id: &str,
    need_restore_fields: bool,
    stacks: &mut WorkerStacks,
) -> Result<Option<ScannedLine>, ScanAbort> {
    let line_len = raw_line.len();
    let Some(trimmed) = trim_js_line_bytes(raw_line) else {
        return Ok(None);
    };
    if trimmed.first() != Some(&b'{') || trimmed.last() != Some(&b'}') {
        return Err(ScanAbort::Fallback("malformed"));
    }

    let mut sc = LineScratch::new();
    if p_parse_object_members_with_stack(trimmed, &mut sc.top_members, &mut stacks.stack).is_none()
    {
        return Err(ScanAbort::Fallback("malformed"));
    }

    // 1. Validate core identity fields (exact parity with `validateTranscriptRecord`).
    let uuid_raw = find_member(&sc.top_members, b"uuid")
        .ok_or(ScanAbort::Fallback("invalid_record"))?;
    if uuid_raw.first() != Some(&b'"') {
        return Err(ScanAbort::Fallback("invalid_record"));
    }
    let uuid = a_decode_json_str(uuid_raw).ok_or(ScanAbort::Fallback("decode"))?;
    if uuid.is_empty() {
        return Err(ScanAbort::Fallback("invalid_record"));
    }

    let parent_raw = find_member(&sc.top_members, b"parentUuid")
        .ok_or(ScanAbort::Fallback("invalid_record"))?;
    let parent_uuid = if parent_raw == b"null" {
        None
    } else if parent_raw.first() == Some(&b'"') {
        Some(
            a_decode_json_str(parent_raw)
                .ok_or(ScanAbort::Fallback("decode"))?
                .into_boxed_str(),
        )
    } else {
        return Err(ScanAbort::Fallback("invalid_record"));
    };

    let sid_raw = find_member(&sc.top_members, b"sessionId")
        .ok_or(ScanAbort::Fallback("invalid_record"))?;
    if sid_raw.first() != Some(&b'"') {
        return Err(ScanAbort::Fallback("invalid_record"));
    }
    let sid = a_decode_json_str(sid_raw).ok_or(ScanAbort::Fallback("decode"))?;
    if sid.is_empty() || sid != expected_session_id {
        return Err(ScanAbort::Fallback("session_mismatch"));
    }

    let type_raw = find_member(&sc.top_members, b"type")
        .ok_or(ScanAbort::Fallback("invalid_record"))?;
    if type_raw.first() != Some(&b'"') {
        return Err(ScanAbort::Fallback("invalid_record"));
    }
    let type_str = a_decode_json_str(type_raw).ok_or(ScanAbort::Fallback("decode"))?;
    let record_type = match type_str.as_str() {
        "user" => RecordType::User,
        "assistant" => RecordType::Assistant,
        "tool_result" => RecordType::ToolResult,
        "system" => RecordType::System,
        _ => return Err(ScanAbort::Fallback("unknown_type")),
    };

    let subtype = match find_member(&sc.top_members, b"subtype") {
        None => Subtype::None,
        Some(raw) if raw.first() == Some(&b'"') => {
            let s = a_decode_json_str(raw).ok_or(ScanAbort::Fallback("decode"))?;
            Subtype::from_str(&s).ok_or(ScanAbort::Fallback("unknown_or_managed_subtype"))?
        }
        Some(_) => return Err(ScanAbort::Fallback("invalid_subtype")),
    };

    // 2. Validate timestamp (strict ISO-8601 fast path; non-ISO string falls back to V8 Date).
    let timestamp = match find_member(&sc.top_members, b"timestamp") {
        None => None,
        Some(raw) if raw.first() == Some(&b'"') => {
            let s = a_decode_json_str(raw).ok_or(ScanAbort::Fallback("decode"))?;
            if parse_strict_iso8601_ms(&s).is_some() {
                Some(s.into_boxed_str())
            } else {
                return Err(ScanAbort::Fallback("non_iso_timestamp"));
            }
        }
        Some(_) => None,
    };

    let is_conversation = subtype.is_conversation(record_type);
    let mut flags: u16 = 0;
    if is_conversation {
        flags |= FLAG_IS_CONVERSATION;
    }
    if find_member(&sc.top_members, b"forkedFrom").is_some() {
        flags |= FLAG_INHERITED;
    }
    if subtype == Subtype::GoalState {
        flags |= FLAG_GOAL_RECOVERY_CANDIDATE;
    }

    // 3. Validate `message` shape (required for `affectsCompleteness` parity) and
    //    extract branch-point parts & user prompt text when applicable.
    let mut branch_parts: Option<Vec<BranchPart>> = None;
    let check_user_prompt = need_restore_fields
        && record_type == RecordType::User
        && !matches!(
            subtype,
            Subtype::RealtimeMessage | Subtype::AgentMention | Subtype::AgentMessage
        );
    let need_branch_parts =
        is_conversation && !subtype.is_internal_code_mode_tool_result(record_type);

    if let Some(msg_raw) = find_member(&sc.top_members, b"message") {
        if msg_raw.first() != Some(&b'{') {
            return Err(ScanAbort::Fallback("malformed_message"));
        }
        if p_parse_object_members_with_stack(msg_raw, &mut sc.sub_members, &mut stacks.sub_stack)
            .is_none()
        {
            return Err(ScanAbort::Fallback("malformed_message"));
        }
        if let Some(parts_raw) = find_member(&sc.sub_members, b"parts") {
            if parts_raw.first() != Some(&b'[') {
                return Err(ScanAbort::Fallback("malformed_parts"));
            }
            if need_branch_parts || check_user_prompt {
                split_json_array(parts_raw, &mut sc.arr_elems)
                    .ok_or(ScanAbort::Fallback("malformed_parts"))?;
                let mut parts_acc: Vec<BranchPart> = Vec::new();
                let mut user_has_text = false;
                for &part_raw in &sc.arr_elems {
                    if part_raw.first() != Some(&b'{') {
                        // `isUserPromptRecord` accesses `part.text` directly
                        // without a null guard; fall back if a user part is non-object.
                        if check_user_prompt && !user_has_text {
                            return Err(ScanAbort::Fallback("non_object_user_part"));
                        }
                        continue;
                    }
                    if p_parse_object_members_with_stack(
                        part_raw,
                        &mut sc.sub2_members,
                        &mut stacks.sub_stack,
                    )
                    .is_none()
                    {
                        return Err(ScanAbort::Fallback("malformed_part"));
                    }
                    if need_branch_parts {
                        if let Some(fc_raw) = find_member(&sc.sub2_members, b"functionCall") {
                            if let Some(call) = parse_tool_call_identity(
                                fc_raw,
                                &mut sc.sub3_members,
                                &mut stacks.sub_stack,
                            )
                            .map_err(|_| ScanAbort::Fallback("decode"))?
                            {
                                parts_acc.push(BranchPart::Call(call));
                            }
                        }
                        if let Some(fr_raw) = find_member(&sc.sub2_members, b"functionResponse") {
                            if let Some(resp) = parse_tool_call_identity(
                                fr_raw,
                                &mut sc.sub3_members,
                                &mut stacks.sub_stack,
                            )
                            .map_err(|_| ScanAbort::Fallback("decode"))?
                            {
                                parts_acc.push(BranchPart::Response(resp));
                            }
                        }
                        if record_type == RecordType::Assistant
                            && find_member(&sc.sub2_members, b"thought") != Some(b"true")
                        {
                            if let Some(text_raw) = find_member(&sc.sub2_members, b"text") {
                                if text_raw.first() == Some(&b'"')
                                    && json_str_has_non_ws(text_raw)
                                        .ok_or(ScanAbort::Fallback("decode"))?
                                {
                                    parts_acc.push(BranchPart::VisibleText);
                                }
                            }
                        }
                    }
                    if check_user_prompt && !user_has_text {
                        if let Some(text_raw) = find_member(&sc.sub2_members, b"text") {
                            if text_raw.first() == Some(&b'"')
                                && json_str_has_non_ws(text_raw)
                                    .ok_or(ScanAbort::Fallback("decode"))?
                            {
                                user_has_text = true;
                            }
                        }
                    }
                }
                if !parts_acc.is_empty() {
                    branch_parts = Some(parts_acc);
                }
                if user_has_text {
                    flags |= FLAG_COUNTS_AS_USER_PROMPT;
                }
            }
        }
    }

    // 4. Assistant usageMetadata (only needed for `select-restore`).
    if need_restore_fields {
        if let Some(usage_raw) = find_member(&sc.top_members, b"usageMetadata") {
            let truthy = json_val_is_truthy(usage_raw).ok_or(ScanAbort::Fallback("malformed"))?;
            if truthy {
                flags |= FLAG_HAS_USAGE_METADATA;
                if usage_raw.first() == Some(&b'{') {
                    if p_parse_object_members_with_stack(
                        usage_raw,
                        &mut sc.sub_members,
                        &mut stacks.sub_stack,
                    )
                    .is_none()
                    {
                        return Err(ScanAbort::Fallback("malformed"));
                    }
                    // JS: Boolean(usage?.promptTokenCount || (usage?.totalTokenCount ?? 0) > 0)
                    let mut has_token_count = false;
                    if let Some(val) = find_member(&sc.sub_members, b"promptTokenCount") {
                        if json_val_is_truthy(val).ok_or(ScanAbort::Fallback("malformed"))? {
                            has_token_count = true;
                        }
                    }
                    if !has_token_count {
                        if let Some(val) = find_member(&sc.sub_members, b"totalTokenCount") {
                            if val != b"null" {
                                let n = std::str::from_utf8(val)
                                    .ok()
                                    .and_then(|s| s.parse::<f64>().ok())
                                    .ok_or(ScanAbort::Fallback("malformed"))?;
                                if n > 0.0 {
                                    has_token_count = true;
                                }
                            }
                        }
                    }
                    if has_token_count {
                        flags |= FLAG_USAGE_HAS_TOKEN_COUNT;
                        if record_type == RecordType::Assistant {
                            flags |= FLAG_RESUME_TOKEN_CANDIDATE;
                        }
                    }
                }
            }
        }
    }

    // 5. Inspect `systemPayload` for subtype-specific candidates, branch checkpoints,
    //    execution engine, and turn hints.
    let mut bg_replay_task_id: Option<Box<str>> = None;
    let mut branch_checkpoint: Option<Box<BranchCheckpointPayload>> = None;
    let mut execution_engine: Option<ExecutionEngineRecord> = None;
    let mut turn_hint_acc = TurnHint::default();
    if (flags & FLAG_COUNTS_AS_USER_PROMPT) != 0 {
        turn_hint_acc.counts_as_user_prompt = true;
    }

    if need_restore_fields {
        if let Some(pid_raw) = find_member(&sc.top_members, b"promptId") {
            if pid_raw.first() == Some(&b'"') {
                let pid = a_decode_json_str(pid_raw).ok_or(ScanAbort::Fallback("decode"))?;
                if let Some(t) = parse_session_prompt_turn(&pid, expected_session_id) {
                    turn_hint_acc.prompt_turn =
                        Some(turn_hint_acc.prompt_turn.map_or(t, |cur| cur.max(t)));
                }
            }
        }
        if record_type == RecordType::User
            && !matches!(
                subtype,
                Subtype::GoalRuntime
                    | Subtype::Notification
                    | Subtype::Cron
                    | Subtype::MidTurnUserMessage
                    | Subtype::RealtimeMessage
                    | Subtype::AgentMention
                    | Subtype::AgentMessage
            )
        {
            turn_hint_acc.has_turn_parent = true;
            turn_hint_acc.turn_parent_uuid = parent_uuid.clone();
            let rewind_id = match find_member(&sc.top_members, b"promptId") {
                Some(raw) if raw.first() == Some(&b'"') => {
                    let s = a_decode_json_str(raw).ok_or(ScanAbort::Fallback("decode"))?;
                    if s.is_empty() {
                        format!("{}{}", LEGACY_RECORD_REWIND_PREFIX, uuid)
                    } else {
                        s
                    }
                }
                _ => format!("{}{}", LEGACY_RECORD_REWIND_PREFIX, uuid),
            };
            turn_hint_acc.turn_prompt_id = Some(rewind_id.into_boxed_str());
            if let Some(dp_raw) = find_member(&sc.top_members, b"daemonPromptId") {
                if dp_raw.first() == Some(&b'"') {
                    let s = a_decode_json_str(dp_raw).ok_or(ScanAbort::Fallback("decode"))?;
                    if s.chars().any(|c| !is_js_whitespace(c)) {
                        turn_hint_acc.turn_daemon_prompt_id = Some(s.into_boxed_str());
                    }
                }
            }
        }
    }

    let sys_raw = find_member(&sc.top_members, b"systemPayload");
    let sys_is_obj = matches!(sys_raw, Some(r) if r.first() == Some(&b'{'));
    if need_restore_fields && subtype == Subtype::SessionExecutionEngine {
        if record_type != RecordType::System || !sys_is_obj {
            execution_engine = Some(ExecutionEngineRecord::Invalid);
        } else {
            let raw = sys_raw.unwrap();
            if p_parse_object_members_with_stack(raw, &mut sc.sub_members, &mut stacks.sub_stack)
                .is_none()
            {
                return Err(ScanAbort::Fallback("malformed"));
            }
            let valid_version = find_member(&sc.sub_members, b"version")
                .map(json_num_eq_one)
                .unwrap_or(false);
            let parsed_engine = match find_member(&sc.sub_members, b"engine") {
                Some(v) if v.first() == Some(&b'"') => {
                    let s = a_decode_json_str(v).ok_or(ScanAbort::Fallback("decode"))?;
                    match s.as_str() {
                        "legacy" => Some(ExecutionEngineKind::Legacy),
                        "managed" => Some(ExecutionEngineKind::Managed),
                        _ => None,
                    }
                }
                _ => None,
            };
            execution_engine = Some(match (valid_version, parsed_engine) {
                (true, Some(kind)) => ExecutionEngineRecord::Valid(kind),
                _ => ExecutionEngineRecord::Invalid,
            });
        }
    }

    let need_sys_parse = sys_is_obj
        && (matches!(subtype, Subtype::SessionSource | Subtype::BranchCheckpoint)
            || (need_restore_fields
                && (matches!(
                    subtype,
                    Subtype::ChatCompression
                        | Subtype::AttributionSnapshot
                        | Subtype::UiTelemetry
                        | Subtype::BackgroundNotificationDelivery
                        | Subtype::Notification
                        | Subtype::FileHistorySnapshot
                ) || sys_raw
                    .map(|r| r.windows(9).any(|w| w == b"\"uiEvent\""))
                    .unwrap_or(false))));

    if need_sys_parse {
        let raw = sys_raw.unwrap();
        if p_parse_object_members_with_stack(raw, &mut sc.sub_members, &mut stacks.sub_stack)
            .is_none()
        {
            return Err(ScanAbort::Fallback("malformed"));
        }

        if record_type == RecordType::System && subtype == Subtype::SessionSource {
            if let Some(st_raw) = find_member(&sc.sub_members, b"sourceType") {
                if st_raw.first() == Some(&b'"') {
                    let st = a_decode_json_str(st_raw).ok_or(ScanAbort::Fallback("decode"))?;
                    if st == "side_task" {
                        flags |= FLAG_SIDE_TASK_SOURCE;
                    }
                }
            }
        }

        if subtype == Subtype::BranchCheckpoint {
            if let Some(cp) = parse_branch_checkpoint_payload(&sc.sub_members)
                .map_err(|_| ScanAbort::Fallback("decode"))?
            {
                branch_checkpoint = Some(Box::new(cp));
            }
        }

        if need_restore_fields {
            if record_type == RecordType::System && subtype == Subtype::ChatCompression {
                if let Some(ch_raw) = find_member(&sc.sub_members, b"compressedHistory") {
                    if json_val_is_truthy(ch_raw).ok_or(ScanAbort::Fallback("malformed"))? {
                        flags |= FLAG_COMPRESSION_CANDIDATE;
                    }
                }
                if find_member(&sc.sub_members, b"info").is_some() {
                    flags |= FLAG_RESUME_TOKEN_CANDIDATE;
                }
            }

            if subtype == Subtype::AttributionSnapshot
                && find_member(&sc.sub_members, b"snapshot").is_some()
            {
                flags |= FLAG_ATTRIBUTION_CANDIDATE;
            }

            if record_type == RecordType::System
                && subtype == Subtype::BackgroundNotificationDelivery
            {
                if let Some(tid_raw) = find_member(&sc.sub_members, b"taskId") {
                    if tid_raw.first() == Some(&b'"') {
                        let s = a_decode_json_str(tid_raw).ok_or(ScanAbort::Fallback("decode"))?;
                        if !s.is_empty() {
                            bg_replay_task_id = Some(s.into_boxed_str());
                        }
                    }
                }
            }

            if subtype == Subtype::Notification {
                if let Some(bt_raw) = find_member(&sc.sub_members, b"backgroundTask") {
                    if bt_raw.first() == Some(&b'{') {
                        if p_parse_object_members_with_stack(
                            bt_raw,
                            &mut sc.sub2_members,
                            &mut stacks.sub_stack,
                        )
                        .is_none()
                        {
                            return Err(ScanAbort::Fallback("malformed"));
                        }
                        if let Some(tid_raw) = find_member(&sc.sub2_members, b"taskId") {
                            if tid_raw.first() == Some(&b'"') {
                                let s = a_decode_json_str(tid_raw)
                                    .ok_or(ScanAbort::Fallback("decode"))?;
                                turn_hint_acc.background_notification_task_id =
                                    Some(s.clone().into_boxed_str());
                                if record_type == RecordType::User && !s.is_empty() {
                                    if let Some(await_raw) = find_member(
                                        &sc.top_members,
                                        b"notificationAwaitingDelivery",
                                    ) {
                                        if json_val_is_truthy(await_raw)
                                            .ok_or(ScanAbort::Fallback("malformed"))?
                                        {
                                            bg_replay_task_id = Some(s.into_boxed_str());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if let Some(ui_raw) = find_member(&sc.sub_members, b"uiEvent") {
                if ui_raw.first() == Some(&b'{') {
                    // Single parse of `uiEvent` shared across lifecycle check,
                    // hook lifecycle validation, and fallback `prompt_id`.
                    if p_parse_object_members_with_stack(
                        ui_raw,
                        &mut sc.sub2_members,
                        &mut stacks.sub_stack,
                    )
                    .is_none()
                    {
                        return Err(ScanAbort::Fallback("malformed"));
                    }
                    if record_type == RecordType::System && subtype == Subtype::UiTelemetry {
                        let is_lifecycle = match find_member(&sc.sub2_members, b"event.name") {
                            Some(en_raw) if en_raw.first() == Some(&b'"') => {
                                let en = a_decode_json_str(en_raw)
                                    .ok_or(ScanAbort::Fallback("decode"))?;
                                matches!(
                                    en.as_str(),
                                    "request_lifecycle" | "tool_lifecycle" | "hook_lifecycle"
                                )
                            }
                            _ => false,
                        };
                        if !is_lifecycle {
                            flags |= FLAG_UI_TELEMETRY_CANDIDATE;
                        }
                    }

                    let hook_ids = parse_hook_lifecycle_ids_from_members(&sc.sub2_members)
                        .map_err(|_| ScanAbort::Fallback("decode"))?;
                    if let Some((hook_sid, hook_pid)) = hook_ids {
                        if let Some(t) =
                            parse_session_prompt_turn(&hook_pid, expected_session_id)
                        {
                            turn_hint_acc.prompt_turn =
                                Some(turn_hint_acc.prompt_turn.map_or(t, |cur| cur.max(t)));
                        }
                        if record_type == RecordType::System
                            && subtype == Subtype::UiTelemetry
                            && hook_sid == expected_session_id
                        {
                            turn_hint_acc.hook_turn_prompt_id = Some(hook_pid.into_boxed_str());
                            turn_hint_acc.hook_turn_parent_uuid = parent_uuid.clone();
                        }
                    } else if let Some(pid_raw) = find_member(&sc.sub2_members, b"prompt_id") {
                        if pid_raw.first() == Some(&b'"') {
                            let pid =
                                a_decode_json_str(pid_raw).ok_or(ScanAbort::Fallback("decode"))?;
                            if let Some(t) = parse_session_prompt_turn(&pid, expected_session_id) {
                                turn_hint_acc.prompt_turn =
                                    Some(turn_hint_acc.prompt_turn.map_or(t, |cur| cur.max(t)));
                            }
                        }
                    }
                }
            }

            if record_type == RecordType::System && subtype == Subtype::FileHistorySnapshot {
                if let Some(snaps_raw) = find_member(&sc.sub_members, b"snapshots") {
                    if snaps_raw.first() == Some(&b'[') {
                        split_json_array(snaps_raw, &mut sc.arr_elems)
                            .ok_or(ScanAbort::Fallback("malformed"))?;
                        for &snap_raw in &sc.arr_elems {
                            if snap_raw.first() != Some(&b'{') {
                                continue;
                            }
                            if p_parse_object_members_with_stack(
                                snap_raw,
                                &mut sc.sub2_members,
                                &mut stacks.sub_stack,
                            )
                            .is_none()
                            {
                                return Err(ScanAbort::Fallback("malformed"));
                            }
                            if let Some(pid_raw) = find_member(&sc.sub2_members, b"promptId") {
                                if pid_raw.first() == Some(&b'"') {
                                    let pid = a_decode_json_str(pid_raw)
                                        .ok_or(ScanAbort::Fallback("decode"))?;
                                    if let Some(t) =
                                        parse_session_prompt_turn(&pid, expected_session_id)
                                    {
                                        turn_hint_acc.prompt_turn = Some(
                                            turn_hint_acc.prompt_turn.map_or(t, |cur| cur.max(t)),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 6. Deleted telemetry arrays (`type === 'system'`).
    let mut deleted_prompt_ids: Option<Vec<Box<str>>> = None;
    let mut deleted_agent_launch_ids: Option<Vec<Box<str>>> = None;
    if need_restore_fields && record_type == RecordType::System {
        for (key, target) in [
            (&b"deletedTelemetryPromptIds"[..], &mut deleted_prompt_ids),
            (
                &b"deletedTelemetryAgentLaunchIds"[..],
                &mut deleted_agent_launch_ids,
            ),
        ] {
            if let Some(arr_raw) = find_member(&sc.top_members, key) {
                if arr_raw.first() == Some(&b'[') {
                    split_json_array(arr_raw, &mut sc.arr_elems)
                        .ok_or(ScanAbort::Fallback("malformed"))?;
                    let mut ids = Vec::new();
                    for &elem in &sc.arr_elems {
                        if elem.first() == Some(&b'"') {
                            let s = a_decode_json_str(elem).ok_or(ScanAbort::Fallback("decode"))?;
                            if !s.is_empty() {
                                ids.push(s.into_boxed_str());
                            }
                        }
                    }
                    if !ids.is_empty() {
                        *target = Some(ids);
                    }
                }
            }
        }
    }

    let turn_hint = if need_restore_fields && !turn_hint_acc.is_empty() {
        Some(Box::new(turn_hint_acc))
    } else {
        None
    };

    Ok(Some(ScannedLine {
        offset,
        length: line_len,
        uuid: uuid.into_boxed_str(),
        parent_uuid,
        record_type,
        subtype,
        timestamp,
        flags,
        bg_replay_task_id,
        turn_hint,
        branch_parts,
        branch_checkpoint,
        deleted_prompt_ids,
        deleted_agent_launch_ids,
        execution_engine,
    }))
}

// ---------------------------------------------------------------------------
// File scanning (parallel pread on Unix, sequential fallback on non-Unix)
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn scan_range_unix(
    file: &File,
    range_start: u64,
    range_end: u64,
    partition_idx: usize,
    abort_partition: &AtomicUsize,
    expected_session_id: &str,
    max_line_bytes: usize,
    need_restore_fields: bool,
    cancel: &AtomicBool,
) -> Result<Vec<ScannedLine>, ScanAbort> {
    let mut out = Vec::new();
    let mut read_buf = vec![0u8; READ_BUF_BYTES];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset: u64 = range_start;
    let mut pos: u64 = range_start;
    let mut stacks = WorkerStacks::new();

    while pos < range_end {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanAbort::Cancelled);
        }
        if abort_partition.load(Ordering::Relaxed) < partition_idx {
            return Ok(Vec::new());
        }
        let to_read = ((range_end - pos) as usize).min(read_buf.len());
        let n = pread_at_unix(file, pos, &mut read_buf[..to_read]).map_err(|_| ScanAbort::Io)?;
        if n == 0 {
            return Err(ScanAbort::Fallback("short_read"));
        }
        let chunk = &read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_lf) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_lf;
            let seg = &chunk[line_start..line_end];
            let total_len = pending.len().saturating_add(seg.len());
            if total_len > max_line_bytes {
                abort_partition.fetch_min(partition_idx, Ordering::Relaxed);
                return Err(ScanAbort::LineTooLarge(total_len));
            }
            let line_offset = if pending.is_empty() {
                pos + line_start as u64
            } else {
                pending_offset
            };
            let parsed = if pending.is_empty() {
                let no_cr = if seg.last() == Some(&b'\r') {
                    &seg[..seg.len() - 1]
                } else {
                    seg
                };
                parse_select_line(
                    no_cr,
                    line_offset,
                    expected_session_id,
                    need_restore_fields,
                    &mut stacks,
                )
            } else {
                pending.extend_from_slice(seg);
                let slice = if pending.last() == Some(&b'\r') {
                    &pending[..pending.len() - 1]
                } else {
                    &pending[..]
                };
                let res = parse_select_line(
                    slice,
                    line_offset,
                    expected_session_id,
                    need_restore_fields,
                    &mut stacks,
                );
                pending.clear();
                res
            };
            match parsed {
                Ok(Some(rec)) => out.push(rec),
                Ok(None) => {}
                Err(abort) => {
                    abort_partition.fetch_min(partition_idx, Ordering::Relaxed);
                    return Err(abort);
                }
            }
            line_start = line_end + 1;
        }
        if line_start < chunk.len() {
            if pending.is_empty() {
                pending_offset = pos + line_start as u64;
            }
            let tail = &chunk[line_start..];
            let next_len = pending.len().saturating_add(tail.len());
            if next_len > max_line_bytes {
                abort_partition.fetch_min(partition_idx, Ordering::Relaxed);
                return Err(ScanAbort::LineTooLarge(next_len));
            }
            pending.extend_from_slice(tail);
        }
        pos += n as u64;
    }

    if !pending.is_empty() {
        let slice = if pending.last() == Some(&b'\r') {
            &pending[..pending.len() - 1]
        } else {
            &pending[..]
        };
        match parse_select_line(
            slice,
            pending_offset,
            expected_session_id,
            need_restore_fields,
            &mut stacks,
        ) {
            Ok(Some(rec)) => out.push(rec),
            Ok(None) => {}
            Err(abort) => {
                abort_partition.fetch_min(partition_idx, Ordering::Relaxed);
                return Err(abort);
            }
        }
    }

    Ok(out)
}

#[cfg(not(unix))]
fn scan_file_sequential(
    file: &mut File,
    snapshot_size: u64,
    expected_session_id: &str,
    max_line_bytes: usize,
    need_restore_fields: bool,
    cancel: &AtomicBool,
) -> Result<Vec<ScannedLine>, ScanAbort> {
    let mut out = Vec::new();
    let mut read_buf = vec![0u8; READ_BUF_BYTES];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset: u64 = 0;
    let mut pos: u64 = 0;
    let mut stacks = WorkerStacks::new();

    while pos < snapshot_size {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanAbort::Cancelled);
        }
        let to_read = ((snapshot_size - pos) as usize).min(read_buf.len());
        let n = file.read(&mut read_buf[..to_read]).map_err(|_| ScanAbort::Io)?;
        if n == 0 {
            return Err(ScanAbort::Fallback("short_read"));
        }
        let chunk = &read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_lf) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_lf;
            let seg = &chunk[line_start..line_end];
            let total_len = pending.len().saturating_add(seg.len());
            if total_len > max_line_bytes {
                return Err(ScanAbort::LineTooLarge(total_len));
            }
            let line_offset = if pending.is_empty() {
                pos + line_start as u64
            } else {
                pending_offset
            };
            let parsed = if pending.is_empty() {
                let no_cr = if seg.last() == Some(&b'\r') {
                    &seg[..seg.len() - 1]
                } else {
                    seg
                };
                parse_select_line(
                    no_cr,
                    line_offset,
                    expected_session_id,
                    need_restore_fields,
                    &mut stacks,
                )
            } else {
                pending.extend_from_slice(seg);
                let slice = if pending.last() == Some(&b'\r') {
                    &pending[..pending.len() - 1]
                } else {
                    &pending[..]
                };
                let res = parse_select_line(
                    slice,
                    line_offset,
                    expected_session_id,
                    need_restore_fields,
                    &mut stacks,
                );
                pending.clear();
                res
            };
            if let Some(rec) = parsed? {
                out.push(rec);
            }
            line_start = line_end + 1;
        }
        if line_start < chunk.len() {
            if pending.is_empty() {
                pending_offset = pos + line_start as u64;
            }
            let tail = &chunk[line_start..];
            let next_len = pending.len().saturating_add(tail.len());
            if next_len > max_line_bytes {
                return Err(ScanAbort::LineTooLarge(next_len));
            }
            pending.extend_from_slice(tail);
        }
        pos += n as u64;
    }

    if !pending.is_empty() {
        let slice = if pending.last() == Some(&b'\r') {
            &pending[..pending.len() - 1]
        } else {
            &pending[..]
        };
        if let Some(rec) = parse_select_line(
            slice,
            pending_offset,
            expected_session_id,
            need_restore_fields,
            &mut stacks,
        )? {
            out.push(rec);
        }
    }

    Ok(out)
}

fn scan_transcript_lines(
    path: &Path,
    expected_session_id: &str,
    snapshot_size: u64,
    expected_dev: Option<u64>,
    expected_ino: Option<u64>,
    max_line_bytes: usize,
    threads: usize,
    need_turn_hints: bool,
    cancel: &AtomicBool,
) -> Result<Vec<ScannedLine>, ScanAbort> {
    if cancel.load(Ordering::Relaxed) {
        return Err(ScanAbort::Cancelled);
    }
    let (mut file, meta) = match open_regular_nofollow(path) {
        SafeOpen::Opened(file, meta) => (file, meta),
        SafeOpen::Skip | SafeOpen::Fallback => return Err(ScanAbort::Fallback("open")),
    };
    if meta.len() < snapshot_size {
        return Err(ScanAbort::Fallback("changed"));
    }
    let (dev_before, ino_before) = file_dev_ino(&meta);
    if let (Some(ed), Some(ad)) = (expected_dev, dev_before) {
        if ed != ad {
            return Err(ScanAbort::Fallback("changed"));
        }
    }
    if let (Some(ei), Some(ai)) = (expected_ino, ino_before) {
        if ei != ai {
            return Err(ScanAbort::Fallback("changed"));
        }
    }

    if snapshot_size == 0 {
        return Ok(Vec::new());
    }

    let lines = {
        #[cfg(unix)]
        {
            let _ = &mut file;
            let worker_count = if snapshot_size >= PARALLEL_THRESHOLD_BYTES && threads > 1 {
                threads.min(16)
            } else {
                1
            };
            if worker_count == 1 {
                let abort_partition = AtomicUsize::new(usize::MAX);
                scan_range_unix(
                    &file,
                    0,
                    snapshot_size,
                    0,
                    &abort_partition,
                    expected_session_id,
                    max_line_bytes,
                    need_turn_hints,
                    cancel,
                )?
            } else {
                let mut boundaries: Vec<u64> = Vec::with_capacity(worker_count + 1);
                boundaries.push(0);
                let step = snapshot_size / worker_count as u64;
                for w in 1..worker_count {
                    let probe = (w as u64) * step;
                    let prev = *boundaries.last().unwrap();
                    if probe <= prev {
                        continue;
                    }
                    match find_next_newline_at(&file, probe, snapshot_size)
                        .map_err(|_| ScanAbort::Io)?
                    {
                        Some(next_start) if next_start < snapshot_size && next_start > prev => {
                            boundaries.push(next_start);
                        }
                        _ => break,
                    }
                }
                boundaries.push(snapshot_size);

                let num_parts = boundaries.len() - 1;
                let abort_partition = AtomicUsize::new(usize::MAX);
                let part_results: Vec<Mutex<Option<Result<Vec<ScannedLine>, ScanAbort>>>> =
                    (0..num_parts).map(|_| Mutex::new(None)).collect();
                let next_part = AtomicUsize::new(0);

                parallel_workers(num_parts, || loop {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let p = next_part.fetch_add(1, Ordering::Relaxed);
                    if p >= num_parts {
                        break;
                    }
                    let res = scan_range_unix(
                        &file,
                        boundaries[p],
                        boundaries[p + 1],
                        p,
                        &abort_partition,
                        expected_session_id,
                        max_line_bytes,
                        need_turn_hints,
                        cancel,
                    );
                    *part_results[p].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                });

                if cancel.load(Ordering::Relaxed) {
                    return Err(ScanAbort::Cancelled);
                }

                let mut merged = Vec::new();
                for slot in part_results {
                    let res = slot
                        .into_inner()
                        .unwrap_or_else(|e| e.into_inner())
                        .unwrap_or(Err(ScanAbort::Fallback("thread_panic")));
                    match res {
                        Ok(mut chunk) => merged.append(&mut chunk),
                        Err(e) => return Err(e),
                    }
                }
                merged
            }
        }
        #[cfg(not(unix))]
        {
            let _ = threads;
            scan_file_sequential(
                &mut file,
                snapshot_size,
                expected_session_id,
                max_line_bytes,
                need_turn_hints,
                cancel,
            )?
        }
    };

    // Re-verify opened handle identity and length did not shrink beneath us.
    let meta_after = file.metadata().map_err(|_| ScanAbort::Io)?;
    if meta_after.len() < snapshot_size {
        return Err(ScanAbort::Fallback("changed"));
    }
    let (dev_after, ino_after) = file_dev_ino(&meta_after);
    if dev_after != dev_before || ino_after != ino_before {
        return Err(ScanAbort::Fallback("changed"));
    }

    Ok(lines)
}

// ---------------------------------------------------------------------------
// Index assembly, active chain walk, side artifacts, branch points, paging
// ---------------------------------------------------------------------------

enum BuildOutcome {
    Ok(BuiltIndex),
    Empty,
    Fallback(&'static str),
}

fn build_index(lines: Vec<ScannedLine>) -> BuildOutcome {
    if lines.is_empty() {
        return BuildOutcome::Empty;
    }

    let mut entries: Vec<UuidEntry> = Vec::with_capacity(lines.len());
    let mut uuid_to_idx: HashMap<Box<str>, usize> = HashMap::with_capacity(lines.len());
    let mut physical: Vec<PhysicalRef> = Vec::with_capacity(lines.len());

    let mut first_record_idx: Option<usize> = None;
    let mut first_record_timestamp: Option<Box<str>> = None;
    let mut raw_start_time: Option<Box<str>> = None;
    let mut leaf_idx: Option<usize> = None;

    let mut deleted_prompt_ids: Vec<Box<str>> = Vec::new();
    let mut deleted_prompt_seen: HashSet<Box<str>> = HashSet::new();
    let mut deleted_agent_launch_ids: Vec<Box<str>> = Vec::new();
    let mut deleted_agent_seen: HashSet<Box<str>> = HashSet::new();

    let mut exec_engine: Option<ExecutionEngineKind> = None;
    let mut exec_reason: Option<&'static str> = None;

    for line in lines {
        if let Some(ee) = line.execution_engine {
            match ee {
                ExecutionEngineRecord::Invalid => {
                    exec_reason.get_or_insert("invalid owner record");
                }
                ExecutionEngineRecord::Valid(kind) => {
                    if let Some(prev) = exec_engine {
                        if prev != kind {
                            exec_reason.get_or_insert("conflicting owners");
                        }
                    }
                    exec_engine = Some(kind);
                }
            }
        }

        if let Some(ids) = line.deleted_prompt_ids {
            for id in ids {
                if deleted_prompt_seen.insert(id.clone()) {
                    deleted_prompt_ids.push(id);
                }
            }
        }
        if let Some(ids) = line.deleted_agent_launch_ids {
            for id in ids {
                if deleted_agent_seen.insert(id.clone()) {
                    deleted_agent_launch_ids.push(id);
                }
            }
        }

        let is_conv = (line.flags & FLAG_IS_CONVERSATION) != 0;
        let is_artifact = line.subtype.is_artifact(line.record_type);
        let artifact_parent = if is_artifact {
            line.parent_uuid.clone()
        } else {
            None
        };

        let entry_idx = if let Some(&idx) = uuid_to_idx.get(line.uuid.as_ref()) {
            let entry = &mut entries[idx];
            // If duplicate UUID fragments ever disagree on type/subtype, fail
            // closed to TS so fragment-projection semantics cannot diverge.
            if entry.record_type != line.record_type || entry.subtype != line.subtype {
                return BuildOutcome::Fallback("duplicate_uuid_type_mismatch");
            }
            entry.segments.push((line.offset, line.length));
            entry.byte_length = entry.byte_length.saturating_add(line.length);
            if (line.flags & FLAG_UI_TELEMETRY_CANDIDATE) != 0 {
                entry.flags |= FLAG_UI_TELEMETRY_CANDIDATE;
            }
            if entry.record_type == RecordType::Assistant
                && (line.flags & FLAG_HAS_USAGE_METADATA) != 0
            {
                if (line.flags & FLAG_USAGE_HAS_TOKEN_COUNT) != 0 {
                    entry.flags |= FLAG_RESUME_TOKEN_CANDIDATE;
                } else {
                    entry.flags &= !FLAG_RESUME_TOKEN_CANDIDATE;
                }
            }
            if (line.flags & FLAG_COUNTS_AS_USER_PROMPT) != 0 {
                let th = entry
                    .turn_hint
                    .get_or_insert_with(|| Box::new(TurnHint::default()));
                th.counts_as_user_prompt = true;
            }
            if is_conv {
                if let Some(mut bp) = line.branch_parts {
                    entry.branch_parts.append(&mut bp);
                }
            }
            idx
        } else {
            let idx = entries.len();
            uuid_to_idx.insert(line.uuid.clone(), idx);
            entries.push(UuidEntry {
                uuid: line.uuid,
                parent_uuid: line.parent_uuid,
                record_type: line.record_type,
                subtype: line.subtype,
                flags: line.flags,
                byte_length: line.length,
                segments: vec![(line.offset, line.length)],
                bg_replay_task_id: line.bg_replay_task_id,
                turn_hint: line.turn_hint,
                branch_parts: if is_conv {
                    line.branch_parts.unwrap_or_default()
                } else {
                    Vec::new()
                },
                branch_checkpoint: if is_conv {
                    line.branch_checkpoint
                } else {
                    None
                },
            });
            idx
        };

        if first_record_idx.is_none() {
            first_record_idx = Some(entry_idx);
            first_record_timestamp = line.timestamp.clone();
        }
        if is_conv {
            if raw_start_time.is_none() {
                if let Some(ts) = line.timestamp {
                    raw_start_time = Some(ts);
                }
            }
            leaf_idx = Some(entry_idx);
        }

        physical.push(PhysicalRef {
            entry_idx,
            record_type: line.record_type,
            subtype: line.subtype,
            artifact_parent_uuid: artifact_parent,
        });
    }

    let (Some(first_idx), Some(leaf)) = (first_record_idx, leaf_idx) else {
        return BuildOutcome::Empty;
    };

    // Walk active UUID chain from `leaf` upward (`walkTranscriptUuidChain`).
    let mut visited: Vec<bool> = vec![false; entries.len()];
    let mut rev_chain: Vec<usize> = Vec::new();
    let mut gaps: Vec<HistoryGap> = Vec::new();
    let mut cur_idx = Some(leaf);
    while let Some(idx) = cur_idx {
        if visited[idx] {
            break;
        }
        let entry = &entries[idx];
        if (entry.flags & FLAG_IS_CONVERSATION) == 0 {
            break;
        }
        visited[idx] = true;
        rev_chain.push(idx);
        match entry.parent_uuid.as_deref() {
            None | Some("") => {
                cur_idx = None;
            }
            Some(parent_str) => match uuid_to_idx.get(parent_str).copied() {
                Some(p_idx) if (entries[p_idx].flags & FLAG_IS_CONVERSATION) != 0 => {
                    cur_idx = Some(p_idx);
                }
                _ => {
                    gaps.push(HistoryGap {
                        child_uuid: entry.uuid.clone(),
                        missing_parent_uuid: parent_str.into(),
                    });
                    cur_idx = None;
                }
            },
        }
    }
    rev_chain.reverse();
    let runtime_indices = rev_chain;

    let source_boundary = runtime_indices
        .iter()
        .position(|&idx| (entries[idx].flags & FLAG_SIDE_TASK_SOURCE) != 0);
    let replay_indices: Vec<usize> = match source_boundary {
        Some(pos) => runtime_indices[pos..]
            .iter()
            .copied()
            .filter(|&idx| (entries[idx].flags & FLAG_INHERITED) == 0)
            .collect(),
        None => runtime_indices.clone(),
    };

    BuildOutcome::Ok(BuiltIndex {
        first_record_idx: first_idx,
        first_record_timestamp,
        raw_start_time,
        leaf_idx: leaf,
        entries,
        uuid_to_idx,
        physical,
        runtime_indices,
        replay_indices,
        gaps,
        deleted_prompt_ids,
        deleted_agent_launch_ids,
        exec_engine,
        exec_reason,
    })
}

// Mirrors `selectApiHistoryRecordUuids` in `session-api-history.ts`.
fn select_api_history(idx: &BuiltIndex) -> (Vec<bool>, isize) {
    let mut compression_pos: isize = -1;
    for (pos, &e_idx) in idx.runtime_indices.iter().enumerate() {
        if (idx.entries[e_idx].flags & FLAG_COMPRESSION_CANDIDATE) != 0 {
            compression_pos = pos as isize;
        }
    }
    let mut model_mask = vec![false; idx.entries.len()];
    let mut pending_before: HashMap<&str, usize> = HashMap::new();
    for (pos, &e_idx) in idx.runtime_indices.iter().enumerate() {
        let entry = &idx.entries[e_idx];
        if (pos as isize) < compression_pos {
            if let Some(task_id) = entry.bg_replay_task_id.as_deref() {
                if entry.subtype == Subtype::BackgroundNotificationDelivery {
                    pending_before.remove(task_id);
                } else {
                    pending_before.insert(task_id, e_idx);
                }
            }
        }
        let is_model_sys = matches!(
            entry.subtype,
            Subtype::Microcompaction
                | Subtype::MemoryCatalogSnapshot
                | Subtype::PermissionContextSnapshot
                | Subtype::GoalTurnEnd
                | Subtype::BackgroundNotificationDelivery
                | Subtype::SlashCommand
        );
        if (pos as isize) == compression_pos
            || ((entry.record_type != RecordType::System || is_model_sys)
                && (compression_pos < 0 || (pos as isize) > compression_pos))
        {
            model_mask[e_idx] = true;
        }
    }
    for &e_idx in pending_before.values() {
        model_mask[e_idx] = true;
    }
    (model_mask, compression_pos)
}

// Mirrors `selectActiveSideArtifactRecordUuids` in `utils/transcript-records.ts`.
fn select_active_side_artifacts(idx: &BuiltIndex) -> Vec<usize> {
    let mut active_mask = vec![false; idx.entries.len()];
    for &e_idx in &idx.runtime_indices {
        active_mask[e_idx] = true;
    }

    let has_non_system = idx
        .physical
        .iter()
        .any(|p| p.record_type != RecordType::System);
    if !has_non_system {
        return idx
            .physical
            .iter()
            .filter(|p| p.subtype.is_artifact(p.record_type))
            .map(|p| p.entry_idx)
            .collect();
    }

    let first_active_entry = idx.runtime_indices.first().copied();
    let first_active_pos: isize = match first_active_entry {
        None => -1,
        Some(target) => idx
            .physical
            .iter()
            .position(|p| p.entry_idx == target)
            .map(|p| p as isize)
            .unwrap_or(-1),
    };

    let n = idx.physical.len();
    let mut next_active: Vec<Option<usize>> = vec![None; n];
    let mut has_next_blocking: Vec<bool> = vec![false; n];
    let mut cur_next_active: Option<usize> = None;
    let mut cur_blocking = false;
    for i in (0..n).rev() {
        next_active[i] = cur_next_active;
        has_next_blocking[i] = cur_blocking;
        let p = &idx.physical[i];
        if active_mask[p.entry_idx] {
            cur_next_active = Some(p.entry_idx);
            cur_blocking = false;
        } else if !p.subtype.is_artifact(p.record_type)
            && !(p.record_type == RecordType::System
                && matches!(
                    p.subtype,
                    Subtype::CustomTitle
                        | Subtype::SessionSourcesSnapshot
                        | Subtype::GeneratedUiState
                ))
        {
            cur_blocking = true;
        }
    }

    let mut selected: Vec<usize> = Vec::new();
    let mut included_side_artifacts: HashSet<&str> = HashSet::new();
    let mut prev_active: Option<usize> = None;
    for i in 0..n {
        let p = &idx.physical[i];
        if active_mask[p.entry_idx] {
            prev_active = Some(p.entry_idx);
            continue;
        }
        if !p.subtype.is_artifact(p.record_type) {
            continue;
        }
        let is_in_active_segment = !has_next_blocking[i]
            && match next_active[i] {
                Some(na) => active_mask[na],
                None => prev_active.map(|pa| active_mask[pa]).unwrap_or(false),
            };
        let parent = p.artifact_parent_uuid.as_deref();
        let prev_active_uuid = prev_active.map(|pa| idx.entries[pa].uuid.as_ref());
        if let Some(parent_str) = parent {
            let parent_is_active = idx
                .uuid_to_idx
                .get(parent_str)
                .map(|&pi| active_mask[pi])
                .unwrap_or(false);
            let parent_is_included = included_side_artifacts.contains(parent_str);
            if (parent_is_active || parent_is_included)
                && is_in_active_segment
                && (prev_active_uuid == Some(parent_str) || parent_is_included)
            {
                selected.push(p.entry_idx);
                included_side_artifacts.insert(idx.entries[p.entry_idx].uuid.as_ref());
            }
        } else if (i as isize) < first_active_pos && is_in_active_segment {
            selected.push(p.entry_idx);
            included_side_artifacts.insert(idx.entries[p.entry_idx].uuid.as_ref());
        }
    }

    selected
}

// ---------------------------------------------------------------------------
// Branch points resolution (exact parity with `branch-points.ts`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct PendingToolCall<'a> {
    id: Option<&'a str>,
    name: Option<&'a str>,
    carried_from_prefix: bool,
}

fn unique_name_match(pending: &[PendingToolCall<'_>], matching: &[usize]) -> Option<usize> {
    if matching.len() == 1 {
        return Some(matching[0]);
    }
    let mut found: Option<usize> = None;
    for &idx in matching {
        if !pending[idx].carried_from_prefix {
            if found.is_some() {
                return None;
            }
            found = Some(idx);
        }
    }
    found
}

fn close_tool_call(pending: &mut Vec<PendingToolCall<'_>>, resp: &BranchToolCallId) -> bool {
    let mut matched: Option<usize> = None;
    if let Some(resp_id) = resp.id.as_deref() {
        matched = pending.iter().position(|c| c.id == Some(resp_id));
        if matched.is_none() {
            if let Some(resp_name) = resp.name.as_deref() {
                let candidates: Vec<usize> = pending
                    .iter()
                    .enumerate()
                    .filter_map(|(i, c)| {
                        if c.id.is_none() && c.name == Some(resp_name) {
                            Some(i)
                        } else {
                            None
                        }
                    })
                    .collect();
                matched = unique_name_match(pending, &candidates);
            }
        }
    } else if let Some(resp_name) = resp.name.as_deref() {
        let candidates: Vec<usize> = pending
            .iter()
            .enumerate()
            .filter_map(|(i, c)| {
                if c.name == Some(resp_name) {
                    Some(i)
                } else {
                    None
                }
            })
            .collect();
        matched = unique_name_match(pending, &candidates);
    }
    let Some(idx) = matched else {
        return false;
    };
    pending.remove(idx);
    true
}

fn resolve_branch_points(idx: &BuiltIndex) -> HashMap<usize, usize> {
    let chain = &idx.replay_indices;
    let has_any_cp = chain
        .iter()
        .any(|&e_idx| idx.entries[e_idx].branch_checkpoint.is_some());
    if !has_any_cp {
        return HashMap::new();
    }

    let mut pos_by_uuid: HashMap<&str, usize> = HashMap::with_capacity(chain.len());
    for (pos, &e_idx) in chain.iter().enumerate() {
        let u = idx.entries[e_idx].uuid.as_ref();
        if u.is_empty() || pos_by_uuid.insert(u, pos).is_some() {
            return HashMap::new();
        }
    }

    struct CpItem<'a> {
        cp_entry_idx: usize,
        cp_pos: usize,
        start_pos: isize,
        payload: &'a BranchCheckpointPayload,
    }

    let mut checkpoints: Vec<CpItem<'_>> = Vec::new();
    let mut boundary_positions: HashSet<usize> = HashSet::new();
    for (pos, &e_idx) in chain.iter().enumerate() {
        let entry = &idx.entries[e_idx];
        if entry.record_type != RecordType::System || entry.subtype != Subtype::BranchCheckpoint {
            continue;
        }
        let Some(parent_uuid) = entry.parent_uuid.as_deref() else {
            continue;
        };
        if pos == 0 || idx.entries[chain[pos - 1]].uuid.as_ref() != parent_uuid {
            continue;
        }
        let Some(payload) = entry.branch_checkpoint.as_deref() else {
            continue;
        };
        let start_pos: isize = match payload.start_exclusive_record_uuid.as_deref() {
            None => -1,
            Some(s_uuid) => match pos_by_uuid.get(s_uuid).copied() {
                Some(p) if (p as isize) < (pos as isize) - 1 => p as isize,
                _ => continue,
            },
        };
        if start_pos >= 0 {
            boundary_positions.insert(start_pos as usize);
        }
        checkpoints.push(CpItem {
            cp_entry_idx: e_idx,
            cp_pos: pos,
            start_pos,
            payload,
        });
    }

    if checkpoints.is_empty() {
        return HashMap::new();
    }

    let mut pending_at_boundary: HashMap<usize, Vec<PendingToolCall<'_>>> = HashMap::new();
    let mut pending: Vec<PendingToolCall<'_>> = Vec::new();
    for (pos, &e_idx) in chain.iter().enumerate() {
        let entry = &idx.entries[e_idx];
        for part in &entry.branch_parts {
            match part {
                BranchPart::Call(c) => pending.push(PendingToolCall {
                    id: c.id.as_deref(),
                    name: c.name.as_deref(),
                    carried_from_prefix: false,
                }),
                BranchPart::Response(r) => {
                    close_tool_call(&mut pending, r);
                }
                BranchPart::VisibleText => {}
            }
        }
        if boundary_positions.contains(&pos) {
            pending_at_boundary.insert(pos, pending.clone());
        }
    }

    // assistant_entry_idx -> checkpoint_entry_idx (None = invalidated by duplicate)
    let mut by_assistant: HashMap<usize, Option<usize>> = HashMap::new();
    for cp in checkpoints {
        let end_pos = cp.cp_pos - 1;
        let mut range_pending: Vec<PendingToolCall<'_>> = if cp.start_pos < 0 {
            Vec::new()
        } else {
            pending_at_boundary
                .get(&(cp.start_pos as usize))
                .map(|v| {
                    v.iter()
                        .map(|c| PendingToolCall {
                            id: c.id,
                            name: c.name,
                            carried_from_prefix: true,
                        })
                        .collect()
                })
                .unwrap_or_default()
        };

        let mut last_tool_result_pos: isize = cp.start_pos;
        let mut failed = false;
        let scan_start = (cp.start_pos + 1) as usize;
        for pos in scan_start..=end_pos {
            let entry = &idx.entries[chain[pos]];
            let mut has_resp = false;
            for part in &entry.branch_parts {
                match part {
                    BranchPart::Call(c) => range_pending.push(PendingToolCall {
                        id: c.id.as_deref(),
                        name: c.name.as_deref(),
                        carried_from_prefix: false,
                    }),
                    BranchPart::Response(r) => {
                        has_resp = true;
                        if !close_tool_call(&mut range_pending, r) {
                            failed = true;
                            break;
                        }
                    }
                    BranchPart::VisibleText => {}
                }
            }
            if failed {
                break;
            }
            if (entry.record_type == RecordType::ToolResult
                && !entry
                    .subtype
                    .is_internal_code_mode_tool_result(entry.record_type))
                || has_resp
            {
                last_tool_result_pos = pos as isize;
            }
        }
        if failed || range_pending.iter().any(|c| !c.carried_from_prefix) {
            continue;
        }

        let mut assistant_entry_idx: Option<usize> = None;
        let mut ambiguous = false;
        let asst_start = (last_tool_result_pos + 1) as usize;
        for pos in asst_start..=end_pos {
            let e_idx = chain[pos];
            let entry = &idx.entries[e_idx];
            if entry.record_type != RecordType::Assistant {
                continue;
            }
            let has_calls = entry
                .branch_parts
                .iter()
                .any(|p| matches!(p, BranchPart::Call(_)));
            let has_visible = entry
                .branch_parts
                .iter()
                .any(|p| matches!(p, BranchPart::VisibleText));
            if has_calls || !has_visible {
                continue;
            }
            if assistant_entry_idx.is_some() {
                ambiguous = true;
                break;
            }
            assistant_entry_idx = Some(e_idx);
        }
        let Some(asst_idx) = assistant_entry_idx else {
            continue;
        };
        if ambiguous || idx.entries[asst_idx].uuid.as_ref() != cp.payload.assistant_record_uuid.as_ref() {
            continue;
        }
        match by_assistant.get_mut(&asst_idx) {
            Some(slot) => {
                *slot = None;
            }
            None => {
                by_assistant.insert(asst_idx, Some(cp.cp_entry_idx));
            }
        }
    }

    by_assistant
        .into_iter()
        .filter_map(|(k, v)| v.map(|cp| (k, cp)))
        .collect()
}

// ---------------------------------------------------------------------------
// Page selection (exact parity with `session-transcript-reader.ts`)
// ---------------------------------------------------------------------------

#[inline]
fn is_replay_turn_start(entries: &[UuidEntry], e_idx: usize) -> bool {
    let e = &entries[e_idx];
    e.subtype.is_replay_turn_start(e.record_type)
}

#[inline]
fn is_replay_page_start(entries: &[UuidEntry], e_idx: usize) -> bool {
    let e = &entries[e_idx];
    e.subtype.is_replay_page_start(e.record_type)
}

fn find_boundary_at_or_before<F>(
    replay: &[usize],
    from: usize,
    floor: isize,
    mut is_boundary: F,
) -> isize
where
    F: FnMut(usize) -> bool,
{
    let mut candidate = from as isize;
    while candidate > floor && !is_boundary(replay[candidate as usize]) {
        candidate -= 1;
    }
    candidate
}

fn page_bytes_fit(
    entries: &[UuidEntry],
    replay: &[usize],
    start: usize,
    end: usize,
    budget: usize,
) -> bool {
    let mut total: usize = 0;
    for &e_idx in &replay[start..end] {
        total = total.saturating_add(entries[e_idx].byte_length);
        if total > budget {
            return false;
        }
    }
    true
}

fn selection_orphans_tool_result(
    entries: &[UuidEntry],
    replay: &[usize],
    start: usize,
    end: usize,
) -> bool {
    for i in start..end {
        if entries[replay[i]].record_type != RecordType::ToolResult {
            continue;
        }
        let mut owner = i;
        while owner > start {
            owner -= 1;
            if is_replay_page_start(entries, replay[owner]) {
                return false;
            }
        }
        return true;
    }
    false
}

fn select_forward_page(
    entries: &[UuidEntry],
    replay: &[usize],
    position: usize,
    limit: usize,
    max_bytes: Option<usize>,
) -> Vec<usize> {
    let end = replay.len().min(position.saturating_add(limit));
    let slice = &replay[position..end];
    let Some(budget) = max_bytes else {
        return slice.to_vec();
    };
    let mut selected = Vec::with_capacity(slice.len());
    let mut selected_bytes: usize = 0;
    for &e_idx in slice {
        let bytes = entries[e_idx].byte_length;
        if !selected.is_empty() && selected_bytes.saturating_add(bytes) > budget {
            break;
        }
        selected.push(e_idx);
        selected_bytes = selected_bytes.saturating_add(bytes);
    }
    selected
}

fn select_anchored_page(
    entries: &[UuidEntry],
    replay: &[usize],
    target_position: usize,
    limit: usize,
    max_bytes: Option<usize>,
    expanded_page_bytes: usize,
) -> (Vec<usize>, usize) {
    let base = select_forward_page(entries, replay, target_position, limit, max_bytes);
    let floor = target_position.saturating_sub(limit);
    let candidate = find_boundary_at_or_before(replay, target_position, floor as isize, |e| {
        is_replay_page_start(entries, e)
    }) as usize;
    if candidate == target_position || !is_replay_page_start(entries, replay[candidate]) {
        return (base, target_position);
    }
    let expanded_len = (target_position - candidate) + base.len();
    let expansion_budget = match max_bytes {
        None => expanded_page_bytes,
        Some(mb) => mb.saturating_mul(2).min(expanded_page_bytes),
    };
    if page_bytes_fit(
        entries,
        replay,
        candidate,
        candidate + expanded_len,
        expansion_budget,
    ) {
        let mut expanded = Vec::with_capacity(expanded_len);
        expanded.extend_from_slice(&replay[candidate..target_position]);
        expanded.extend_from_slice(&base);
        (expanded, candidate)
    } else {
        (base, target_position)
    }
}

fn select_backward_page(
    entries: &[UuidEntry],
    replay: &[usize],
    position: usize,
    limit: usize,
    max_bytes: Option<usize>,
    expanded_page_bytes: usize,
) -> (Vec<usize>, usize) {
    if position == 0 {
        return (Vec::new(), 0);
    }
    let expansion_budget = match max_bytes {
        None => expanded_page_bytes,
        Some(mb) => mb.saturating_mul(2).min(expanded_page_bytes),
    };

    let mut start = position.saturating_sub(limit);
    for i in start..position {
        if is_replay_turn_start(entries, replay[i]) {
            start = i;
            break;
        }
    }
    let expansion_floor = position.saturating_sub(limit.saturating_mul(2));
    let expanded_start =
        find_boundary_at_or_before(replay, start, expansion_floor as isize, |e| {
            is_replay_turn_start(entries, e)
        }) as usize;
    if is_replay_turn_start(entries, replay[expanded_start]) {
        start = expanded_start;
    }

    let mut selected_start = position;
    let mut selected_bytes: usize = 0;
    for i in (start..position).rev() {
        let bytes = entries[replay[i]].byte_length;
        if selected_start < position {
            if let Some(mb) = max_bytes {
                if selected_bytes.saturating_add(bytes) > mb {
                    break;
                }
            }
        }
        selected_start = i;
        selected_bytes = selected_bytes.saturating_add(bytes);
    }

    let mut aligned = false;
    for i in selected_start..position {
        if is_replay_turn_start(entries, replay[i]) {
            selected_start = i;
            aligned = true;
            break;
        }
    }
    if aligned && selected_start > 0 {
        let prev_turn = find_boundary_at_or_before(replay, selected_start - 1, -1, |e| {
            is_replay_turn_start(entries, e)
        });
        if prev_turn < 0
            && expansion_floor == 0
            && page_bytes_fit(entries, replay, 0, position, expansion_budget)
        {
            selected_start = 0;
        }
    } else if !aligned {
        let candidate =
            find_boundary_at_or_before(replay, selected_start, expansion_floor as isize, |e| {
                is_replay_turn_start(entries, e)
            }) as usize;
        if is_replay_turn_start(entries, replay[candidate])
            && page_bytes_fit(entries, replay, candidate, position, expansion_budget)
        {
            selected_start = candidate;
        }
    }

    if selected_start > 0 && selection_orphans_tool_result(entries, replay, selected_start, position)
    {
        let pair_floor = selected_start.saturating_sub(limit);
        let pair_start =
            find_boundary_at_or_before(replay, selected_start, pair_floor as isize, |e| {
                is_replay_page_start(entries, e)
            }) as usize;
        if is_replay_page_start(entries, replay[pair_start])
            && page_bytes_fit(
                entries,
                replay,
                pair_start + 1,
                selected_start,
                expansion_budget,
            )
        {
            selected_start = pair_start;
        }
    }

    (replay[selected_start..position].to_vec(), selected_start)
}

fn find_goal_state_before(entries: &[UuidEntry], replay: &[usize], position: usize) -> Option<usize> {
    let mut best: Option<usize> = None;
    for &e_idx in &replay[..position] {
        let e = &entries[e_idx];
        if e.record_type == RecordType::System && e.subtype == Subtype::GoalState {
            best = Some(e_idx);
        }
    }
    best
}

// ---------------------------------------------------------------------------
// JSON output writers
// ---------------------------------------------------------------------------

fn write_status_fallback<W: Write>(w: &mut W, reason: &str) -> io::Result<()> {
    write!(w, "{{\"version\":1,\"status\":\"fallback\",\"reason\":")?;
    write_json_str(w, reason)?;
    writeln!(w, "}}")
}

fn write_status_simple<W: Write>(w: &mut W, status: &str) -> io::Result<()> {
    write!(w, "{{\"version\":1,\"status\":")?;
    write_json_str(w, status)?;
    writeln!(w, "}}")
}

fn write_status_too_large<W: Write>(
    w: &mut W,
    status: &str,
    measured_bytes: usize,
) -> io::Result<()> {
    write!(w, "{{\"version\":1,\"status\":")?;
    write_json_str(w, status)?;
    writeln!(w, ",\"measuredBytes\":{}}}", measured_bytes)
}

fn write_uuid_list<W: Write>(w: &mut W, entries: &[UuidEntry], list: &[usize]) -> io::Result<()> {
    w.write_all(b"[")?;
    for (i, &e_idx) in list.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_json_str(w, &entries[e_idx].uuid)?;
    }
    w.write_all(b"]")
}

fn write_gaps<W: Write>(w: &mut W, gaps: &[HistoryGap]) -> io::Result<()> {
    w.write_all(b"[")?;
    for (i, g) in gaps.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        w.write_all(b"{\"childUuid\":")?;
        write_json_str(w, &g.child_uuid)?;
        w.write_all(b",\"missingParentUuid\":")?;
        write_json_str(w, &g.missing_parent_uuid)?;
        w.write_all(b"}")?;
    }
    w.write_all(b"]")
}

fn write_segments_entry<W: Write>(w: &mut W, entry: &UuidEntry) -> io::Result<()> {
    w.write_all(b"[")?;
    write_json_str(w, &entry.uuid)?;
    w.write_all(b",[")?;
    for (i, &(off, len)) in entry.segments.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write!(w, "[{},{}]", off, len)?;
    }
    w.write_all(b"]]")
}

fn write_branch_points_for<W: Write>(
    w: &mut W,
    entries: &[UuidEntry],
    bp_map: &HashMap<usize, usize>,
    target_indices: &[usize],
) -> io::Result<()> {
    w.write_all(b"[")?;
    let mut first = true;
    for &e_idx in target_indices {
        if let Some(&cp_idx) = bp_map.get(&e_idx) {
            if !first {
                w.write_all(b",")?;
            }
            first = false;
            w.write_all(b"[")?;
            write_json_str(w, &entries[e_idx].uuid)?;
            w.write_all(b",")?;
            write_json_str(w, &entries[cp_idx].uuid)?;
            w.write_all(b"]")?;
        }
    }
    w.write_all(b"]")
}

const ROLE_MODEL: u16 = 1 << 0;
const ROLE_SESSION_MODEL: u16 = 1 << 1;
const ROLE_SESSION_APPROVAL_MODE: u16 = 1 << 2;
const ROLE_SESSION_WORKFLOW_MODE: u16 = 1 << 3;
const ROLE_UI_TELEMETRY: u16 = 1 << 4;
const ROLE_FILE_HISTORY: u16 = 1 << 5;
const ROLE_REPLAY: u16 = 1 << 6;
const ROLE_META: u16 = 1 << 7;

struct FoldedTurnState<'a> {
    initial_turn: u64,
    turn_parent_uuids: Vec<Option<&'a str>>,
    turn_prompt_ids: Vec<Option<&'a str>>,
    turn_daemon_prompt_ids: Vec<Option<&'a str>>,
    background_notification_task_ids: Vec<&'a str>,
}

// Mirrors `SessionTurnStateAccumulator` in `session-turn-state.ts`.
fn fold_turn_state<'a>(idx: &'a BuiltIndex) -> FoldedTurnState<'a> {
    let mut max_prompt_turn: u64 = 0;
    let mut user_message_count: u64 = 0;
    let mut turn_parent_uuids: Vec<Option<&'a str>> = Vec::new();
    let mut turn_prompt_ids: Vec<Option<&'a str>> = Vec::new();
    let mut turn_daemon_prompt_ids: Vec<Option<&'a str>> = Vec::new();
    let mut bg_task_ids: Vec<&'a str> = Vec::new();
    let mut bg_task_seen: HashSet<&'a str> = HashSet::new();
    let mut hook_turn_parents: HashMap<&'a str, Option<&'a str>> = HashMap::new();
    let mut recorded_prompt_ids: HashSet<&'a str> = HashSet::new();

    for &e_idx in &idx.runtime_indices {
        let Some(hint) = idx.entries[e_idx].turn_hint.as_deref() else {
            continue;
        };
        if let Some(hpid) = hint.hook_turn_prompt_id.as_deref() {
            if !recorded_prompt_ids.contains(hpid) && !hook_turn_parents.contains_key(hpid) {
                hook_turn_parents.insert(hpid, hint.hook_turn_parent_uuid.as_deref());
            }
        }
        if hint.counts_as_user_prompt {
            user_message_count += 1;
        }
        if let Some(pt) = hint.prompt_turn {
            if pt > max_prompt_turn {
                max_prompt_turn = pt;
            }
        }
        if hint.has_turn_parent {
            let prompt_id = hint.turn_prompt_id.as_deref();
            let resolved_parent = match prompt_id {
                Some(pid) if !pid.is_empty() && hook_turn_parents.contains_key(pid) => {
                    hook_turn_parents.remove(pid).unwrap_or(None)
                }
                _ => hint.turn_parent_uuid.as_deref(),
            };
            turn_parent_uuids.push(resolved_parent);
            if let Some(pid) = prompt_id {
                if !pid.is_empty() {
                    recorded_prompt_ids.insert(pid);
                    hook_turn_parents.remove(pid);
                }
            }
            turn_prompt_ids.push(prompt_id);
            turn_daemon_prompt_ids.push(hint.turn_daemon_prompt_id.as_deref());
        }
        if let Some(bgt) = hint.background_notification_task_id.as_deref() {
            if bg_task_seen.insert(bgt) {
                bg_task_ids.push(bgt);
            }
        }
    }

    FoldedTurnState {
        initial_turn: if max_prompt_turn > 0 {
            max_prompt_turn
        } else {
            user_message_count
        },
        turn_parent_uuids,
        turn_prompt_ids,
        turn_daemon_prompt_ids,
        background_notification_task_ids: bg_task_ids,
    }
}

fn write_opt_str_list<W: Write>(w: &mut W, list: &[Option<&str>]) -> io::Result<()> {
    w.write_all(b"[")?;
    for (i, item) in list.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_opt_json_str(w, *item)?;
    }
    w.write_all(b"]")
}

fn write_str_list<W: Write>(w: &mut W, list: &[&str]) -> io::Result<()> {
    w.write_all(b"[")?;
    for (i, item) in list.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_json_str(w, item)?;
    }
    w.write_all(b"]")
}

// ---------------------------------------------------------------------------
// Subcommand 1: `select-restore`
// ---------------------------------------------------------------------------

pub(crate) fn cmd_select_restore_to_writer<W: Write>(
    path: &Path,
    opts: &SelectRestoreOptions,
    w: &mut W,
) -> io::Result<()> {
    let cancel = AtomicBool::new(false);
    cmd_select_restore_to_writer_with_cancel(path, opts, w, &cancel)
}

pub(crate) fn cmd_select_restore_to_writer_with_cancel<W: Write>(
    path: &Path,
    opts: &SelectRestoreOptions,
    w: &mut W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    let lines = match scan_transcript_lines(
        path,
        &opts.session_id,
        opts.snapshot_size,
        opts.expected_dev,
        opts.expected_ino,
        opts.max_line_bytes,
        opts.threads,
        true,
        cancel,
    ) {
        Ok(l) => l,
        Err(ScanAbort::Fallback(r)) => return write_status_fallback(w, r),
        Err(ScanAbort::LineTooLarge(m)) => return write_status_too_large(w, "line_too_large", m),
        Err(ScanAbort::Io) => return write_status_fallback(w, "io"),
        Err(ScanAbort::Cancelled) => {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "select-restore cancelled",
            ));
        }
    };

    let idx = match build_index(lines) {
        BuildOutcome::Ok(b) => b,
        BuildOutcome::Empty => return write_status_simple(w, "empty"),
        BuildOutcome::Fallback(r) => return write_status_fallback(w, r),
    };

    // Replay selection
    let effective_replay: Vec<usize> = if opts.hide_inherited {
        idx.replay_indices
            .iter()
            .copied()
            .filter(|&e_idx| (idx.entries[e_idx].flags & FLAG_INHERITED) == 0)
            .collect()
    } else {
        idx.replay_indices.clone()
    };

    let replay_sel: Option<(Vec<usize>, bool, usize)> = match opts.replay_kind {
        ReplayKind::None => None,
        ReplayKind::All => {
            let mut total_bytes: usize = 0;
            for &e_idx in &effective_replay {
                total_bytes = total_bytes.saturating_add(idx.entries[e_idx].byte_length);
                if total_bytes > opts.max_all_replay_bytes {
                    return write_status_too_large(w, "replay_too_large", total_bytes);
                }
            }
            Some((effective_replay.clone(), false, 0))
        }
        ReplayKind::Recent => {
            let (selected, next_pos) = select_backward_page(
                &idx.entries,
                &effective_replay,
                effective_replay.len(),
                opts.replay_limit,
                Some(opts.replay_max_bytes),
                opts.expanded_page_bytes,
            );
            Some((selected, next_pos > 0, next_pos))
        }
    };

    let (model_mask, compression_pos) = select_api_history(&idx);

    let last_matching = |pred: &dyn Fn(&UuidEntry) -> bool| -> Option<usize> {
        for &e_idx in idx.runtime_indices.iter().rev() {
            if pred(&idx.entries[e_idx]) {
                return Some(e_idx);
            }
        }
        None
    };

    let token_idx = last_matching(&|e| (e.flags & FLAG_RESUME_TOKEN_CANDIDATE) != 0);
    let attribution_idx = last_matching(&|e| (e.flags & FLAG_ATTRIBUTION_CANDIDATE) != 0);
    let parent_session_idx = last_matching(&|e| {
        e.record_type == RecordType::System && e.subtype == Subtype::ParentSession
    });
    let session_source_idx = last_matching(&|e| {
        e.record_type == RecordType::System && e.subtype == Subtype::SessionSource
    });
    let last_assistant_idx = last_matching(&|e| e.record_type == RecordType::Assistant);

    let mut goal_uuids = Vec::new();
    for &e_idx in &idx.runtime_indices {
        if (idx.entries[e_idx].flags & FLAG_GOAL_RECOVERY_CANDIDATE) != 0 {
            goal_uuids.push(e_idx);
        }
    }

    let replay_goal_uuids: Vec<usize> = if replay_sel.is_some() {
        effective_replay
            .iter()
            .copied()
            .filter(|&e_idx| (idx.entries[e_idx].flags & FLAG_GOAL_RECOVERY_CANDIDATE) != 0)
            .collect()
    } else {
        Vec::new()
    };

    let sources_idx = idx
        .physical
        .iter()
        .rev()
        .find(|p| p.record_type == RecordType::System && p.subtype == Subtype::SessionSourcesSnapshot)
        .map(|p| p.entry_idx);
    let artifact_uuids = select_active_side_artifacts(&idx);

    let mut replay_mask = vec![false; idx.entries.len()];
    if let Some((ref sel, _, _)) = replay_sel {
        for &e_idx in sel {
            replay_mask[e_idx] = true;
        }
    }

    // Selected runtime entries in exact `runtimeUuids` order with role bitmask,
    // avoiding repeating large UUID sets (e.g. ui_telemetry) across JSON keys.
    let mut in_runtime_selected = vec![false; idx.entries.len()];
    let mut runtime_selected: Vec<(usize, u16)> = Vec::new();
    for &e_idx in &idx.runtime_indices {
        let e = &idx.entries[e_idx];
        let mut mask: u16 = 0;
        if model_mask[e_idx] {
            mask |= ROLE_MODEL;
        }
        if e.record_type == RecordType::System {
            match e.subtype {
                Subtype::SessionModel => mask |= ROLE_SESSION_MODEL,
                Subtype::SessionApprovalMode => mask |= ROLE_SESSION_APPROVAL_MODE,
                Subtype::SessionWorkflowMode => mask |= ROLE_SESSION_WORKFLOW_MODE,
                Subtype::FileHistorySnapshot => mask |= ROLE_FILE_HISTORY,
                _ => {}
            }
        }
        if (e.flags & FLAG_UI_TELEMETRY_CANDIDATE) != 0 {
            mask |= ROLE_UI_TELEMETRY;
        }
        if replay_mask[e_idx] {
            mask |= ROLE_REPLAY;
        }
        if Some(e_idx) == token_idx
            || Some(e_idx) == attribution_idx
            || Some(e_idx) == parent_session_idx
            || Some(e_idx) == session_source_idx
            || Some(e_idx) == last_assistant_idx
        {
            mask |= ROLE_META;
        }
        if mask != 0 {
            runtime_selected.push((e_idx, mask));
            in_runtime_selected[e_idx] = true;
        }
    }

    // Extra entries needed by preRead/artifacts/sources that aren't in `runtimeSelected`.
    let mut extra_seen = vec![false; idx.entries.len()];
    let mut extra_entries: Vec<usize> = Vec::new();
    let mut push_extra = |e_idx: usize| {
        if !in_runtime_selected[e_idx] && !extra_seen[e_idx] {
            extra_seen[e_idx] = true;
            extra_entries.push(e_idx);
        }
    };
    push_extra(idx.first_record_idx);
    for &e_idx in &goal_uuids {
        push_extra(e_idx);
    }
    for &e_idx in &artifact_uuids {
        push_extra(e_idx);
    }
    if let Some(s_idx) = sources_idx {
        push_extra(s_idx);
    }

    let bp_map = if replay_sel.is_some() {
        resolve_branch_points(&idx)
    } else {
        HashMap::new()
    };

    let turn_state = fold_turn_state(&idx);

    // Emit compact JSON payload.
    w.write_all(b"{\"version\":1,\"status\":\"ok\",\"firstRecordUuid\":")?;
    write_json_str(w, &idx.entries[idx.first_record_idx].uuid)?;
    w.write_all(b",\"leafUuid\":")?;
    write_json_str(w, &idx.entries[idx.leaf_idx].uuid)?;
    w.write_all(b",\"startTime\":")?;
    write_opt_json_str(w, idx.raw_start_time.as_deref())?;
    w.write_all(b",\"firstRecordTimestamp\":")?;
    write_opt_json_str(w, idx.first_record_timestamp.as_deref())?;
    w.write_all(b",\"gaps\":")?;
    write_gaps(w, &idx.gaps)?;
    write!(
        w,
        ",\"compressionSelected\":{}",
        if compression_pos >= 0 { "true" } else { "false" }
    )?;

    // executionEngine
    w.write_all(b",\"executionEngine\":")?;
    if let Some(reason) = idx.exec_reason {
        w.write_all(b"{\"status\":\"unavailable\",\"reason\":")?;
        write_json_str(w, reason)?;
        w.write_all(b"}")?;
    } else {
        let engine = idx.exec_engine.unwrap_or(ExecutionEngineKind::Legacy);
        write!(
            w,
            "{{\"status\":\"verified\",\"engine\":\"{}\",\"recorded\":{}}}",
            engine.as_str(),
            if idx.exec_engine.is_some() {
                "true"
            } else {
                "false"
            }
        )?;
    }

    // deletedTelemetry
    w.write_all(b",\"deletedTelemetry\":{")?;
    let mut del_first = true;
    if !idx.deleted_prompt_ids.is_empty() {
        del_first = false;
        w.write_all(b"\"deletedTelemetryPromptIds\":[")?;
        for (i, id) in idx.deleted_prompt_ids.iter().enumerate() {
            if i > 0 {
                w.write_all(b",")?;
            }
            write_json_str(w, id)?;
        }
        w.write_all(b"]")?;
    }
    if !idx.deleted_agent_launch_ids.is_empty() {
        if !del_first {
            w.write_all(b",")?;
        }
        w.write_all(b"\"deletedTelemetryAgentLaunchIds\":[")?;
        for (i, id) in idx.deleted_agent_launch_ids.iter().enumerate() {
            if i > 0 {
                w.write_all(b",")?;
            }
            write_json_str(w, id)?;
        }
        w.write_all(b"]")?;
    }
    w.write_all(b"}")?;

    // turnState (folded in Rust, exact parity with `SessionTurnStateAccumulator`)
    write!(w, ",\"turnState\":{{\"initialTurn\":{}", turn_state.initial_turn)?;
    w.write_all(b",\"turnParentUuids\":")?;
    write_opt_str_list(w, &turn_state.turn_parent_uuids)?;
    w.write_all(b",\"turnPromptIds\":")?;
    write_opt_str_list(w, &turn_state.turn_prompt_ids)?;
    w.write_all(b",\"turnDaemonPromptIds\":")?;
    write_opt_str_list(w, &turn_state.turn_daemon_prompt_ids)?;
    w.write_all(b",\"backgroundNotificationTaskIds\":")?;
    write_str_list(w, &turn_state.background_notification_task_ids)?;
    w.write_all(b"}")?;

    // scalar & small list roles
    w.write_all(b",\"roles\":{\"tokenUuid\":")?;
    write_opt_json_str(w, token_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"attributionUuid\":")?;
    write_opt_json_str(w, attribution_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"parentSessionUuid\":")?;
    write_opt_json_str(w, parent_session_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"sessionSourceUuid\":")?;
    write_opt_json_str(w, session_source_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"lastAssistantUuid\":")?;
    write_opt_json_str(w, last_assistant_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"sourcesUuid\":")?;
    write_opt_json_str(w, sources_idx.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"goalUuids\":")?;
    write_uuid_list(w, &idx.entries, &goal_uuids)?;
    w.write_all(b",\"replayGoalUuids\":")?;
    write_uuid_list(w, &idx.entries, &replay_goal_uuids)?;
    w.write_all(b",\"artifactUuids\":")?;
    write_uuid_list(w, &idx.entries, &artifact_uuids)?;

    if let Some((ref sel, has_more, next_pos)) = replay_sel {
        let goal_state_before = find_goal_state_before(&idx.entries, &effective_replay, next_pos);
        w.write_all(b",\"replay\":{\"uuids\":")?;
        write_uuid_list(w, &idx.entries, sel)?;
        write!(
            w,
            ",\"hasMore\":{},\"nextPosition\":{},\"goalStateBeforeUuid\":",
            if has_more { "true" } else { "false" },
            next_pos
        )?;
        write_opt_json_str(w, goal_state_before.map(|i| idx.entries[i].uuid.as_ref()))?;
        w.write_all(b",\"branchPoints\":")?;
        write_branch_points_for(w, &idx.entries, &bp_map, sel)?;
        w.write_all(b"}")?;
    }
    w.write_all(b"}")?;

    // runtimeSelected: [uuid, roleMask, [[offset, len], ...]] in exact runtimeUuids order
    w.write_all(b",\"runtimeSelected\":[")?;
    for (i, &(e_idx, mask)) in runtime_selected.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        let entry = &idx.entries[e_idx];
        w.write_all(b"[")?;
        write_json_str(w, &entry.uuid)?;
        write!(w, ",{},[", mask)?;
        for (j, &(off, len)) in entry.segments.iter().enumerate() {
            if j > 0 {
                w.write_all(b",")?;
            }
            write!(w, "[{},{}]", off, len)?;
        }
        w.write_all(b"]]")?;
    }
    w.write_all(b"]")?;

    // extraSegments: [uuid, [[offset, len], ...]] for needed entries outside runtimeSelected
    w.write_all(b",\"extraSegments\":[")?;
    for (i, &e_idx) in extra_entries.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_segments_entry(w, &idx.entries[e_idx])?;
    }
    w.write_all(b"]")?;

    writeln!(
        w,
        ",\"stats\":{{\"recordCount\":{},\"runtimeCount\":{},\"replayCount\":{}}}}}",
        idx.entries.len(),
        idx.runtime_indices.len(),
        idx.replay_indices.len()
    )
}

// ---------------------------------------------------------------------------
// Subcommand 2: `select-transcript-page`
// ---------------------------------------------------------------------------

pub(crate) fn cmd_select_page_to_writer<W: Write>(
    path: &Path,
    opts: &SelectPageOptions,
    w: &mut W,
) -> io::Result<()> {
    let cancel = AtomicBool::new(false);
    cmd_select_page_to_writer_with_cancel(path, opts, w, &cancel)
}

pub(crate) fn cmd_select_page_to_writer_with_cancel<W: Write>(
    path: &Path,
    opts: &SelectPageOptions,
    w: &mut W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    let lines = match scan_transcript_lines(
        path,
        &opts.session_id,
        opts.snapshot_size,
        opts.expected_dev,
        opts.expected_ino,
        opts.max_line_bytes,
        opts.threads,
        false,
        cancel,
    ) {
        Ok(l) => l,
        Err(ScanAbort::Fallback(r)) => return write_status_fallback(w, r),
        Err(ScanAbort::LineTooLarge(m)) => return write_status_too_large(w, "line_too_large", m),
        Err(ScanAbort::Io) => return write_status_fallback(w, "io"),
        Err(ScanAbort::Cancelled) => {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "select-transcript-page cancelled",
            ));
        }
    };

    let idx = match build_index(lines) {
        BuildOutcome::Ok(b) => b,
        BuildOutcome::Empty => return write_status_simple(w, "empty"),
        BuildOutcome::Fallback(r) => return write_status_fallback(w, r),
    };

    // 1. Frozen leaf check (exact order of `readPage`).
    let actual_leaf = idx.entries[idx.leaf_idx].uuid.as_ref();
    if let Some(ref expected_leaf) = opts.expected_leaf_uuid {
        if expected_leaf.as_str() != actual_leaf {
            return write_status_simple(w, "leaf_changed");
        }
    }

    // 2. Position / anchor resolution (exact order of `readPage`).
    let mut position = match opts.position {
        Some(p) => p,
        None => match opts.direction {
            PageDirection::Backward => idx.replay_indices.len(),
            PageDirection::Forward => 0,
        },
    };
    if let Some(ref before_id) = opts.before_record_id {
        if before_id.is_empty() {
            return write_status_simple(w, "invalid_cursor");
        }
        let Some(&target_idx) = idx.uuid_to_idx.get(before_id.as_str()) else {
            return write_status_simple(w, "invalid_cursor");
        };
        let Some(pos) = idx.replay_indices.iter().position(|&e| e == target_idx) else {
            return write_status_simple(w, "invalid_cursor");
        };
        position = pos;
    }
    let mut at_record_entry: Option<usize> = None;
    if let Some(ref at_id) = opts.at_record_id {
        if at_id.is_empty() {
            return write_status_simple(w, "invalid_turn_anchor");
        }
        let Some(&target_idx) = idx.uuid_to_idx.get(at_id.as_str()) else {
            return write_status_simple(w, "invalid_turn_anchor");
        };
        let Some(pos) = idx.replay_indices.iter().position(|&e| e == target_idx) else {
            return write_status_simple(w, "invalid_turn_anchor");
        };
        position = pos;
        at_record_entry = Some(target_idx);
    }
    if position > idx.replay_indices.len() {
        return write_status_simple(w, "invalid_cursor");
    }

    let (page_indices, page_start_pos, next_pos) = if opts.at_record_id.is_some() {
        let (sel, start_pos) = select_anchored_page(
            &idx.entries,
            &idx.replay_indices,
            position,
            opts.limit,
            opts.max_bytes,
            opts.expanded_page_bytes,
        );
        let next = start_pos + sel.len();
        (sel, start_pos, next)
    } else if opts.direction == PageDirection::Backward {
        let (sel, next) = select_backward_page(
            &idx.entries,
            &idx.replay_indices,
            position,
            opts.limit,
            opts.max_bytes,
            opts.expanded_page_bytes,
        );
        (sel, position, next)
    } else {
        let sel = select_forward_page(
            &idx.entries,
            &idx.replay_indices,
            position,
            opts.limit,
            opts.max_bytes,
        );
        let next = position + sel.len();
        (sel, position, next)
    };

    let has_more = match opts.direction {
        PageDirection::Backward => next_pos > 0,
        PageDirection::Forward => next_pos < idx.replay_indices.len(),
    };

    let goal_state_before = if opts.direction == PageDirection::Backward || opts.at_record_id.is_some() {
        let bound = if opts.at_record_id.is_some() {
            page_start_pos
        } else {
            next_pos
        };
        find_goal_state_before(&idx.entries, &idx.replay_indices, bound)
    } else {
        None
    };

    let bp_map = resolve_branch_points(&idx);

    let mut selected_seg_entries: Vec<usize> = page_indices.clone();
    if let Some(gs) = goal_state_before {
        if !selected_seg_entries.contains(&gs) {
            selected_seg_entries.push(gs);
        }
    }
    if let Some(at_idx) = at_record_entry {
        if !selected_seg_entries.contains(&at_idx) {
            selected_seg_entries.push(at_idx);
        }
    }

    w.write_all(b"{\"version\":1,\"status\":\"ok\",\"leafUuid\":")?;
    write_json_str(w, actual_leaf)?;
    w.write_all(b",\"startTime\":")?;
    write_opt_json_str(w, idx.raw_start_time.as_deref())?;
    w.write_all(b",\"gaps\":")?;
    write_gaps(w, &idx.gaps)?;
    write!(
        w,
        ",\"replayCount\":{},\"pageStartPosition\":{},\"nextPosition\":{},\"hasMore\":{},\"pageUuids\":",
        idx.replay_indices.len(),
        page_start_pos,
        next_pos,
        if has_more { "true" } else { "false" }
    )?;
    write_uuid_list(w, &idx.entries, &page_indices)?;
    w.write_all(b",\"goalStateBeforeUuid\":")?;
    write_opt_json_str(w, goal_state_before.map(|i| idx.entries[i].uuid.as_ref()))?;
    w.write_all(b",\"branchPoints\":")?;
    write_branch_points_for(w, &idx.entries, &bp_map, &page_indices)?;
    w.write_all(b",\"segments\":[")?;
    for (i, &e_idx) in selected_seg_entries.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_segments_entry(w, &idx.entries[e_idx])?;
    }
    writeln!(w, "]}}")
}

// ---------------------------------------------------------------------------
// CLI argument parsing & entry points
// ---------------------------------------------------------------------------

fn parse_u64_arg(args: &[String], i: &mut usize, flag: &str) -> Result<u64, String> {
    *i += 1;
    let raw = args
        .get(*i)
        .ok_or_else(|| format!("{} requires a value", flag))?;
    raw.parse::<u64>()
        .map_err(|_| format!("invalid {}: {}", flag, raw))
}

fn parse_usize_arg(args: &[String], i: &mut usize, flag: &str) -> Result<usize, String> {
    *i += 1;
    let raw = args
        .get(*i)
        .ok_or_else(|| format!("{} requires a value", flag))?;
    raw.parse::<usize>()
        .map_err(|_| format!("invalid {}: {}", flag, raw))
}

fn parse_string_arg(args: &[String], i: &mut usize, flag: &str) -> Result<String, String> {
    *i += 1;
    args.get(*i)
        .cloned()
        .ok_or_else(|| format!("{} requires a value", flag))
}

pub(crate) fn parse_select_restore_args(
    args: &[String],
) -> Result<(String, SelectRestoreOptions, Option<usize>), String> {
    let mut target: Option<String> = None;
    let mut session_id: Option<String> = None;
    let mut snapshot_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;
    let mut replay_kind = ReplayKind::None;
    let mut replay_limit: usize = 100;
    let mut replay_max_bytes: usize = DEFAULT_MAX_PAGE_BYTES;
    let mut max_all_replay_bytes: usize = DEFAULT_MAX_ALL_REPLAY_BYTES;
    let mut expanded_page_bytes: usize = DEFAULT_EXPANDED_PAGE_BYTES;
    let mut hide_inherited = false;
    let mut max_line_bytes: usize = DEFAULT_MAX_LINE_BYTES;
    let mut explicit_threads: Option<usize> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--session-id" => {
                session_id = Some(parse_string_arg(args, &mut i, "--session-id")?);
            }
            "--snapshot-size" => {
                snapshot_size = Some(parse_u64_arg(args, &mut i, "--snapshot-size")?);
            }
            "--expected-dev" => {
                expected_dev = Some(parse_u64_arg(args, &mut i, "--expected-dev")?);
            }
            "--expected-ino" => {
                expected_ino = Some(parse_u64_arg(args, &mut i, "--expected-ino")?);
            }
            "--replay-kind" => {
                let s = parse_string_arg(args, &mut i, "--replay-kind")?;
                replay_kind = match s.as_str() {
                    "none" => ReplayKind::None,
                    "recent" => ReplayKind::Recent,
                    "all" => ReplayKind::All,
                    _ => return Err(format!("invalid --replay-kind: {}", s)),
                };
            }
            "--replay-limit" => {
                replay_limit = parse_usize_arg(args, &mut i, "--replay-limit")?;
                if replay_limit == 0 {
                    return Err("--replay-limit must be >= 1".to_string());
                }
            }
            "--replay-max-bytes" => {
                replay_max_bytes = parse_usize_arg(args, &mut i, "--replay-max-bytes")?;
            }
            "--max-all-replay-bytes" => {
                max_all_replay_bytes = parse_usize_arg(args, &mut i, "--max-all-replay-bytes")?;
            }
            "--expanded-page-bytes" => {
                expanded_page_bytes = parse_usize_arg(args, &mut i, "--expanded-page-bytes")?;
            }
            "--hide-inherited" => {
                hide_inherited = true;
            }
            "--max-line-bytes" => {
                max_line_bytes = parse_usize_arg(args, &mut i, "--max-line-bytes")?;
                if max_line_bytes == 0 {
                    return Err("--max-line-bytes must be >= 1".to_string());
                }
            }
            "--threads" => {
                explicit_threads = Some(parse_usize_arg(args, &mut i, "--threads")?.clamp(1, 16));
            }
            s if s.starts_with('-') => {
                return Err(format!("unknown option for select-restore: {}", s));
            }
            pos => {
                if target.is_some() {
                    return Err(format!("unexpected positional arg: {}", pos));
                }
                target = Some(pos.to_string());
            }
        }
        i += 1;
    }

    let path =
        target.ok_or_else(|| "select-restore requires a transcript file path".to_string())?;
    let session_id = session_id.ok_or_else(|| "select-restore requires --session-id".to_string())?;
    let snapshot_size =
        snapshot_size.ok_or_else(|| "select-restore requires --snapshot-size".to_string())?;

    let opts = SelectRestoreOptions {
        session_id,
        snapshot_size,
        expected_dev,
        expected_ino,
        replay_kind,
        replay_limit,
        replay_max_bytes,
        max_all_replay_bytes,
        expanded_page_bytes,
        hide_inherited,
        max_line_bytes,
        threads: explicit_threads.unwrap_or_else(default_threads),
    };
    Ok((path, opts, explicit_threads))
}

pub(crate) fn run_select_restore(args: &[String]) -> Result<(), (i32, String)> {
    let (path, opts, _) = parse_select_restore_args(args).map_err(|m| (2, m))?;
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    cmd_select_restore_to_writer(Path::new(&path), &opts, &mut writer)
        .and_then(|()| writer.flush())
        .map_err(|e| (1, e.to_string()))
}

pub(crate) fn parse_select_transcript_page_args(
    args: &[String],
) -> Result<(String, SelectPageOptions, Option<usize>), String> {
    let mut target: Option<String> = None;
    let mut session_id: Option<String> = None;
    let mut snapshot_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;
    let mut direction = PageDirection::Forward;
    let mut limit: Option<usize> = None;
    let mut max_bytes: Option<usize> = None;
    let mut expanded_page_bytes: usize = DEFAULT_EXPANDED_PAGE_BYTES;
    let mut position: Option<usize> = None;
    let mut before_record_id: Option<String> = None;
    let mut at_record_id: Option<String> = None;
    let mut expected_leaf_uuid: Option<String> = None;
    let mut max_line_bytes: usize = DEFAULT_MAX_LINE_BYTES;
    let mut explicit_threads: Option<usize> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--session-id" => {
                session_id = Some(parse_string_arg(args, &mut i, "--session-id")?);
            }
            "--snapshot-size" => {
                snapshot_size = Some(parse_u64_arg(args, &mut i, "--snapshot-size")?);
            }
            "--expected-dev" => {
                expected_dev = Some(parse_u64_arg(args, &mut i, "--expected-dev")?);
            }
            "--expected-ino" => {
                expected_ino = Some(parse_u64_arg(args, &mut i, "--expected-ino")?);
            }
            "--direction" => {
                let s = parse_string_arg(args, &mut i, "--direction")?;
                direction = match s.as_str() {
                    "forward" => PageDirection::Forward,
                    "backward" => PageDirection::Backward,
                    _ => return Err(format!("invalid --direction: {}", s)),
                };
            }
            "--limit" => {
                let l = parse_usize_arg(args, &mut i, "--limit")?;
                if l == 0 {
                    return Err("--limit must be >= 1".to_string());
                }
                limit = Some(l);
            }
            "--max-bytes" => {
                let mb = parse_usize_arg(args, &mut i, "--max-bytes")?;
                if mb == 0 {
                    return Err("--max-bytes must be >= 1".to_string());
                }
                max_bytes = Some(mb);
            }
            "--expanded-page-bytes" => {
                expanded_page_bytes = parse_usize_arg(args, &mut i, "--expanded-page-bytes")?;
            }
            "--position" => {
                position = Some(parse_usize_arg(args, &mut i, "--position")?);
            }
            "--before-record-id" => {
                before_record_id = Some(parse_string_arg(args, &mut i, "--before-record-id")?);
            }
            "--at-record-id" => {
                at_record_id = Some(parse_string_arg(args, &mut i, "--at-record-id")?);
            }
            "--expected-leaf-uuid" => {
                expected_leaf_uuid = Some(parse_string_arg(args, &mut i, "--expected-leaf-uuid")?);
            }
            "--max-line-bytes" => {
                max_line_bytes = parse_usize_arg(args, &mut i, "--max-line-bytes")?;
                if max_line_bytes == 0 {
                    return Err("--max-line-bytes must be >= 1".to_string());
                }
            }
            "--threads" => {
                explicit_threads = Some(parse_usize_arg(args, &mut i, "--threads")?.clamp(1, 16));
            }
            s if s.starts_with('-') => {
                return Err(format!("unknown option for select-transcript-page: {}", s));
            }
            pos => {
                if target.is_some() {
                    return Err(format!("unexpected positional arg: {}", pos));
                }
                target = Some(pos.to_string());
            }
        }
        i += 1;
    }

    let path = target
        .ok_or_else(|| "select-transcript-page requires a transcript file path".to_string())?;
    let session_id =
        session_id.ok_or_else(|| "select-transcript-page requires --session-id".to_string())?;
    let snapshot_size = snapshot_size
        .ok_or_else(|| "select-transcript-page requires --snapshot-size".to_string())?;
    let limit = limit.ok_or_else(|| "select-transcript-page requires --limit".to_string())?;

    let opts = SelectPageOptions {
        session_id,
        snapshot_size,
        expected_dev,
        expected_ino,
        direction,
        limit,
        max_bytes,
        expanded_page_bytes,
        position,
        before_record_id,
        at_record_id,
        expected_leaf_uuid,
        max_line_bytes,
        threads: explicit_threads.unwrap_or_else(default_threads),
    };
    Ok((path, opts, explicit_threads))
}

pub(crate) fn run_select_transcript_page(args: &[String]) -> Result<(), (i32, String)> {
    let (path, opts, _) = parse_select_transcript_page_args(args).map_err(|m| (2, m))?;
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    cmd_select_page_to_writer(Path::new(&path), &opts, &mut writer)
        .and_then(|()| writer.flush())
        .map_err(|e| (1, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TMP_ID: AtomicU64 = AtomicU64::new(1);

    fn write_temp_jsonl(name: &str, lines: &[&str]) -> (PathBuf, u64) {
        let dir = std::env::temp_dir().join(format!(
            "qwen-transcript-select-test-{}-{}",
            std::process::id(),
            NEXT_TMP_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{}.jsonl", name));
        let mut content = lines.join("\n");
        if !content.is_empty() {
            content.push('\n');
        }
        fs::write(&file, &content).unwrap();
        let size = content.len() as u64;
        (file, size)
    }

    fn cleanup_temp(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir_all(dir);
        }
    }

    fn default_restore_opts(session_id: &str, size: u64) -> SelectRestoreOptions {
        SelectRestoreOptions {
            session_id: session_id.to_string(),
            snapshot_size: size,
            expected_dev: None,
            expected_ino: None,
            replay_kind: ReplayKind::Recent,
            replay_limit: 50,
            replay_max_bytes: DEFAULT_MAX_PAGE_BYTES,
            max_all_replay_bytes: DEFAULT_MAX_ALL_REPLAY_BYTES,
            expanded_page_bytes: DEFAULT_EXPANDED_PAGE_BYTES,
            hide_inherited: false,
            max_line_bytes: DEFAULT_MAX_LINE_BYTES,
            threads: 2,
        }
    }

    fn default_page_opts(session_id: &str, size: u64) -> SelectPageOptions {
        SelectPageOptions {
            session_id: session_id.to_string(),
            snapshot_size: size,
            expected_dev: None,
            expected_ino: None,
            direction: PageDirection::Backward,
            limit: 50,
            max_bytes: None,
            expanded_page_bytes: DEFAULT_EXPANDED_PAGE_BYTES,
            position: None,
            before_record_id: None,
            at_record_id: None,
            expected_leaf_uuid: None,
            max_line_bytes: DEFAULT_MAX_LINE_BYTES,
            threads: 2,
        }
    }

    #[test]
    fn select_restore_basic_compression_and_last_assistant_fallback() {
        let sid = "s-basic";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"m1","parentUuid":null,"sessionId":"s-basic","timestamp":"2026-01-01T00:00:00.000Z","type":"system","subtype":"session_model","systemPayload":{"model":"qwen-old"}}"#,
                r#"{"uuid":"u1","parentUuid":"m1","sessionId":"s-basic","timestamp":"2026-01-01T00:00:01.000Z","type":"user","promptId":"s-basic########1","message":{"role":"user","parts":[{"text":"hi"}]}}"#,
                r#"{"uuid":"a1","parentUuid":"u1","sessionId":"s-basic","timestamp":"2026-01-01T00:00:02.000Z","type":"assistant","model":"qwen-a1","usageMetadata":{"promptTokenCount":120},"message":{"role":"model","parts":[{"text":"hello"}]}}"#,
                r#"{"uuid":"c1","parentUuid":"a1","sessionId":"s-basic","timestamp":"2026-01-01T00:00:03.000Z","type":"system","subtype":"chat_compression","systemPayload":{"compressedHistory":[{"role":"user","parts":[{"text":"summary"}]}],"info":{"newTokenCount":40}}}"#,
                r#"{"uuid":"u2","parentUuid":"c1","sessionId":"s-basic","timestamp":"2026-01-01T00:00:04.000Z","type":"user","promptId":"s-basic########2","message":{"role":"user","parts":[{"text":"next"}]}}"#,
            ],
        );
        let mut out = Vec::new();
        let opts = default_restore_opts(sid, size);
        cmd_select_restore_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        assert!(json.contains(r#""compressionSelected":true"#), "got: {}", json);
        assert!(json.contains(r#""tokenUuid":"c1""#), "got: {}", json);
        assert!(json.contains(r#""lastAssistantUuid":"a1""#), "got: {}", json);
        // m1 has ROLE_SESSION_MODEL (2) | ROLE_REPLAY (64) = 66
        assert!(json.contains(r#"["m1",66,"#), "got: {}", json);
        // c1 has ROLE_MODEL (1) | ROLE_REPLAY (64) | ROLE_META (128) = 193
        assert!(json.contains(r#"["c1",193,"#), "got: {}", json);
        // u2 has ROLE_MODEL (1) | ROLE_REPLAY (64) = 65
        assert!(json.contains(r#"["u2",65,"#), "got: {}", json);
        // u1 is before compression, so not ROLE_MODEL (only ROLE_REPLAY = 64)
        assert!(json.contains(r#"["u1",64,"#), "got: {}", json);
        assert!(json.contains(r#""initialTurn":2"#), "got: {}", json);
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_total_only_usage_with_zero_prompt_is_resume_candidate() {
        let sid = "s-total-only";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u1","parentUuid":null,"sessionId":"s-total-only","timestamp":"2026-01-01T00:00:01.000Z","type":"user","message":{"role":"user","parts":[{"text":"hi"}]}}"#,
                r#"{"uuid":"c1","parentUuid":"u1","sessionId":"s-total-only","timestamp":"2026-01-01T00:00:02.000Z","type":"system","subtype":"chat_compression","systemPayload":{"compressedHistory":[{"role":"user","parts":[{"text":"summary"}]}],"info":{"newTokenCount":300}}}"#,
                r#"{"uuid":"a1","parentUuid":"c1","sessionId":"s-total-only","timestamp":"2026-01-01T00:00:03.000Z","type":"assistant","usageMetadata":{"promptTokenCount":0,"totalTokenCount":450},"message":{"role":"model","parts":[{"text":"ok"}]}}"#,
            ],
        );
        let mut out = Vec::new();
        let opts = default_restore_opts(sid, size);
        cmd_select_restore_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        assert!(json.contains(r#""tokenUuid":"a1""#), "got: {}", json);
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_total_only_usage_with_zero_total_is_not_candidate() {
        let sid = "s-total-zero";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u1","parentUuid":null,"sessionId":"s-total-zero","timestamp":"2026-01-01T00:00:01.000Z","type":"user","message":{"role":"user","parts":[{"text":"hi"}]}}"#,
                r#"{"uuid":"c1","parentUuid":"u1","sessionId":"s-total-zero","timestamp":"2026-01-01T00:00:02.000Z","type":"system","subtype":"chat_compression","systemPayload":{"compressedHistory":[{"role":"user","parts":[{"text":"summary"}]}],"info":{"newTokenCount":300}}}"#,
                r#"{"uuid":"a1","parentUuid":"c1","sessionId":"s-total-zero","timestamp":"2026-01-01T00:00:03.000Z","type":"assistant","usageMetadata":{"totalTokenCount":0},"message":{"role":"model","parts":[{"text":"ok"}]}}"#,
            ],
        );
        let mut out = Vec::new();
        let opts = default_restore_opts(sid, size);
        cmd_select_restore_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        assert!(json.contains(r#""tokenUuid":"c1""#), "got: {}", json);
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_falls_back_on_managed_header_and_malformed() {
        let sid = "s-managed";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"h1","parentUuid":null,"sessionId":"s-managed","timestamp":"2026-01-01T00:00:00.000Z","type":"system","subtype":"managed_session_header_v1","systemPayload":{"version":1}}"#,
            ],
        );
        let mut out = Vec::new();
        cmd_select_restore_to_writer(&path, &default_restore_opts(sid, size), &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"fallback""#), "got: {}", json);
        cleanup_temp(&path);

        let sid2 = "s-bad";
        let (path2, size2) = write_temp_jsonl(sid2, &[r#"{"uuid":"u1" broken"#]);
        let mut out2 = Vec::new();
        cmd_select_restore_to_writer(&path2, &default_restore_opts(sid2, size2), &mut out2).unwrap();
        let json2 = String::from_utf8(out2).unwrap();
        assert!(json2.contains(r#""status":"fallback""#), "got: {}", json2);
        cleanup_temp(&path2);
    }

    #[test]
    fn select_restore_detects_line_too_large_and_empty() {
        let sid = "s-empty";
        let (path, size) = write_temp_jsonl(sid, &[]);
        let mut out = Vec::new();
        cmd_select_restore_to_writer(&path, &default_restore_opts(sid, size), &mut out).unwrap();
        assert!(String::from_utf8(out).unwrap().contains(r#""status":"empty""#));
        cleanup_temp(&path);

        let sid2 = "s-long";
        let big = format!(
            r#"{{"uuid":"u1","parentUuid":null,"sessionId":"s-long","timestamp":"2026-01-01T00:00:00.000Z","type":"user","message":{{"role":"user","parts":[{{"text":"{}"}}]}}}}"#,
            "a".repeat(2048)
        );
        let (path2, size2) = write_temp_jsonl(sid2, &[&big]);
        let mut opts = default_restore_opts(sid2, size2);
        opts.max_line_bytes = 256;
        let mut out2 = Vec::new();
        cmd_select_restore_to_writer(&path2, &opts, &mut out2).unwrap();
        let json2 = String::from_utf8(out2).unwrap();
        assert!(json2.contains(r#""status":"line_too_large""#), "got: {}", json2);
        cleanup_temp(&path2);
    }

    #[test]
    fn select_page_resolves_branch_checkpoint_and_orphan_tool_pair() {
        let sid = "s-bp";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u1","parentUuid":null,"sessionId":"s-bp","timestamp":"2026-01-01T00:00:00.000Z","type":"user","message":{"role":"user","parts":[{"text":"run tool"}]}}"#,
                r#"{"uuid":"a1","parentUuid":"u1","sessionId":"s-bp","timestamp":"2026-01-01T00:00:01.000Z","type":"assistant","message":{"role":"model","parts":[{"functionCall":{"id":"c1","name":"read_file"}}]}}"#,
                r#"{"uuid":"t1","parentUuid":"a1","sessionId":"s-bp","timestamp":"2026-01-01T00:00:02.000Z","type":"tool_result","message":{"role":"user","parts":[{"functionResponse":{"id":"c1","name":"read_file"}}]}}"#,
                r#"{"uuid":"a2","parentUuid":"t1","sessionId":"s-bp","timestamp":"2026-01-01T00:00:03.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"done"}]}}"#,
                r#"{"uuid":"cp1","parentUuid":"a2","sessionId":"s-bp","timestamp":"2026-01-01T00:00:04.000Z","type":"system","subtype":"branch_checkpoint","systemPayload":{"v":1,"startExclusiveRecordUuid":null,"assistantRecordUuid":"a2"}}"#,
            ],
        );
        let mut opts = default_page_opts(sid, size);
        opts.limit = 2; // backward from end: expansion_floor=1 cannot reach u1(0), so stays [a2, cp1]
        let mut out = Vec::new();
        cmd_select_page_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        assert!(json.contains(r#""branchPoints":[["a2","cp1"]]"#), "got: {}", json);
        assert!(json.contains(r#""pageUuids":["a2","cp1"]"#), "got: {}", json);
        assert!(json.contains(r#""hasMore":true"#), "got: {}", json);

        // limit=1 ending right after t1 (position=3): [t1] orphans tool_result,
        // so pair extension pulls in owning assistant a1 -> [a1, t1].
        let mut opts_pair = default_page_opts(sid, size);
        opts_pair.limit = 1;
        opts_pair.position = Some(3);
        let mut out_pair = Vec::new();
        cmd_select_page_to_writer(&path, &opts_pair, &mut out_pair).unwrap();
        let json_pair = String::from_utf8(out_pair).unwrap();
        assert!(
            json_pair.contains(r#""pageUuids":["a1","t1"]"#),
            "got: {}",
            json_pair
        );
        assert!(json_pair.contains(r#""nextPosition":1"#), "got: {}", json_pair);

        // limit=3 from end: expansion_floor=0 reaches u1(0) -> full turn [u1..cp1].
        let mut opts_full = default_page_opts(sid, size);
        opts_full.limit = 3;
        let mut out_full = Vec::new();
        cmd_select_page_to_writer(&path, &opts_full, &mut out_full).unwrap();
        let json_full = String::from_utf8(out_full).unwrap();
        assert!(
            json_full.contains(r#""pageUuids":["u1","a1","t1","a2","cp1"]"#),
            "got: {}",
            json_full
        );
        assert!(json_full.contains(r#""hasMore":false"#), "got: {}", json_full);
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_side_artifacts_deleted_telemetry_and_execution_engine() {
        let sid = "s-meta";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"ee1","parentUuid":null,"sessionId":"s-meta","timestamp":"2026-01-01T00:00:00.000Z","type":"system","subtype":"session_execution_engine","systemPayload":{"version":1,"engine":"legacy"}}"#,
                r#"{"uuid":"u1","parentUuid":"ee1","sessionId":"s-meta","timestamp":"2026-01-01T00:00:01.000Z","type":"user","promptId":"s-meta########1","message":{"role":"user","parts":[{"text":"hello"}]}}"#,
                r#"{"uuid":"art-ok","parentUuid":"u1","sessionId":"s-meta","timestamp":"2026-01-01T00:00:02.000Z","type":"system","subtype":"session_artifact_event","systemPayload":{"kind":"add"}}"#,
                r#"{"uuid":"a-dead","parentUuid":"u1","sessionId":"s-meta","timestamp":"2026-01-01T00:00:03.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"old"}]}}"#,
                r#"{"uuid":"art-dead","parentUuid":"a-dead","sessionId":"s-meta","timestamp":"2026-01-01T00:00:04.000Z","type":"system","subtype":"session_artifact_event","systemPayload":{"kind":"add"}}"#,
                r#"{"uuid":"a-live","parentUuid":"u1","sessionId":"s-meta","timestamp":"2026-01-01T00:00:05.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"new"}]}}"#,
                r#"{"uuid":"del1","parentUuid":"a-live","sessionId":"s-meta","timestamp":"2026-01-01T00:00:06.000Z","type":"system","deletedTelemetryPromptIds":["s-meta########9","s-meta########9"],"deletedTelemetryAgentLaunchIds":["ag-1"]}"#,
                r#"{"uuid":"ui-lc","parentUuid":"del1","sessionId":"s-meta","timestamp":"2026-01-01T00:00:07.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{"event.name":"hook_lifecycle","v":1,"kind":"hook","executionId":"e1","runtimeId":"r1","sessionId":"s-meta","promptId":"s-meta########10","agentId":null,"eventName":"pre","hookType":"command","source":"project","name":"h","startedAt":100,"phase":"started"}}}"#,
                r#"{"uuid":"u2","parentUuid":"ui-lc","sessionId":"s-meta","timestamp":"2026-01-01T00:00:07.500Z","type":"user","promptId":"s-meta########10","message":{"role":"user","parts":[{"text":"second"}]}}"#,
                r#"{"uuid":"ui-keep","parentUuid":"u2","sessionId":"s-meta","timestamp":"2026-01-01T00:00:08.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{"event.name":"qwen-code.api_response","prompt_id":"s-meta########11"}}}"#,
            ],
        );
        let mut out = Vec::new();
        cmd_select_restore_to_writer(&path, &default_restore_opts(sid, size), &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        assert!(
            json.contains(r#""executionEngine":{"status":"verified","engine":"legacy","recorded":true}"#),
            "got: {}",
            json
        );
        assert!(
            json.contains(r#""deletedTelemetryPromptIds":["s-meta########9"]"#),
            "got: {}",
            json
        );
        assert!(
            json.contains(r#""deletedTelemetryAgentLaunchIds":["ag-1"]"#),
            "got: {}",
            json
        );
        // ui-keep has ROLE_UI_TELEMETRY (16) | ROLE_REPLAY (64) = 80; ui-lc is only ROLE_REPLAY (64).
        assert!(json.contains(r#"["ui-keep",80,"#), "got: {}", json);
        assert!(json.contains(r#"["ui-lc",64,"#), "got: {}", json);
        // art-ok sits before a-dead (blocking off-chain record), so art-ok is excluded
        // while art-dead sits on the abandoned branch and is also excluded.
        assert!(json.contains(r#""artifactUuids":[]"#), "got: {}", json);
        // hookTurn resolved u2's turnParentUuid back to del1 (parent of ui-lc).
        assert!(
            json.contains(r#""turnParentUuids":["ee1","del1"]"#),
            "got: {}",
            json
        );
        assert!(json.contains(r#""initialTurn":11"#), "got: {}", json);
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_side_task_hide_inherited_and_duplicate_uuid_fragments() {
        let sid = "s-dup";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u0","parentUuid":null,"sessionId":"s-dup","timestamp":"2026-01-01T00:00:00.000Z","type":"user","forkedFrom":{"sessionId":"orig","messageUuid":"x"},"message":{"role":"user","parts":[{"text":"inh"}]}}"#,
                r#"{"uuid":"u1","parentUuid":"u0","sessionId":"s-dup","timestamp":"2026-01-01T00:00:01.000Z","type":"user","message":{"role":"user","parts":[{"text":""}]}}"#,
                r#"{"uuid":"u1","parentUuid":"u0","sessionId":"s-dup","timestamp":"2026-01-01T00:00:01.500Z","type":"user","message":{"role":"user","parts":[{"text":"second frag"}]}}"#,
                r#"{"uuid":"a1","parentUuid":"u1","sessionId":"s-dup","timestamp":"2026-01-01T00:00:02.000Z","type":"assistant","usageMetadata":{"promptTokenCount":50},"message":{"role":"model","parts":[{"text":"ok"}]}}"#,
                r#"{"uuid":"a1","parentUuid":"u1","sessionId":"s-dup","timestamp":"2026-01-01T00:00:02.500Z","type":"assistant","usageMetadata":{},"message":{"role":"model","parts":[{"text":"more"}]}}"#,
            ],
        );
        let mut opts = default_restore_opts(sid, size);
        opts.hide_inherited = true;
        let mut out = Vec::new();
        cmd_select_restore_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""status":"ok""#), "got: {}", json);
        // Second fragment cleared resumeTokenCountsCandidate (usageMetadata: {} has no counts).
        assert!(json.contains(r#""tokenUuid":null"#), "got: {}", json);
        // hide_inherited excludes u0 from replay.
        assert!(json.contains(r#""uuids":["u1","a1"]"#), "got: {}", json);
        // u1 has 2 segments in runtimeSelected and legacy-record: rewind prefix (no promptId).
        assert!(json.contains(r#"["u1",65,[["#), "got: {}", json);
        assert!(
            json.contains(r#""turnPromptIds":["legacy-record:u0","legacy-record:u1"]"#),
            "got: {}",
            json
        );
        cleanup_temp(&path);
    }

    #[test]
    fn select_page_rewind_fork_selects_active_branch_only() {
        let sid = "s-fork";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u1","parentUuid":null,"sessionId":"s-fork","timestamp":"2026-01-01T00:00:00.000Z","type":"user","message":{"role":"user","parts":[{"text":"root"}]}}"#,
                r#"{"uuid":"a-dead","parentUuid":"u1","sessionId":"s-fork","timestamp":"2026-01-01T00:00:01.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"abandoned"}]}}"#,
                r#"{"uuid":"a-live","parentUuid":"u1","sessionId":"s-fork","timestamp":"2026-01-01T00:00:02.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"active"}]}}"#,
            ],
        );
        let mut opts = default_page_opts(sid, size);
        opts.direction = PageDirection::Forward;
        let mut out = Vec::new();
        cmd_select_page_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""leafUuid":"a-live""#), "got: {}", json);
        assert!(
            json.contains(r#""pageUuids":["u1","a-live"]"#),
            "got: {}",
            json
        );
        cleanup_temp(&path);
    }

    #[test]
    fn select_page_before_record_id_and_leaf_mismatch() {
        let sid = "s-cur";
        let (path, size) = write_temp_jsonl(
            sid,
            &[
                r#"{"uuid":"u1","parentUuid":null,"sessionId":"s-cur","timestamp":"2026-01-01T00:00:00.000Z","type":"user","message":{"role":"user","parts":[{"text":"one"}]}}"#,
                r#"{"uuid":"a1","parentUuid":"u1","sessionId":"s-cur","timestamp":"2026-01-01T00:00:01.000Z","type":"assistant","message":{"role":"model","parts":[{"text":"r1"}]}}"#,
                r#"{"uuid":"u2","parentUuid":"a1","sessionId":"s-cur","timestamp":"2026-01-01T00:00:02.000Z","type":"user","message":{"role":"user","parts":[{"text":"two"}]}}"#,
            ],
        );
        let mut opts = default_page_opts(sid, size);
        opts.before_record_id = Some("u2".to_string());
        let mut out = Vec::new();
        cmd_select_page_to_writer(&path, &opts, &mut out).unwrap();
        let json = String::from_utf8(out).unwrap();
        assert!(json.contains(r#""pageUuids":["u1","a1"]"#), "got: {}", json);

        let mut opts2 = default_page_opts(sid, size);
        opts2.expected_leaf_uuid = Some("stale-leaf".to_string());
        let mut out2 = Vec::new();
        cmd_select_page_to_writer(&path, &opts2, &mut out2).unwrap();
        assert!(String::from_utf8(out2)
            .unwrap()
            .contains(r#""status":"leaf_changed""#));
        cleanup_temp(&path);
    }

    #[test]
    fn select_restore_parallel_matches_single_thread_deterministically() {
        let sid = "s-par";
        let mut lines = Vec::new();
        let pad = "x".repeat(4096);
        let mut prev: Option<String> = None;
        for i in 0..1200 {
            let uuid = format!("r{:04}", i);
            let parent_json = match prev {
                None => "null".to_string(),
                Some(ref p) => format!("\"{}\"", p),
            };
            let line = if i % 2 == 0 {
                format!(
                    r#"{{"uuid":"{}","parentUuid":{},"sessionId":"{}","timestamp":"2026-01-01T00:00:00.000Z","type":"user","promptId":"{}########{}","message":{{"role":"user","parts":[{{"text":"{}"}}]}}}}"#,
                    uuid,
                    parent_json,
                    sid,
                    sid,
                    i / 2 + 1,
                    pad
                )
            } else {
                format!(
                    r#"{{"uuid":"{}","parentUuid":{},"sessionId":"{}","timestamp":"2026-01-01T00:00:01.000Z","type":"assistant","model":"m","usageMetadata":{{"promptTokenCount":{}}},"message":{{"role":"model","parts":[{{"text":"{}"}}]}}}}"#,
                    uuid,
                    parent_json,
                    sid,
                    i * 10,
                    pad
                )
            };
            lines.push(line);
            prev = Some(uuid);
        }
        let line_refs: Vec<&str> = lines.iter().map(|s| s.as_str()).collect();
        let (path, size) = write_temp_jsonl(sid, &line_refs);
        assert!(size > PARALLEL_THRESHOLD_BYTES);

        let mut opts1 = default_restore_opts(sid, size);
        opts1.threads = 1;
        let mut out1 = Vec::new();
        cmd_select_restore_to_writer(&path, &opts1, &mut out1).unwrap();

        let mut opts4 = default_restore_opts(sid, size);
        opts4.threads = 4;
        let mut out4 = Vec::new();
        cmd_select_restore_to_writer(&path, &opts4, &mut out4).unwrap();

        assert_eq!(out1, out4, "multi-thread output must match single-thread byte-for-byte");
        cleanup_temp(&path);
    }
}
