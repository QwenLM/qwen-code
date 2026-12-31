/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import {
  lstat,
  mkdir,
  opendir,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { RequestError, type SessionUpdate } from '@agentclientprotocol/sdk';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { ProjectedChatRecord } from '@qwen-code/acp-protocol/transcript/index.js';
import { isSafeSessionFileStem, type BashUnifiedTask } from '@qwen-code/core';
import {
  asWireRecord,
  protocolEntry,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export const MAX_SHELL_STATUS_SIDECAR_BYTES = 64 * 1024;
const MAX_SIDECAR_COMMAND_CHARS = 32 * 1024;
const MAX_SIDECAR_DESCRIPTION_CHARS = 4 * 1024;
const SIDECAR_TRUNCATION_SUFFIX = '... [truncated]';
const VALID_SHELL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SHELL_STATUS_PATTERN = /^shell-([A-Za-z0-9_-]{1,128})\.status$/;
const SHELL_REPORTED_PATTERN = /^shell-([A-Za-z0-9_-]{1,128})\.reported$/;

const SIDECAR_DISPLAY_FIELDS = [
  'command',
  'description',
  'cwd',
  'outputFile',
] as const;
export const SIDECAR_IDENTITY_FIELDS = [
  'ownerCallId',
  'toolUseId',
  'ownerAgentId',
] as const;
export type SidecarIdentityField = (typeof SIDECAR_IDENTITY_FIELDS)[number];
const SIDECAR_IDENTITY_FIELD_SET = new Set<string>(SIDECAR_IDENTITY_FIELDS);

export type ShellInterruptionReason = 'daemon_shutdown' | 'session_close';

export interface PersistedInterruptedShellSidecar {
  readonly id: string;
  readonly status: 'cancelled';
  readonly interruptedBy: ShellInterruptionReason;
  readonly command: string;
  readonly description: string;
  readonly cwd: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly outputFile?: string;
  readonly toolUseId?: string;
  readonly ownerAgentId?: string;
  readonly ownerCallId?: string;
  readonly truncatedIds?: readonly SidecarIdentityField[];
}

export interface InterruptedShellNotice {
  readonly taskId: string;
  readonly displayText: string;
  readonly backgroundTask: {
    readonly taskId: string;
    readonly kind: 'shell';
    readonly status: 'cancelled';
    readonly toolUseId?: string;
    readonly displayOnly: true;
  };
  readonly update: SessionUpdate;
}

export interface RecoveredShellControllerHost {
  isTrustedParent(): boolean;
  isLive(sessionId: string): boolean;
  getProjectTempDir(sessionId: string): string | undefined;
  getCanonicalSessionId?(sessionId: string): string | undefined;
}

export type RecoveredShellHandlerEntry = ProtocolHandlerEntry<
  typeof SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered
>;

export interface RecoveredShellController {
  handlers(): RecoveredShellHandlerEntry[];
  deferReported(sessionId: string, taskId: string): void;
  flushDelivered(params: Record<string, unknown>): Promise<{ flushed: number }>;
  cleanupSession(sessionId: string): void;
  dispose(): void;
}

function resolveSessionShellDir(
  projectTempDir: string,
  sessionId: string,
): { root: string; dir: string } | undefined {
  if (!projectTempDir || !isSafeSessionFileStem(sessionId)) {
    return undefined;
  }
  const root = path.resolve(projectTempDir, 'background-shells');
  const dir = path.resolve(root, sessionId);
  if (path.dirname(dir) !== root) return undefined;
  return { root, dir };
}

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
    if (minBytes > MAX_SHELL_STATUS_SIDECAR_BYTES) {
      continue;
    }
    let lo = 0;
    let hi = raw.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      payload[key] = truncateSidecarField(raw, mid);
      if (
        Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8') <=
        MAX_SHELL_STATUS_SIDECAR_BYTES
      ) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    payload[key] = truncateSidecarField(raw, lo);
    const json = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(json, 'utf8') <= MAX_SHELL_STATUS_SIDECAR_BYTES) {
      return json;
    }
  }
  return null;
}

export function serializeBoundedShellSidecar(
  payload: Record<string, unknown>,
): string {
  const json = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(json, 'utf8') <= MAX_SHELL_STATUS_SIDECAR_BYTES) {
    return json;
  }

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

