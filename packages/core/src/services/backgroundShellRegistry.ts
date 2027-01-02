/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tracks background shell processes spawned via the `shell` tool with
 * `is_background: true`. Each entry holds the metadata that the agent,
 * the `/tasks` slash command, and the interactive Background tasks
 * dialog use to query, observe, or terminate a running background
 * shell.
 *
 * State machine: register → running → { completed | failed | cancelled }.
 * Transitions out of running are one-shot: complete/fail/cancel become
 * no-ops once the entry has settled. This prevents late callbacks (e.g. a
 * process that exits during cancellation) from clobbering the terminal
 * status.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { TaskBase, TaskRegistration } from '../agents/tasks/types.js';
import type { FORCE_STOP_SHELL } from './shellExecutionService.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  isBidiControlChar,
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '../utils/terminalSafe.js';
import { escapeXml } from '../utils/xml.js';

const debugLogger = createDebugLogger('BACKGROUND_SHELLS');
const MAX_NOTIFICATION_MODEL_COMMAND_LENGTH = 500;
export const MAX_NOTIFICATION_OUTPUT_TAIL_BYTES = 8192;
export const MAX_RUNTIME_OUTPUT_TAIL_BYTES = 64 * 1024;

function stripOutputControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += text[i];
      continue;
    }
    if (code < 0x20) continue;
    if (code >= 0x80 && code <= 0x9f) continue;
    // Same bidi set as the shared display helper, in its own loop only
    // because the tail must keep \n and \r, which that helper strips.
    if (isBidiControlChar(code)) continue;
    out += text[i];
  }
  return out;
}

export type BackgroundShellOutputTail =
  | { text: string; truncated: boolean }
  | { error: string }
  | undefined;

/**
 * Reads the last {@link MAX_NOTIFICATION_OUTPUT_TAIL_BYTES} bytes of a
 * background shell's captured stdout/stderr.
 *
 * The completion notification uses this to show the model what the shell
 * printed; the daemon's shell-task detail route reads the same tail so the
 * user sees the same bytes. `undefined` means no displayable text (an empty
 * or non-regular file, or a tail containing only stripped control characters
 * and trailing whitespace). `{ error }` means the read failed, including a
 * missing file.
 */