export async function writeInterruptedShellSidecar(options: {
  readonly projectTempDir: string;
  readonly sessionId: string;
  readonly task: BashUnifiedTask;
  readonly cwd: string;
  readonly interruptedBy: ShellInterruptionReason;
  readonly endTime?: number;
  readonly ownerCallId?: string;
}): Promise<boolean> {
  const { projectTempDir, sessionId, task, cwd, interruptedBy, ownerCallId } =
    options;
  if (!VALID_SHELL_ID_PATTERN.test(task.id)) return false;
  const resolved = resolveSessionShellDir(projectTempDir, sessionId);
  if (!resolved) return false;
  const { root, dir } = resolved;

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(root);
    const dirStat = await lstat(dir);
    if (!rootStat.isDirectory() || !dirStat.isDirectory()) return false;

    const statusPath = path.resolve(dir, `shell-${task.id}.status`);
    if (path.dirname(statusPath) !== dir) return false;

    try {
      const existing = await lstat(statusPath);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }

    const payload: Record<string, unknown> = {
      id: task.id,
      status: 'cancelled',
      interruptedBy,
      command: truncateSidecarField(
        task.command || '',
        MAX_SIDECAR_COMMAND_CHARS,
      ),
      description: truncateSidecarField(
        task.description || task.command || '',
        MAX_SIDECAR_DESCRIPTION_CHARS,
      ),
      cwd,
      startTime: task.startTime,
      endTime: options.endTime ?? task.endTime ?? Date.now(),
      ...(task.outputPath ? { outputFile: task.outputPath } : {}),
      ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
      ...(task.ownerAgentId ? { ownerAgentId: task.ownerAgentId } : {}),
      ...(ownerCallId ? { ownerCallId } : {}),
    };

    const content = serializeBoundedShellSidecar(payload);
    if (Buffer.byteLength(content, 'utf8') > MAX_SHELL_STATUS_SIDECAR_BYTES) {
      return false;
    }
    const tmpPath = path.resolve(
      dir,
      `.shell-${task.id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    await writeFile(tmpPath, content, { mode: 0o600, flag: 'wx' });
    try {
      await rename(tmpPath, statusPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    return true;
  } catch {
    return false;
  }
}

export async function removeInterruptedShellSidecar(
  projectTempDir: string,
  sessionId: string,
  taskId: string,
): Promise<void> {
  if (!VALID_SHELL_ID_PATTERN.test(taskId)) return;
  const resolved = resolveSessionShellDir(projectTempDir, sessionId);
  if (!resolved) return;
  const statusPath = path.resolve(resolved.dir, `shell-${taskId}.status`);
  if (path.dirname(statusPath) !== resolved.dir) return;
  try {
    const stat = await lstat(statusPath);
    if (!stat.isFile()) return;
    await unlink(statusPath);
  } catch {
    // Best-effort cleanup.
  }
}

export function readInterruptedShellSidecar(
  dir: string,
  taskId: string,
): PersistedInterruptedShellSidecar | null {
  if (!VALID_SHELL_ID_PATTERN.test(taskId)) return null;
  const resolvedDir = path.resolve(dir);
  const statusPath = path.resolve(resolvedDir, `shell-${taskId}.status`);
  if (path.dirname(statusPath) !== resolvedDir) return null;

  let fd: number | undefined;
  try {
    const pre = lstatSync(statusPath);
    if (pre.isSymbolicLink() || !pre.isFile()) return null;

    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(statusPath, flags);
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_SHELL_STATUS_SIDECAR_BYTES
    ) {
      return null;
    }
    if (stat.dev !== pre.dev || stat.ino !== pre.ino) {
      return null;
    }

    const raw = readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (parsed['id'] !== taskId || parsed['status'] !== 'cancelled') {
      return null;
    }
    const interruptedBy = parsed['interruptedBy'];
    if (
      interruptedBy !== 'daemon_shutdown' &&
      interruptedBy !== 'session_close'
    ) {
      return null;
    }
    const command =
      typeof parsed['command'] === 'string' ? parsed['command'] : '';
    const description =
      typeof parsed['description'] === 'string'
        ? parsed['description']
        : command;
    const cwd = typeof parsed['cwd'] === 'string' ? parsed['cwd'] : '';
    const startTime =
      typeof parsed['startTime'] === 'number' &&
      Number.isFinite(parsed['startTime'])
        ? parsed['startTime']
        : 0;
    const endTime =
      typeof parsed['endTime'] === 'number' &&
      Number.isFinite(parsed['endTime'])
        ? parsed['endTime']
        : startTime;
    const rawTruncatedIds = Array.isArray(parsed['truncatedIds'])
      ? parsed['truncatedIds'].filter(
          (item): item is SidecarIdentityField =>
            typeof item === 'string' && SIDECAR_IDENTITY_FIELD_SET.has(item),
        )
      : undefined;

    return {
      id: taskId,
      status: 'cancelled',
      interruptedBy,
      command,
      description,
      cwd,
      startTime,
      endTime,
      ...(typeof parsed['outputFile'] === 'string'
        ? { outputFile: parsed['outputFile'] }
        : {}),
      ...(typeof parsed['toolUseId'] === 'string'
        ? { toolUseId: parsed['toolUseId'] }
        : {}),
      ...(typeof parsed['ownerAgentId'] === 'string'
        ? { ownerAgentId: parsed['ownerAgentId'] }
        : {}),
      ...(typeof parsed['ownerCallId'] === 'string'
        ? { ownerCallId: parsed['ownerCallId'] }
        : {}),
      ...(rawTruncatedIds && rawTruncatedIds.length > 0
        ? { truncatedIds: rawTruncatedIds }
        : {}),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

export async function markInterruptedShellReported(
  projectTempDir: string,
  sessionId: string,
  taskId: string,
): Promise<boolean> {
  if (!VALID_SHELL_ID_PATTERN.test(taskId)) return false;
  const resolved = resolveSessionShellDir(projectTempDir, sessionId);
  if (!resolved) return false;
  const { root, dir } = resolved;

  try {
    const rootStat = await lstat(root);
    const dirStat = await lstat(dir);
    if (!rootStat.isDirectory() || !dirStat.isDirectory()) return false;

    const reportedPath = path.resolve(dir, `shell-${taskId}.reported`);
    if (path.dirname(reportedPath) !== dir) return false;

    await writeFile(reportedPath, '1\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return true;
    }
    return false;
  }
}

function collectActiveTranscriptToolCallIds(
  records: readonly ProjectedChatRecord[],
): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (record.type === 'assistant') {
      for (const part of record.message?.parts ?? []) {
        if (typeof part.functionCall?.id === 'string' && part.functionCall.id) {
          ids.add(part.functionCall.id);
        }
      }
    } else if (record.type === 'tool_result') {
      if (
        typeof record.toolCallResult?.callId === 'string' &&
        record.toolCallResult.callId
      ) {
        ids.add(record.toolCallResult.callId);
      }
      for (const part of record.message?.parts ?? []) {
        if (
          typeof part.functionResponse?.id === 'string' &&
          part.functionResponse.id
        ) {
          ids.add(part.functionResponse.id);
        }
      }
    }
  }
  return ids;
}

export async function collectInterruptedShells(options: {
  readonly projectTempDir: string;
  readonly sessionId: string;
  readonly activeTranscriptRecords?: readonly ProjectedChatRecord[];
  readonly loadActiveTranscriptRecords?: () => Promise<
    readonly ProjectedChatRecord[] | undefined
  >;
}): Promise<InterruptedShellNotice[]> {
  const {
    projectTempDir,
    sessionId,
    activeTranscriptRecords,
    loadActiveTranscriptRecords,
  } = options;
  const resolved = resolveSessionShellDir(projectTempDir, sessionId);
  if (!resolved) return [];
  const { root, dir } = resolved;

  const notices: InterruptedShellNotice[] = [];
  try {
    const rootStat = await lstat(root);
    const dirStat = await lstat(dir);
    if (!rootStat.isDirectory() || !dirStat.isDirectory()) return notices;

    const reported = new Set<string>();
    const statusIds: string[] = [];
    for await (const entry of await opendir(dir)) {
      if (!entry.isFile()) continue;
      const reportedMatch = SHELL_REPORTED_PATTERN.exec(entry.name);
      if (reportedMatch?.[1]) {
        reported.add(reportedMatch[1]);
        continue;
      }
      const statusMatch = SHELL_STATUS_PATTERN.exec(entry.name);
      if (statusMatch?.[1]) {
        statusIds.push(statusMatch[1]);
      }
    }
    statusIds.sort();

    let loadedTranscriptRecords = activeTranscriptRecords;
    let transcriptRecordsLoaded = activeTranscriptRecords !== undefined;
    let activeToolCallIds: Set<string> | undefined;
    for (const taskId of statusIds) {
      if (reported.has(taskId)) continue;
      const sidecar = readInterruptedShellSidecar(dir, taskId);
      if (!sidecar) continue;

      const truncatedIds = new Set(sidecar.truncatedIds);
      const hasTruncatedToolUseId = truncatedIds.has('toolUseId');
      const hasTruncatedOwnerId =
        truncatedIds.has('ownerAgentId') || truncatedIds.has('ownerCallId');
      const anchorCallId =
        sidecar.ownerAgentId !== undefined
          ? !hasTruncatedOwnerId
            ? sidecar.ownerCallId
            : undefined
          : !hasTruncatedToolUseId
            ? sidecar.toolUseId
            : undefined;
      if (anchorCallId !== undefined) {
        if (!transcriptRecordsLoaded && loadActiveTranscriptRecords) {
          transcriptRecordsLoaded = true;
          loadedTranscriptRecords = await loadActiveTranscriptRecords();
        }
        if (loadedTranscriptRecords !== undefined) {
          activeToolCallIds ??= collectActiveTranscriptToolCallIds(
            loadedTranscriptRecords,
          );
          // A rewind removes the launching tool call (or root delegation call
          // for a subagent-owned shell) from the active chain while the sidecar
          // remains on disk; do not resurface rewound shells.
          if (
            loadedTranscriptRecords.length > 0 &&
            !activeToolCallIds.has(anchorCallId)
          ) {
            continue;
          }
        }
      }

      const reasonText =
        sidecar.interruptedBy === 'daemon_shutdown'
          ? 'daemon shutdown'
          : 'session close';
      const displayText = `Background shell ${taskId} was interrupted by ${reasonText}.`;
      const backgroundTask = {
        taskId,
        kind: 'shell' as const,
        status: 'cancelled' as const,
        ...(sidecar.toolUseId !== undefined && !hasTruncatedToolUseId
          ? { toolUseId: sidecar.toolUseId }
          : {}),
        displayOnly: true as const,
      };
      notices.push({
        taskId,
        displayText,
        backgroundTask,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: displayText },
          _meta: {
            source: 'background_task_completed',
            [META_KEYS.discreteMessage]: true,
            backgroundTask,
          },
        },
      });
    }
  } catch {
    return notices;
  }
  return notices;
}

export function createRecoveredShellController(
  host: RecoveredShellControllerHost,
): RecoveredShellController {
  const pendingBySession = new Map<string, Set<string>>();

  const deferReported = (sessionId: string, taskId: string): void => {
    const key = normalizeSessionId(sessionId);
    let pending = pendingBySession.get(key);
    if (!pending) {
      pending = new Set<string>();
      pendingBySession.set(key, pending);
    }
    pending.add(taskId);
  };

  const flushDelivered = async (
    params: Record<string, unknown>,
  ): Promise<{ readonly flushed: number }> => {
    if (!host.isTrustedParent()) {
      throw RequestError.invalidParams(
        undefined,
        'This operation requires a trusted private ACP parent',
      );
    }
    const rawSessionId = params['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const rawTaskIds = params['taskIds'];
    if (
      rawTaskIds !== undefined &&
      (!Array.isArray(rawTaskIds) ||
        !rawTaskIds.every(
          (taskId) => typeof taskId === 'string' && taskId.length > 0,
        ))
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid taskIds');
    }

    const sessionKey = normalizeSessionId(rawSessionId);
    if (!host.isLive(rawSessionId) && !host.isLive(sessionKey)) {
      return { flushed: 0 };
    }
    const pending = pendingBySession.get(sessionKey);
    if (!pending || pending.size === 0) {
      return { flushed: 0 };
    }

    const projectTempDir =
      host.getProjectTempDir(rawSessionId) ??
      host.getProjectTempDir(sessionKey);
    if (!projectTempDir) {
      return { flushed: 0 };
    }
    const canonicalSessionId =
      host.getCanonicalSessionId?.(rawSessionId) ??
      host.getCanonicalSessionId?.(sessionKey) ??
      sessionKey;

    const taskIds = rawTaskIds as readonly string[] | undefined;
    const targets = taskIds
      ? [...new Set(taskIds)].filter((taskId) => pending.has(taskId))
      : [...pending];
    if (targets.length === 0) {
      return { flushed: 0 };
    }

    let flushed = 0;
    for (const taskId of targets) {
      if (
        await markInterruptedShellReported(
          projectTempDir,
          canonicalSessionId,
          taskId,
        )
      ) {
        pending.delete(taskId);
        flushed += 1;
      }
    }
    if (pending.size === 0) {
      pendingBySession.delete(sessionKey);
    }
    return { flushed };
  };

  return {
    handlers: () => [
      protocolEntry(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        (params) => flushDelivered(asWireRecord(params)),
      ),
    ],
    deferReported,
    flushDelivered,
    cleanupSession(sessionId) {
      pendingBySession.delete(normalizeSessionId(sessionId));
    },
    dispose() {
      pendingBySession.clear();
    },
  };
}