export function readBackgroundShellOutputTail(
  outputFile: string,
  options?: { maxBytes?: number },
): BackgroundShellOutputTail {
  const requestedMaxBytes = options?.maxBytes;
  const maxBytes =
    typeof requestedMaxBytes === 'number' &&
    Number.isFinite(requestedMaxBytes) &&
    requestedMaxBytes > 0
      ? Math.min(
          MAX_RUNTIME_OUTPUT_TAIL_BYTES,
          Math.max(1, Math.floor(requestedMaxBytes)),
        )
      : MAX_NOTIFICATION_OUTPUT_TAIL_BYTES;
  let fd: number | undefined;
  try {
    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the output
    // file, so the tail can never be read through it (#8227); nonBlocking
    // prevents a planted FIFO from blocking the event loop before fstatSync.
    fd = openSyncNoFollow(outputFile, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return undefined;

    const length = Math.min(stat.size, maxBytes);
    const start = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);

    // When the read offset lands mid-codepoint (truncated read), skip
    // leading UTF-8 continuation bytes to avoid U+FFFD replacement chars.
    let sliceOffset = 0;
    if (start > 0) {
      while (
        sliceOffset < bytesRead &&
        (buffer[sliceOffset]! & 0xc0) === 0x80
      ) {
        sliceOffset++;
      }
    }

    const text = stripOutputControlChars(
      buffer.subarray(sliceOffset, bytesRead).toString('utf8'),
    ).trimEnd();

    if (!text) return undefined;
    return {
      text,
      truncated: start > 0,
    };
  } catch (error) {
    debugLogger.warn(`Failed to read shell output tail:`, error);
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

function truncateCommandForModel(command: string): {
  text: string;
  truncated: boolean;
} {
  const sanitized = stripDisplayControlChars(command);
  if (sanitized.length <= MAX_NOTIFICATION_MODEL_COMMAND_LENGTH) {
    return {
      text: sanitized,
      truncated: false,
    };
  }

  return {
    text: sanitized.slice(0, MAX_NOTIFICATION_MODEL_COMMAND_LENGTH - 3) + '...',
    truncated: true,
  };
}

/**
 * Cap on how many terminal (completed/failed/cancelled) entries the
 * registry retains. Without this cap, every short-lived background
 * shell leaves a row in the Background tasks dialog and pill forever,
 * crowding out the running entries the user actually opened the dialog
 * to find. Mirrors the rationale + retention pattern in
 * `MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS`.
 *
 * Sized lower than the monitor cap because shells are user-initiated
 * (a session typically has tens, not hundreds) and the dialog-side
 * cost of a stale shell row is higher — each one has a long `command`
 * label, so they push newer entries out of the visible window faster
 * than monitor rows would.
 */
export const MAX_RETAINED_TERMINAL_SHELLS = 32;

export type BackgroundShellStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Shell kind of `TaskState`. Tracks one managed background shell — a
 * spawned child process whose stdout/stderr is captured to `outputFile`
 * and whose lifecycle is observable through this registry.
 */
export interface ShellTask extends TaskBase {
  kind: 'shell';
  /**
   * Turn that registered this shell, captured once at `register()` time.
   * The Web Shell session only delivers a queued notification into the turn
   * it belongs to, so stamping the registering turn is what lets a shell
   * that settles mid-turn surface mid-turn instead of waiting for the turn
   * to end. Absent for shells registered with no turn context.
   */
  sourceTurnId?: string;
  /**
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   */
  shellId: string;
  /** The user-supplied command, after any pre-processing the tool applies. */
  command: string;
  /** Working directory the process was spawned in. */
  cwd: string;
  /** OS pid once spawned; absent if registration happens before spawn. */
  pid?: number;
  status: BackgroundShellStatus;
  interruptedBy?: 'daemon_shutdown' | 'session_dispose';
  /** Process exit code when available, including non-zero exits. */
  exitCode?: number;
  signal?: string | number;
  /** Error message on `failed`. */
  error?: string;
  /**
   * @deprecated Use `outputFile`. Kept as a synonym during the back-compat
   * window; always equals `outputFile`.
   */
  outputPath: string;
  /** Tool call ID that launched or promoted this background shell. */
  toolUseId?: string;
  /** Subagent that launched or promoted this shell; absent for the main session. */
  ownerAgentId?: string;
  /**
   * The owner's ancestor agents, nearest first, captured at launch. They are
   * the delivery fallbacks when the owner can no longer take input. The chain
   * must be captured up front: a finished foreground agent is unregistered,
   * so its parent link is gone by the time the shell settles.
   */
  ownerAncestorAgentIds?: string[];
  /** Root user turn that launched the owning subagent. */
  ownerPromptId?: string;
  /** Root delegating agent/call id in the main session that launched the owner. */
  ownerCallId?: string;
  /** Transcript record uuid of that delegating call's assistant record. */
  ownerRecordUuid?: string;
}

/**
 * @deprecated Renamed to `ShellTask`. Kept as a one-release type alias for
 * external SDK consumers; will be removed in the release after PR 2 lands.
 */
export type BackgroundShellEntry = ShellTask;

/**
 * Shape callers pass to {@link BackgroundShellRegistry.register}; the
 * registry derives the shared `TaskBase` envelope (`id`, `kind`,
 * `outputOffset`, `notified`) from these and additionally:
 *   - aliases the legacy `outputPath` to `outputFile` (asymmetric vs.
 *     `AgentTaskRegistration` / `MonitorTaskRegistration`, which require
 *     callers to pass `outputFile` directly — this is a one-release
 *     transitional concession until `outputPath` is removed)
 *   - falls back `description` to `command` when no human label was supplied.
 */
export type ShellTaskRegistration = Omit<
  TaskRegistration<ShellTask>,
  'description' | 'outputFile'
> & {
  description?: string;
};

/**
 * Derives the status sidecar path from an entry's output path:
 * `shell-<id>.output` → `shell-<id>.status`. Falls back to appending
 * `.status` for paths without the canonical suffix so the two files
 * always sit next to each other (same directory, same auto-allow rules).
 */
export function statusFilePathFor(outputFile: string): string {
  return outputFile.endsWith('.output')
    ? `${outputFile.slice(0, -'.output'.length)}.status`
    : `${outputFile}.status`;
}

export const SIDECAR_IDENTITY_FIELDS = [
  'ownerCallId',
  'toolUseId',
  'ownerPromptId',
  'ownerAgentId',
  'ownerRecordUuid',
] as const;

export type SidecarIdentityField = (typeof SIDECAR_IDENTITY_FIELDS)[number];

export interface PersistedShellTaskSidecar {
  id: string;
  status: Exclude<BackgroundShellStatus, 'running'>;
  interruptedBy?: ShellTask['interruptedBy'];
  command: string;
  description: string;
  cwd: string;
  startTime: number;
  endTime?: number;
  pid?: number;
  exitCode?: number;
  signal?: string | number;
  error?: string;
  toolUseId?: string;
  ownerAgentId?: string;
  ownerPromptId?: string;
  ownerCallId?: string;
  ownerRecordUuid?: string;
  /** Identity fields shortened to keep the sidecar within the 64 KiB cap. */
  truncatedIds?: SidecarIdentityField[];
  outputFile: string;
}

const VALID_SHELL_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_STATUS_SIDECAR_BYTES = 64 * 1024;
const MAX_SIDECAR_COMMAND_CHARS = 32 * 1024;
const MAX_SIDECAR_DESCRIPTION_CHARS = 4 * 1024;
const SIDECAR_TRUNCATION_SUFFIX = '... [truncated]';
const SIDECAR_DISPLAY_FIELDS = [
  'command',
  'description',
  'error',
  'cwd',
  'signal',
] as const;
const SIDECAR_IDENTITY_FIELD_SET = new Set<string>(SIDECAR_IDENTITY_FIELDS);

function truncateSidecarField(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, '')}${SIDECAR_TRUNCATION_SUFFIX}`;
}

function shrinkSidecarKeys(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  const truncatedIds: SidecarIdentityField[] = [];
  for (const key of keys) {
    const raw = payload[key];
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const isIdKey = SIDECAR_IDENTITY_FIELD_SET.has(key);
    const beforeBytes = Buffer.byteLength(
      JSON.stringify(payload, null, 2),
      'utf8',
    );
    const prevTruncatedCount = truncatedIds.length;
    if (isIdKey) {
      truncatedIds.push(key as SidecarIdentityField);
      payload['truncatedIds'] = truncatedIds;
    }
    payload[key] = SIDECAR_TRUNCATION_SUFFIX;
    const minBytes = Buffer.byteLength(
      JSON.stringify(payload, null, 2),
      'utf8',
    );
    if (minBytes >= beforeBytes) {
      payload[key] = raw;
      if (isIdKey) {
        truncatedIds.length = prevTruncatedCount;
        if (truncatedIds.length === 0) delete payload['truncatedIds'];
      }
      continue;
    }
    if (minBytes > MAX_STATUS_SIDECAR_BYTES) {
      continue;
    }
    let lo = 0;
    let hi = raw.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      payload[key] = truncateSidecarField(raw, mid);
      if (
        Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8') <=
        MAX_STATUS_SIDECAR_BYTES
      ) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    payload[key] = truncateSidecarField(raw, lo);
    const json = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(json, 'utf8') <= MAX_STATUS_SIDECAR_BYTES) {
      return json;
    }
  }
  return null;
}

function serializeBoundedSidecar(payload: Record<string, unknown>): string {
  const json = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(json, 'utf8') <= MAX_STATUS_SIDECAR_BYTES) return json;

  // Multibyte UTF-8 (e.g. CJK) or heavily JSON-escaped payloads (quotes,
  // control chars) can exceed 64 KiB even below the UTF-16 char cap. First try
  // shrinking display/metadata fields largest-first on a copy so exact
  // recovery IDs remain intact whenever display trimming suffices. If an
  // oversized identity field still pushes the payload past 64 KiB, restart
  // from the original payload and shrink all fields largest-first so ordinary
  // commands or descriptions are never destroyed before an oversized ID.
  const encodedLen = (value: unknown): number =>
    typeof value === 'string'
      ? Buffer.byteLength(JSON.stringify(value), 'utf8')
      : 0;
  const sortByEncodedSize = (keys: readonly string[]): string[] =>
    [...keys].sort((a, b) => encodedLen(payload[b]) - encodedLen(payload[a]));

  const displayResult = shrinkSidecarKeys(
    { ...payload },
    sortByEncodedSize(SIDECAR_DISPLAY_FIELDS),
  );
  if (displayResult !== null) return displayResult;

  const combined = { ...payload };
  const combinedResult = shrinkSidecarKeys(
    combined,
    sortByEncodedSize([...SIDECAR_DISPLAY_FIELDS, ...SIDECAR_IDENTITY_FIELDS]),
  );
  return combinedResult ?? JSON.stringify(combined, null, 2);
}

function parseSidecarTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Reads a persisted terminal shell status sidecar (`shell-<id>.status`) from
 * the session's background-shells directory when the entry has been evicted
 * from the in-memory registry past {@link MAX_RETAINED_TERMINAL_SHELLS}.
 *
 * Refuses symlinks, path traversal, oversized files, and non-terminal
 * (`running`) sidecars so orphaned files from crashed processes cannot expose
 * live controls or probe reused PIDs.
 */
export function readEvictedShellTaskFromDisk(
  outputDir: string,
  shellId: string,
): PersistedShellTaskSidecar | null {
  if (!VALID_SHELL_ID_PATTERN.test(shellId)) return null;
  const resolvedDir = path.resolve(outputDir);
  const outputFile = path.resolve(resolvedDir, `shell-${shellId}.output`);
  const statusPath = statusFilePathFor(outputFile);
  if (path.dirname(statusPath) !== resolvedDir) return null;

  let fd: number | undefined;
  try {
    // Reject non-regular files (such as a planted FIFO) before opening, and
    // open with O_NONBLOCK + O_NOFOLLOW so a TOCTOU swap to a FIFO or symlink
    // cannot hang the serve process or escape the directory before fstatSync.
    const pre = fs.lstatSync(statusPath);
    if (!pre.isFile()) return null;
    fd = openSyncNoFollow(statusPath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_STATUS_SIDECAR_BYTES
    ) {
      return null;
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const parsed = JSON.parse(
      buf.subarray(0, offset).toString('utf8'),
    ) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const status = parsed['status'];
    if (
      parsed['id'] !== shellId ||
      (status !== 'completed' && status !== 'failed' && status !== 'cancelled')
    ) {
      return null;
    }
    const command = parsed['command'];
    const cwd = parsed['cwd'];
    const startTime = parseSidecarTimestamp(parsed['startTime']);
    if (
      typeof command !== 'string' ||
      typeof cwd !== 'string' ||
      startTime === undefined
    ) {
      return null;
    }
    const endTime = parseSidecarTimestamp(parsed['endTime']);
    const rawDescription =
      typeof parsed['description'] === 'string'
        ? parsed['description'].trim()
        : '';
    return {
      id: shellId,
      status,
      ...(status === 'cancelled' &&
      (parsed['interruptedBy'] === 'daemon_shutdown' ||
        parsed['interruptedBy'] === 'session_dispose')
        ? { interruptedBy: parsed['interruptedBy'] }
        : {}),
      command,
      description: rawDescription || command,
      cwd,
      startTime,
      ...(endTime !== undefined ? { endTime } : {}),
      ...(typeof parsed['pid'] === 'number' && Number.isFinite(parsed['pid'])
        ? { pid: parsed['pid'] }
        : {}),
      ...(typeof parsed['exitCode'] === 'number' &&
      Number.isFinite(parsed['exitCode'])
        ? { exitCode: parsed['exitCode'] }
        : {}),
      ...(typeof parsed['signal'] === 'string' ||
      (typeof parsed['signal'] === 'number' && parsed['signal'] > 0)
        ? { signal: parsed['signal'] }
        : {}),
      ...(typeof parsed['error'] === 'string'
        ? { error: parsed['error'] }
        : {}),
      ...(typeof parsed['toolUseId'] === 'string' && parsed['toolUseId']
        ? { toolUseId: parsed['toolUseId'] }
        : {}),
      ...(typeof parsed['ownerAgentId'] === 'string' && parsed['ownerAgentId']
        ? { ownerAgentId: parsed['ownerAgentId'] }
        : {}),
      ...(typeof parsed['ownerPromptId'] === 'string' && parsed['ownerPromptId']
        ? { ownerPromptId: parsed['ownerPromptId'] }
        : {}),
      ...(typeof parsed['ownerCallId'] === 'string' && parsed['ownerCallId']
        ? { ownerCallId: parsed['ownerCallId'] }
        : {}),
      ...(typeof parsed['ownerRecordUuid'] === 'string' &&
      parsed['ownerRecordUuid']
        ? { ownerRecordUuid: parsed['ownerRecordUuid'] }
        : {}),
      ...(() => {
        const rawTruncated = parsed['truncatedIds'];
        if (!Array.isArray(rawTruncated)) return {};
        const valid = Array.from(
          new Set(
            rawTruncated.filter(
              (item): item is SidecarIdentityField =>
                typeof item === 'string' &&
                SIDECAR_IDENTITY_FIELD_SET.has(item),
            ),
          ),
        );
        return valid.length > 0 ? { truncatedIds: valid } : {};
      })(),
      outputFile,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only fd.
      }
    }
  }
}

/** Fires when a new entry is registered. */
export type BackgroundShellRegisterCallback = (entry: ShellTask) => void;

export interface ShellNotificationMeta {
  shellId: string;
  status: BackgroundShellStatus;
  exitCode?: number;
  todoWorkChainId?: string;
  sourceTurnId?: string;
  toolUseId?: string;
}

export type BackgroundShellNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: ShellNotificationMeta,
) => void;

/**
 * Per-agent delivery. Returns `true` when the agent accepted the
 * notification, and `false` when it can no longer take input (finished or
 * finishing), so the registry tries the next fallback.
 */
export type BackgroundShellAgentNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: ShellNotificationMeta,
  /** A headless owner can yield its claim before the next model request. */
  onUndelivered?: () => void,
) => boolean;

/**
 * Fires after registration and every status transition (running →
 * terminal). Symmetric with `BackgroundTaskRegistry.setStatusChangeCallback`
 * so the same UI hook can subscribe to both registries.
 */
export type BackgroundShellStatusChangeCallback = (entry?: ShellTask) => void;

export class BackgroundShellRegistry {
  private readonly entries = new Map<string, ShellTask>();
  private readonly pendingExitSettlers = new WeakMap<ShellTask, () => void>();
  /** The run that owns the shells waits for them before it ends. */
  waitsForExit = false;

  private registerCallback: BackgroundShellRegisterCallback | undefined;
  private notificationCallback: BackgroundShellNotificationCallback | undefined;
  private sessionGeneration = 0;
  private readonly agentNotificationCallbacks = new Map<
    string,
    BackgroundShellAgentNotificationCallback
  >();
  private statusChangeCallback: BackgroundShellStatusChangeCallback | undefined;

  /**
   * Subscribe to new-entry events. Called synchronously inside `register()`.
   * Setting `undefined` clears the existing subscriber. Single-subscriber on
   * purpose — each runtime installs one owner callback, and a list would
   * invite drift in error-handling.
   */
  setRegisterCallback(cb: BackgroundShellRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  hasAgentNotificationCallback(id: string): boolean {
    return this.agentNotificationCallbacks.has(id);
  }

  get hasNotificationCallback(): boolean {
    return this.notificationCallback !== undefined;
  }

  setNotificationCallback(
    cb: BackgroundShellNotificationCallback | undefined,
  ): void {
    this.notificationCallback = cb;
    // Best-effort replay for a transient unbind of THIS instance. No in-tree
    // caller rebinds a registry that already holds entries — Session and the
    // TUI hook each bind once against their own Config's fresh registry — so
    // this serves out-of-tree consumers of the exported class. The terminal
    // retention cap bounds what can be replayed.
    if (!cb) return;
    const replayableEntries = Array.from(this.entries.values())
      .filter((entry) => entry.status !== 'running' && !entry.notified)
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );
    for (const entry of replayableEntries) {
      debugLogger.debug(
        `Redelivering retained terminal notification for shell ${entry.shellId}`,
      );
      this.emitNotification(entry);
    }
  }

  /**
   * Install (or, with `undefined`, remove) the delivery callback for one
   * agent. A shell whose `ownerAgentId` (or one of its
   * `ownerAncestorAgentIds`) has a callback is delivered there before the
   * session-level callback. Unlike `MonitorRegistry`, an undeliverable owned
   * notification falls back to the session instead of being dropped: a
   * background shell usually outlives the agent that started it.
   */
  setAgentNotificationCallback(
    agentId: string,
    cb: BackgroundShellAgentNotificationCallback | undefined,
  ): void {
    if (cb) {
      this.agentNotificationCallbacks.set(agentId, cb);
    } else {
      this.agentNotificationCallbacks.delete(agentId);
    }
  }

  /**
   * Subscribe to registration and status transitions (running → terminal).
   * Called synchronously after the registry has been mutated. Same
   * single-subscriber rationale as `setRegisterCallback`.
   */
  setStatusChangeCallback(
    cb: BackgroundShellStatusChangeCallback | undefined,
  ): void {
    this.statusChangeCallback = cb;
  }

  /** Retract `cb` only if it is still the installed callback. */
  clearStatusChangeCallback(cb: BackgroundShellStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) {
      this.statusChangeCallback = undefined;
    }
  }

  register(registration: ShellTaskRegistration): ShellTask {
    // Mutate the registration in place to graduate it to a `ShellTask`.
    // Returning the same reference keeps the existing call sites that
    // mutate the entry post-register (e.g. shell.ts's `entry.pid = pid`)
    // observable through `get()` / `getAll()` without an explicit
    // re-fetch.
    const entry = registration as ShellTask;
    entry.id = registration.shellId;
    entry.kind = 'shell';
    const trimmedDescription = registration.description?.trim();
    entry.description = trimmedDescription || registration.command;
    entry.outputFile = registration.outputPath;
    entry.outputOffset = 0;
    entry.notified = false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    // Capture the registering turn here, once, because both ways a shell
    // becomes background — a direct `is_background: true` spawn and a
    // foreground→background promote — funnel through `register()`. For a
    // promoted shell this attributes the result to the promoting turn, which
    // is the turn that ends up waiting for it.
    entry.sourceTurnId =
      getInvocationContext()?.promptId ?? promptIdContext.getStore();
    this.entries.set(entry.shellId, entry);
    this.writeStatusFile(entry);
    this.fireRegister(entry);
    // Mirror BackgroundTaskRegistry: registration is a status transition
    // (nothing → running) so subscribers that only care about
    // "what's in the registry now" can subscribe to a single callback
    // and see new entries the same way they see status changes.
    this.fireStatusChange(entry);
    return entry;
  }

  setOwnerIdentity(
    shellId: string,
    owner: Pick<
      ShellTask,
      'ownerAgentId' | 'ownerPromptId' | 'ownerCallId' | 'ownerRecordUuid'
    >,
  ): void {
    const entry = this.entries.get(shellId);
    if (!entry) return;
    Object.assign(entry, owner);
    this.writeStatusFile(entry);
  }

  get(shellId: string): ShellTask | undefined {
    return this.entries.get(shellId);
  }

  getAll(): readonly ShellTask[] {
    return [...this.entries.values()];
  }

  hasRunningEntries(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.status === 'running') return true;
    }
    return false;
  }

  complete(shellId: string, exitCode: number, endTime: number): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    this.pendingExitSettlers.delete(entry);
    entry.status = 'completed';
    entry.exitCode = exitCode;
    entry.endTime = endTime;
    this.writeStatusFile(entry);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  fail(
    shellId: string,
    error: string,
    endTime: number,
    outcome?: {
      exitCode: number | null;
      signal: number | NodeJS.Signals | null;
    },
  ): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    this.pendingExitSettlers.delete(entry);
    entry.status = 'failed';
    entry.error = error;
    if (outcome?.exitCode != null) entry.exitCode = outcome.exitCode;
    if (outcome?.signal) entry.signal = outcome.signal;
    entry.endTime = endTime;
    this.writeStatusFile(entry);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  cancel(shellId: string, endTime: number): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    this.settleAsCancelled(entry, endTime);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  /**
   * Mutates a running entry to its `cancelled` terminal state without
   * touching the prune or status-change side channels. Internal helper
   * shared by `cancel()` (single-shot, fires both side channels) and
   * `abortAll()` (batch, fires both exactly once after the loop).
   *
   * Caller is responsible for verifying the entry is `running` before
   * invoking this. The split keeps the running-status guard at the
   * public-API boundary so a future caller can't accidentally settle
   * an already-terminal entry without that check.
   */
  private settleAsCancelled(
    entry: BackgroundShellEntry,
    endTime: number,
  ): boolean {
    this.pendingExitSettlers.delete(entry);
    entry.status = 'cancelled';
    entry.endTime = endTime;
    // Written here rather than in `cancel()` so the `abortAll()` batch
    // path settles sidecars too — CLI exit is exactly when a stale
    // `running` sidecar would otherwise mislead the next reader.
    const written = this.writeStatusFile(entry);
    entry.abortController.abort();
    if (entry.interruptedBy && !written) {
      entry.notified = false;
    }
    return written;
  }

  /**
   * Evict the oldest terminal entries (by `endTime`, then `startTime`)
   * once the count exceeds `MAX_RETAINED_TERMINAL_SHELLS`. Running
   * entries are never evicted. Called after every running → terminal
   * transition; settle order ensures the newly-terminal entry has its
   * `endTime` stamped before the prune runs, so a fresh terminal
   * never out-ages the entries already retained.
   */
  private pruneTerminalEntries(): void {
    const terminalEntries = Array.from(this.entries.values())
      .filter((entry) => entry.status !== 'running')
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (terminalEntries.length > MAX_RETAINED_TERMINAL_SHELLS) {
      const oldest = terminalEntries.shift();
      if (oldest) {
        this.entries.delete(oldest.shellId);
      }
    }
  }

  /**
   * Mirrors the entry into a machine-readable JSON sidecar next to the
   * output file (see {@link statusFilePathFor}) so the model can check
   * whether a background shell is still alive instead of inferring
   * liveness from the output file — which block-buffering children keep
   * empty for their whole run (#7626). Timestamps are ISO strings for
   * model readability; `pid` is included so a `running` sidecar left
   * behind by a hard-killed CLI can still be cross-checked.
   *
   * Fire-and-forget: a write failure (disk full, permission change)
   * must not poison the registry or the spawn path — mirror of the
   * output-stream error handling in shell.ts. Temp-file + rename keeps
   * readers from ever seeing a half-written JSON document.
   */
  private writeStatusFile(entry: ShellTask): boolean {
    const statusPath = statusFilePathFor(entry.outputFile);
    const cappedCommand = truncateSidecarField(
      entry.command,
      MAX_SIDECAR_COMMAND_CHARS,
    );
    const payload: Record<string, unknown> = {
      id: entry.id,
      status: entry.status,
      command: cappedCommand,
      cwd: entry.cwd,
      startTime: new Date(entry.startTime).toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (entry.description && entry.description !== entry.command) {
      payload['description'] = truncateSidecarField(
        entry.description,
        MAX_SIDECAR_DESCRIPTION_CHARS,
      );
    }
    if (entry.toolUseId !== undefined) payload['toolUseId'] = entry.toolUseId;
    if (entry.ownerAgentId !== undefined)
      payload['ownerAgentId'] = entry.ownerAgentId;
    if (entry.ownerPromptId !== undefined)
      payload['ownerPromptId'] = entry.ownerPromptId;
    if (entry.ownerCallId !== undefined)
      payload['ownerCallId'] = entry.ownerCallId;
    if (entry.ownerRecordUuid !== undefined)
      payload['ownerRecordUuid'] = entry.ownerRecordUuid;
    if (entry.pid !== undefined) payload['pid'] = entry.pid;
    if (entry.endTime !== undefined) {
      payload['endTime'] = new Date(entry.endTime).toISOString();
    }
    if (entry.exitCode !== undefined) payload['exitCode'] = entry.exitCode;
    if (entry.signal !== undefined) payload['signal'] = entry.signal;
    if (entry.interruptedBy) payload['interruptedBy'] = entry.interruptedBy;
    if (entry.error !== undefined) payload['error'] = entry.error;
    try {
      // 0o600 + forceMode + noFollow: the sidecar embeds the full
      // `command`, so it matches the credential write sites' posture.
      // forceMode heals a looser pre-existing file back to 0o600;
      // noFollow refuses to write through a pre-placed symlink.
      atomicWriteFileSync(statusPath, serializeBoundedSidecar(payload), {
        flush: false,
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
      return true;
    } catch (error) {
      debugLogger.warn(
        `status sidecar write failed for shell ${entry.shellId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  private fireRegister(entry: ShellTask): void {
    if (!this.registerCallback) return;
    try {
      this.registerCallback(entry);
    } catch (error) {
      // Subscriber failure must not poison the registry — the spawn path
      // has already happened. Swallow + continue so the entry remains
      // observable via `getAll()` / `get()`.
      debugLogger.error('register callback failed:', error);
    }
  }

  private fireStatusChange(entry?: ShellTask): void {
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('statusChange callback failed:', error);
    }
  }

  private emitNotification(entry: ShellTask): void {
    if (entry.notified) return;

    const targets = entry.ownerAgentId
      ? [entry.ownerAgentId, ...(entry.ownerAncestorAgentIds ?? [])]
      : [];
    if (
      !this.notificationCallback &&
      !targets.some((id) => this.agentNotificationCallbacks.has(id))
    ) {
      debugLogger.debug(
        `Notification left eligible for shell ${entry.shellId}: no callback registered`,
      );
      return;
    }

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';
    const commandLabel = truncateNotificationLabel(
      entry.description || entry.command,
    );
    const commandForModel = truncateCommandForModel(entry.command);
    const displayText = `Background shell "${commandLabel}" ${statusText}.`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.shellId)}</task-id>`,
      '<kind>shell</kind>',
      `<status>${escapeXml(entry.status)}</status>`,
      `<summary>Shell command "${escapeXml(commandLabel)}" ${statusText}.</summary>`,
      commandForModel.truncated
        ? `<command truncated="true">${escapeXml(commandForModel.text)}</command>`
        : `<command>${escapeXml(commandForModel.text)}</command>`,
      `<cwd>${escapeXml(stripDisplayControlChars(entry.cwd))}</cwd>`,
    ];
    if (entry.pid !== undefined) {
      xmlParts.push(`<pid>${entry.pid}</pid>`);
    }
    if (entry.exitCode !== undefined) {
      xmlParts.push(`<exit-code>${entry.exitCode}</exit-code>`);
    }
    if (entry.signal !== undefined) {
      xmlParts.push(`<signal>${escapeXml(String(entry.signal))}</signal>`);
    }
    if (entry.endTime !== undefined) {
      xmlParts.push(
        `<completed-at>${new Date(entry.endTime).toISOString()}</completed-at>`,
      );
    }
    if (entry.error) {
      xmlParts.push(
        `<result>${escapeXml(stripDisplayControlChars(entry.error))}</result>`,
      );
    }
    const outputTail = readBackgroundShellOutputTail(entry.outputFile);
    if (outputTail) {
      if ('error' in outputTail) {
        xmlParts.push(`<output-tail error="unreadable" />`);
      } else {
        xmlParts.push(
          `<output-tail truncated="${outputTail.truncated ? 'true' : 'false'}">${escapeXml(outputTail.text)}</output-tail>`,
        );
      }
    }
    xmlParts.push(
      `<output-file>${escapeXml(stripDisplayControlChars(entry.outputFile))}</output-file>`,
      '</task-notification>',
    );

    const meta: ShellNotificationMeta = {
      shellId: entry.shellId,
      status: entry.status,
      exitCode: entry.exitCode,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
      toolUseId: entry.toolUseId,
    };
    const modelText = xmlParts.join('\n');

    // Claim before calling out: reattaching the session synchronously
    // replays all unclaimed terminal shells. Release only if nobody accepts.
    entry.notified = true;
    const generation = this.sessionGeneration;
    // Keep the original payload even if the terminal entry is evicted. A
    // deferred hand-back resumes *after* this owner and consults live routes.
    const deliver = (start: number): void => {
      if (generation !== this.sessionGeneration) return;
      for (let i = start; i < targets.length; i++) {
        const agentId = targets[i];
        const callback = this.agentNotificationCallbacks.get(agentId);
        if (!callback) continue;
        let active = true;
        const fallback = () => {
          if (!active) return;
          active = false;
          deliver(i + 1);
        };
        try {
          if (callback(displayText, modelText, meta, fallback)) return;
        } catch (error) {
          debugLogger.error(
            `Failed to deliver shell ${entry.shellId} notification to agent ${agentId}:`,
            error,
          );
        }
        if (!active || generation !== this.sessionGeneration) return;
        active = false;
      }
      if (!this.notificationCallback) {
        entry.notified = false;
        debugLogger.debug(
          `Notification left eligible for shell ${entry.shellId}: no owner accepted it and no session callback is registered`,
        );
        return;
      }

      try {
        this.notificationCallback(displayText, modelText, meta);
      } catch (error) {
        debugLogger.error(
          `Failed to emit shell notification for shell ${entry.shellId}:`,
          error,
        );
      }
    };
    deliver(0);
  }

  /**
   * Request cancellation without marking the entry terminal.
   *
   * Triggers the entry's AbortController so the spawn handler can tear the
   * process down, but leaves `status='running'` until the settle path
   * observes the abort and records the real exit moment + outcome via
   * `complete()` / `fail()` / `cancel()`. This keeps the registry honest:
   * a cancelled shell only shows its terminal `endTime` once the process
   * has actually drained, and a cancel-vs-exit race can't permanently hide
   * a real completed/failed result.
   *
   * Used by the `task_stop` tool path; the immediate-mark `cancel()` above
   * is reserved for `abortAll()` / shutdown, where the CLI process is
   * tearing down anyway and there is no settle handler to wait for.
   *
   * Idempotent: no-op on entries that aren't `running`.
   */
  requestCancel(
    shellId: string,
    interruptedBy?: ShellTask['interruptedBy'],
    abortReason?: typeof FORCE_STOP_SHELL,
  ): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    if (this.pendingExitSettlers.has(entry)) {
      // The child already exited and only stream flush remains. Keep the
      // observed outcome instead of aborting into a cancelled status.
      return;
    }
    if (interruptedBy && !entry.abortController.signal.aborted) {
      entry.interruptedBy = interruptedBy;
      // The recovery notice replaces the generic cancellation notification.
      entry.notified = true;
    }
    entry.abortController.abort(abortReason);
  }

  /**
   * Register a one-shot exit settler while a finished child's output stream is
   * still flushing. Kept outside `ShellTask` so public task records stay pure
   * data.
   */
  registerPendingExitSettler(shellId: string, settle: () => void): () => void {
    const entry = this.entries.get(shellId);
    let settled = false;
    const runOnce = () => {
      if (settled) return;
      settled = true;
      if (entry && this.pendingExitSettlers.get(entry) === runOnce) {
        this.pendingExitSettlers.delete(entry);
      }
      settle();
    };
    if (entry && entry.status === 'running') {
      this.pendingExitSettlers.set(entry, runOnce);
    }
    return runOnce;
  }

  /**
   * Drops every in-memory entry without touching spawned processes.
   *
   * Callers must only use this after verifying that no running managed shell
   * from the current session still exists.
   */
  reset(): void {
    this.sessionGeneration++;
    this.agentNotificationCallbacks.clear();
    const firstEntry = this.entries.values().next().value as
      | ShellTask
      | undefined;
    if (!firstEntry) return;
    this.entries.clear();
    this.fireStatusChange(firstEntry);
  }

  /**
   * Settle entries whose child already exited while only output flush is
   * pending, leaving still-running shells untouched.
   */
  settlePendingExits(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.pendingExitSettlers.get(entry)?.();
    }
  }

  /**
   * Cancel every still-running entry. Called on session/Config shutdown so
   * background shells don't outlive the CLI process and leak orphaned
   * children. Symmetric with `BackgroundTaskRegistry.abortAll()` for the
   * subagent path.
   *
   * Settles each entry inline, then fires `pruneTerminalEntries` and the
   * statusChange callback exactly once after the loop. The per-entry
   * `cancel()` path would have triggered both side channels for every
   * running shell — wasteful on shutdown / `/clear` where the only
   * current subscriber just re-pulls the registry regardless of the entry
   * argument.
   */
  abortAll(reason?: ShellTask['interruptedBy']): void {
    const endTime = Date.now();
    let lastCancelled: BackgroundShellEntry | undefined;
    for (const entry of Array.from(this.entries.values())) {
      if (entry.status !== 'running') continue;
      const settlePendingExit = this.pendingExitSettlers.get(entry);
      if (settlePendingExit) {
        settlePendingExit();
        continue;
      }
      if (reason && !entry.abortController.signal.aborted) {
        entry.interruptedBy = reason;
      }
      const written = this.settleAsCancelled(entry, endTime);
      // Suppressed, not deferred: marking the entry notified is what keeps a
      // later rebind from replaying a shutdown cancellation, and matches the
      // sibling registries' `abortAll({ notify: false })` handling.
      if (written || !entry.interruptedBy) {
        entry.notified = true;
      } else {
        this.emitNotification(entry);
      }
      lastCancelled = entry;
    }
    if (!lastCancelled) return;
    this.pruneTerminalEntries();
    // The current subscriber re-pulls the registry, so passing the last
    // cancelled entry here is informational only — any of the just-cancelled
    // entries would be equally valid as the "what changed" signal.
    this.fireStatusChange(lastCancelled);
  }
}
