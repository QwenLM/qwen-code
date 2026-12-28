/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per-agent transcript for background subagents.
 *
 * Each background subagent produces two sibling files under
 * `<projectDir>/subagents/<sessionId>/`:
 *
 *   agent-<id>.jsonl       — canonical, ChatRecord-shaped event log;
 *                            the model reads this via read_file to check
 *                            in-flight progress and <output-file> in the
 *                            notification XML points here
 *   agent-<id>.meta.json   — sidecar with agentType, description, parent
 *                            session/agent IDs, createdAt
 *   agent-<id>.jsonl.stream — transient live text, removed when the writer
 *                            closes
 */

import {
  TOOL_LIFECYCLE_DRAIN_MS,
  type ToolLifecycleEvent,
} from '../telemetry/tool-lifecycle.js';
import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AgentEventType,
  type AgentEventEmitter,
  type AgentToolCallEvent,
  type AgentToolOutputUpdateEvent,
  type AgentToolResponsesFinalizedEvent,
  type AgentRoundTextEvent,
  type AgentStreamTextEvent,
  type AgentExternalMessageEvent,
} from './runtime/agent-events.js';
import type {
  AgentBootstrapRecordPayload,
  ChatRecord,
} from '../services/chatRecordingService.js';
import { ToolNames } from '../tools/tool-names.js';
import { MAX_SUBAGENT_DEPTH_LIMIT } from '../config/subagent-limits.js';
import type { Config, SandboxConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import { sanitizeFilenameComponent } from '../utils/paths.js';
import { getCachedGitBranch } from '../utils/gitUtils.js';
import { _recoverObjectsFromLine } from '../utils/jsonl-utils.js';
import {
  openSyncNoFollow,
  openSyncNoFollowWrite,
  UNVERIFIABLE_IDENTITY_CODE,
} from '../utils/no-follow-open.js';
import type { Content } from '@google/genai';
import type { SubagentExecutorSpec } from '../subagents/types.js';
import type {
  AgentCompletionStats,
  BackgroundActivity,
} from './background-tasks.js';

const debugLogger = createDebugLogger('AGENT_TRANSCRIPT');
const MAX_PENDING_STREAM_BYTES = 64 * 1024;
// Kept in sync by hand with MAX_RECENT_ACTIVITIES in background-tasks.ts.
// That module imports patchAgentMeta from this one, so importing the constant
// back would turn a type-only edge into a runtime import cycle.
const MAX_PERSISTED_RECENT_ACTIVITIES = 10;

export { sanitizeFilenameComponent } from '../utils/paths.js';

/** Root dir holding every session's subagent transcripts: `<projectDir>/subagents/`. */
export function getSubagentsRootDir(projectDir: string): string {
  return path.join(projectDir, 'subagents');
}

/**
 * Returns the directory holding all subagent transcripts for a given session.
 * Layout: `<projectDir>/subagents/<sessionId>/`.
 *
 * TODO: this path is part of the model-facing contract via `<output-file>` in
 * the task-notification XML. When a second background task kind lands (e.g. a
 * shell pool), migrate to `<projectDir>/tasks/<sessionId>/<kind>-<id>.jsonl`
 * so the namespace generalizes. Update `read-file.ts` auto-allow accordingly.
 */
export function getSubagentSessionDir(
  projectDir: string,
  sessionId: string,
): string {
  // Sanitize sessionId defensively (UUIDs are safe; resumed/external IDs
  // could carry path-traversal bytes).
  return path.join(
    getSubagentsRootDir(projectDir),
    sanitizeFilenameComponent(sessionId),
  );
}

/** Returns the canonical JSONL transcript path. */
export function getAgentJsonlPath(
  projectDir: string,
  sessionId: string,
  agentId: string,
): string {
  return path.join(
    getSubagentSessionDir(projectDir, sessionId),
    `agent-${sanitizeFilenameComponent(agentId)}.jsonl`,
  );
}

/** Returns the sidecar metadata file path. */
export function getAgentMetaPath(
  projectDir: string,
  sessionId: string,
  agentId: string,
): string {
  return path.join(
    getSubagentSessionDir(projectDir, sessionId),
    `agent-${sanitizeFilenameComponent(agentId)}.meta.json`,
  );
}

export interface AgentMeta {
  agentId: string;
  agentType: string;
  description: string;
  /** SessionId of the user session that launched this agent. */
  parentSessionId: string;
  /** Tool call in the parent session that launched this agent. */
  toolUseId?: string;
  /** Root turn at launch, including when this agent was started by a child. */
  rootPromptId?: string;
  /** AgentId of the launching subagent for nested forks; null for top-level. */
  parentAgentId: string | null;
  /** ISO 8601 creation time. */
  createdAt: string;
  /**
   * Persisted lifecycle status. Background-resume discovery treats
   * `running` as resumable work that was interrupted by process exit.
   */
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  /**
   * Whether the original launch ran asynchronously. Completed entries are
   * restored only when this is explicitly true so legacy foreground sidecars
   * are never exposed as reusable background agents.
   */
  isBackgrounded?: boolean;
  /** Workflow children have no background registry entry to attest liveness. */
  workflowOwner?: { pid: number; hostname: string };
  /** Container launches use this legacy field so older readers refuse resume. */
  isolation?: 'worktree' | 'container';
  executionBackend?: 'container';
  workspaceIsolation?: 'worktree';
  /** ISO 8601 timestamp of the latest lifecycle transition. */
  lastUpdatedAt?: string;
  /** Resolved approval mode used when the agent was launched. */
  resolvedApprovalMode?: string;
  /** Set at launch for a run that is never continued: a restart restores
   * it as a task that cannot be resumed, for this reason. */
  resumeBlockedReason?: string;
  /**
   * Immutable launch-time execution policy for a restricted fork.
   * Legacy absence allows every tool except the mandatory interaction-tool
   * exclusion; an empty list means deny-all.
   */
  executionAllowedTools?: string[];
  /**
   * Launch-time per-agent tool blocklist of a fork, persisted beside
   * `executionAllowedTools`: the resume path rebuilds the fork's toolConfig
   * from this sidecar alone, so dropping it would let a backgrounded fork
   * resume past the blocklist — the only thing bounding a wildcard allowlist
   * entry such as `mcp__*`. Legacy absence means no blocklist.
   */
  disallowedTools?: string[];
  /** Launch-time CLI/runtime flags that should survive process restart. */
  persistedCliFlags?: AgentPersistedCliFlags;
  /** Canonical subagent config name used to recreate this agent. */
  subagentName?: string;
  /** External launch provenance; transcript replay cannot restore its session. */
  executor?: SubagentExecutorSpec['kind'];
  /** UI hint preserved for resumed task rows. */
  agentColor?: string;
  /** Number of explicit resume attempts performed so far. */
  resumeCount?: number;
  /**
   * Nesting depth at launch time; restored on background/foreground resume
   * via {@link normalizeResumedAgentDepth} — never trust the raw value.
   */
  depth?: number;
  /**
   * Concrete model ID this agent runs with. Persisted so a process-restart
   * recovery can enforce per-model concurrency caps on the revive path.
   */
  model?: string;
  /** Last terminal error, if any. */
  lastError?: string;
  /** This run belongs to an opted-in Session Workflow revision. */
  sessionWorkflow?: boolean;
  /** Terminal execution summary, when the run reached a known terminal state. */
  stats?: AgentCompletionStats;
  /** Capped terminal snapshot of the most recent tool activities. */
  recentActivities?: BackgroundActivity[];
}

export interface AgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: AgentMeta['status'];
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface AgentTrace {
  nodes: AgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

const TRACE_WARNING_LIMIT = 20;
export const MAX_AGENT_TRACE_NODES = 2_000;
const TRACE_READ_CONCURRENCY = 8;

export async function readAgentTrace(
  projectDir: string,
  sessionId: string,
  rootAgentId?: string,
): Promise<AgentTrace> {
  const dir = getSubagentSessionDir(projectDir, sessionId);
  const warnings: string[] = [];
  let discovered: string[];
  try {
    discovered = (await fs.promises.readdir(dir))
      .filter((name) => name.endsWith('.meta.json'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { nodes: [], rootAgentIds: [], warnings: [] };
    }
    throw error;
  }

  const fileNames = discovered.slice(0, MAX_AGENT_TRACE_NODES);
  if (discovered.length > MAX_AGENT_TRACE_NODES) {
    warnings.push(
      `Trace contains more than ${MAX_AGENT_TRACE_NODES} metadata files; results were truncated`,
    );
  }

  const metas = new Map<string, AgentMeta>();
  for (
    let offset = 0;
    offset < fileNames.length;
    offset += TRACE_READ_CONCURRENCY
  ) {
    const batch = fileNames.slice(offset, offset + TRACE_READ_CONCURRENCY);
    await Promise.all(
      batch.map(async (fileName) => {
        try {
          const parsed = JSON.parse(
            await fs.promises.readFile(path.join(dir, fileName), 'utf8'),
          ) as AgentMeta;
          if (
            typeof parsed.agentId !== 'string' ||
            parsed.agentId.length === 0 ||
            typeof parsed.agentType !== 'string' ||
            typeof parsed.description !== 'string' ||
            typeof parsed.createdAt !== 'string' ||
            !Number.isFinite(Date.parse(parsed.createdAt)) ||
            (parsed.parentAgentId !== null &&
              typeof parsed.parentAgentId !== 'string') ||
            (parsed.toolUseId !== undefined &&
              typeof parsed.toolUseId !== 'string') ||
            (parsed.depth !== undefined && !Number.isFinite(parsed.depth)) ||
            (parsed.status !== undefined &&
              ![
                'running',
                'paused',
                'completed',
                'failed',
                'cancelled',
              ].includes(parsed.status)) ||
            (parsed.lastUpdatedAt !== undefined &&
              (typeof parsed.lastUpdatedAt !== 'string' ||
                !Number.isFinite(Date.parse(parsed.lastUpdatedAt)))) ||
            (parsed.lastError !== undefined &&
              typeof parsed.lastError !== 'string') ||
            parsed.parentSessionId !== sessionId ||
            path.basename(
              getAgentMetaPath(projectDir, sessionId, parsed.agentId),
            ) !== fileName
          ) {
            throw new Error('invalid agent metadata identity');
          }
          metas.set(parsed.agentId, parsed);
        } catch (error) {
          if (warnings.length < TRACE_WARNING_LIMIT) {
            warnings.push(
              `${fileName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }),
    );
  }

  const nodes = [...metas.values()]
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.agentId.localeCompare(right.agentId),
    )
    .map((meta): AgentTraceNode => {
      let cursor = meta;
      const lineage: string[] = [];
      const positions = new Map<string, number>();
      let lineageState: AgentTraceNode['lineageState'] = 'complete';
      let cycleRoot: string | undefined;
      while (cursor.parentAgentId !== null) {
        const previousPosition = positions.get(cursor.agentId);
        if (previousPosition !== undefined) {
          lineageState = 'cycle';
          cycleRoot = [...lineage.slice(previousPosition)].sort()[0];
          break;
        }
        positions.set(cursor.agentId, lineage.length);
        lineage.push(cursor.agentId);
        const parent = metas.get(cursor.parentAgentId);
        if (!parent) {
          lineageState = 'orphaned';
          break;
        }
        cursor = parent;
      }
      const resolvedRoot =
        lineageState === 'cycle'
          ? (cycleRoot ?? cursor.agentId)
          : cursor.agentId;
      return {
        agentId: meta.agentId,
        agentType: meta.agentType,
        description: meta.description,
        parentSessionId: meta.parentSessionId,
        parentAgentId: meta.parentAgentId,
        rootAgentId: resolvedRoot,
        ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
        ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
        ...(meta.status ? { status: meta.status } : {}),
        createdAt: meta.createdAt,
        ...(meta.lastUpdatedAt ? { lastUpdatedAt: meta.lastUpdatedAt } : {}),
        ...(meta.lastError ? { lastError: meta.lastError } : {}),
        lineageState,
      };
    });
  const filtered = rootAgentId
    ? nodes.filter((node) => node.rootAgentId === rootAgentId)
    : nodes;
  return {
    nodes: filtered,
    rootAgentIds: [...new Set(filtered.map((node) => node.rootAgentId))].sort(),
    warnings,
  };
}

export interface AgentPersistedCliFlags {
  /** Mirrors resolvedApprovalMode; kept here so the restored flag set is explicit. */
  approvalMode?: string;
  bare?: boolean;
  safeMode?: boolean;
  sandbox?: SandboxConfig | null;
  screenReader?: boolean;
  model?: string;
  authType?: string;
  baseUrl?: string;
  maxSessionTurns?: number;
  maxToolCalls?: number;
  /**
   * Launch-time nesting cap. Interprets the persisted `depth` — without it a
   * nested agent launched under a lower cap would resume after restart under
   * the new session's (or default) cap and regain spawn capacity.
   *
   * Always a normalized 1–100 integer when written by this codebase; the
   * resume path still re-normalizes because the sidecar is a plain JSON
   * file a malformed or hand-edited copy of which can carry anything.
   */
  maxSubagentDepth?: number;
}

/**
 * Normalizes a persisted launch depth read from an agent sidecar before it
 * is pinned via the `runWithAgentContext` depthOverride. The sidecar is a
 * plain JSON file, so a malformed or hand-edited value must not mint spawn
 * capacity: a negative depth (or `-1e309`, which parses to -Infinity) would
 * make `canSpawnNestedAgent()` pass for every cap.
 *
 * Absent values return undefined (the resume frame derives its depth as a
 * fresh launch). Anything but an integer within 0–{@link
 * MAX_SUBAGENT_DEPTH_LIMIT} fails CLOSED to the limit: the resumed agent
 * keeps running but cannot spawn — clamping a corrupt value down to 0 would
 * fail open by granting full spawn capacity.
 */
export function normalizeResumedAgentDepth(
  value: number | undefined,
): number | undefined {
  if (value == null) return undefined;
  return Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SUBAGENT_DEPTH_LIMIT
    ? value
    : MAX_SUBAGENT_DEPTH_LIMIT;
}

const OWNER_ONLY_FILE_MODE = 0o600;
const OPEN_CREATE_ATTEMPTS = 8;

/**
 * Refusal raised by the hardening checks below. Carries a `code` so callers
 * that retry I/O can tell a permanent refusal apart from a transient errno:
 * `ELOOP` for an unsafe or swapped target (the same code a no-follow open
 * produces), {@link UNVERIFIABLE_IDENTITY_CODE} when identity was never
 * provable (inode 0).
 */
function transcriptRefusal(
  message: string,
  code: string = 'ELOOP',
): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/**
 * True iff `error` is a permanent refusal (coded `ELOOP` /
 * {@link UNVERIFIABLE_IDENTITY_CODE}) rather than a transient errno
 * (EMFILE/ENOSPC/EBUSY/…) that a later attempt may succeed past.
 */
function isPermanentRefusal(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ELOOP' || code === UNVERIFIABLE_IDENTITY_CODE;
}

function getCurrentProcessUid(): bigint | undefined {
  if (typeof process.geteuid === 'function') {
    return BigInt(process.geteuid());
  }
  if (typeof process.getuid === 'function') {
    return BigInt(process.getuid());
  }
  return undefined;
}

function isSameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    hasVerifiableInode(left.ino) &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function assertSafeTranscriptStats(filePath: string, stats: BigIntStats): void {
  if (!stats.isFile()) {
    throw transcriptRefusal(
      `Refusing to access non-regular transcript path '${filePath}'`,
    );
  }
  if (stats.nlink !== 1n) {
    throw transcriptRefusal(
      `Refusing to access hard-linked transcript path '${filePath}'`,
    );
  }
  if (!hasVerifiableInode(stats.ino)) {
    throw transcriptRefusal(
      `Refusing to access transcript path '${filePath}' with unverifiable inode identity`,
      UNVERIFIABLE_IDENTITY_CODE,
    );
  }
  const expectedUid = getCurrentProcessUid();
  if (expectedUid !== undefined && stats.uid !== expectedUid) {
    throw transcriptRefusal(
      `Refusing to access transcript path '${filePath}' owned by uid ${stats.uid.toString()}`,
    );
  }
}

function assertPathStillNamesHandle(
  filePath: string,
  handleStats: BigIntStats,
): void {
  const pathStats = fs.lstatSync(filePath, { bigint: true });
  if (pathStats.isSymbolicLink()) {
    throw transcriptRefusal(
      `Refusing to access symlinked transcript path '${filePath}'`,
    );
  }
  assertSafeTranscriptStats(filePath, pathStats);
  if (!isSameFile(pathStats, handleStats)) {
    throw transcriptRefusal(
      `Transcript path '${filePath}' changed identity while opening`,
    );
  }
}

function assertSafeReplaceableTarget(filePath: string): void {
  let targetStats: BigIntStats;
  try {
    targetStats = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (targetStats.isSymbolicLink()) {
    throw transcriptRefusal(`Refusing to replace symlink path '${filePath}'`);
  }
  assertSafeTranscriptStats(filePath, targetStats);
}

function tightenExistingFileMode(
  fd: number,
  filePath: string,
  stats: BigIntStats,
): void {
  if (process.platform === 'win32') return;
  const fullMode = Number(stats.mode & 0o7777n);
  if ((fullMode & 0o077) === 0) return;
  const ownerPerm = fullMode & 0o700;
  if ((ownerPerm & 0o200) === 0) {
    throw transcriptRefusal(
      `Refusing to tighten read-only transcript '${filePath}' without owner write permission`,
    );
  }
  fs.fchmodSync(fd, fullMode & ~0o077);
}

function writeAllSync(fd: number, content: string): void {
  const bytes = Buffer.from(content, 'utf8');
  let offset = 0;
  while (offset < bytes.length) {
    offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

/**
 * Best-effort removal of an entry this call just created but could not verify
 * (e.g. the post-create identity check refused it). Only unlinks while the
 * path still PROVABLY names the created entry: a regular, owner-owned,
 * single-link entry whose dev/ino identity is verifiable (non-zero) on both
 * sides and matches. When either inode is unverifiable (an inode-0
 * filesystem) the identity cannot be proven and the entry — possibly swapped
 * in during the open→verify window — is left in place: a zero-byte leftover
 * is recoverable, deleting an entry we cannot prove we created is not.
 */
function unlinkOwnCreatedEntry(
  filePath: string,
  createdStats: BigIntStats,
): void {
  try {
    if (!hasVerifiableInode(createdStats.ino)) return;
    const atPath = fs.lstatSync(filePath, { bigint: true });
    if (!atPath.isFile() || atPath.nlink !== 1n) return;
    if (atPath.dev !== createdStats.dev) return;
    if (!hasVerifiableInode(atPath.ino) || atPath.ino !== createdStats.ino) {
      return;
    }
    const expectedUid = getCurrentProcessUid();
    if (expectedUid !== undefined && atPath.uid !== expectedUid) return;
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup after the write failed.
  }
}

function openHardenedTranscriptSync(
  filePath: string,
  access: 'append' | 'write',
): { fd: number; created: boolean } {
  for (let attempt = 0; attempt < OPEN_CREATE_ATTEMPTS; attempt++) {
    let before: BigIntStats | undefined;
    try {
      before = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (before !== undefined) {
      if (before.isSymbolicLink()) {
        throw transcriptRefusal(
          `Refusing to open symlinked transcript path '${filePath}'`,
        );
      }
      assertSafeTranscriptStats(filePath, before);
      let fd: number;
      try {
        fd = openSyncNoFollowWrite(filePath, {
          access,
          createExclusive: false,
          nonBlocking: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        assertSafeTranscriptStats(filePath, opened);
        if (!isSameFile(before, opened)) {
          throw transcriptRefusal(
            `Transcript path '${filePath}' changed identity while opening`,
          );
        }
        assertPathStillNamesHandle(filePath, opened);
        tightenExistingFileMode(fd, filePath, opened);
        if (access === 'write') {
          fs.ftruncateSync(fd, 0);
        }
        return { fd, created: false };
      } catch (error) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort cleanup; the rejection below is the primary error.
        }
        throw error;
      }
    }

    let fd: number;
    try {
      fd = openSyncNoFollowWrite(filePath, {
        access,
        createExclusive: true,
        mode: OWNER_ONLY_FILE_MODE,
        nonBlocking: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    let createdStats: BigIntStats | undefined;
    try {
      createdStats = fs.fstatSync(fd, { bigint: true });
      assertSafeTranscriptStats(filePath, createdStats);
      assertPathStillNamesHandle(filePath, createdStats);
      return { fd, created: true };
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort cleanup; the rejection below is the primary error.
      }
      if (createdStats !== undefined) {
        unlinkOwnCreatedEntry(filePath, createdStats);
      }
      throw error;
    }
  }

  throw transcriptRefusal(
    `Transcript path '${filePath}' kept flapping between absent and present after ${OPEN_CREATE_ATTEMPTS} attempts`,
  );
}

/**
 * Best-effort removal of a stale `.stream` sidecar left by a previous run.
 *
 * Returns `null` when the path is absent or was removed; otherwise the error
 * that prevented removal, so the caller can classify it: a permanent refusal
 * (coded `ELOOP`/`EUNVERIFIABLE` — a planted symlink, a foreign or
 * unverifiable entry) must latch streaming off, while a transient unlink
 * errno (EPERM/EACCES/EBUSY/EMFILE/ENOSPC) only warns and the first flush
 * falls back to opening — and truncating — the existing sidecar.
 *
 * The lstat → unlink window is safe here: `unlink` never dereferences the
 * final symlink component — it removes the directory entry itself — so a path
 * swapped for a symlink after the check is unlinked, not followed (unlike the
 * open/rename paths, which need the no-follow + identity checks). The lstat
 * guards merely refuse non-regular, hard-linked, foreign-owned, or
 * inode-unverifiable entries before a removal whose failure only disables
 * streaming; the window's safety does not depend on directory permissions.
 */
function removeSafeStaleStreamFile(
  streamPath: string,
): NodeJS.ErrnoException | null {
  try {
    const stats = fs.lstatSync(streamPath, { bigint: true });
    if (stats.isSymbolicLink()) {
      throw transcriptRefusal(
        `Refusing to remove symlinked streaming transcript '${streamPath}'`,
      );
    }
    assertSafeTranscriptStats(streamPath, stats);
    fs.unlinkSync(streamPath);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    debugLogger.warn(
      `Failed to remove streaming transcript ${streamPath}:`,
      error,
    );
    return error as NodeJS.ErrnoException;
  }
}

/**
 * Best-effort — a failed sidecar write must not break the agent launch path.
 */
export function writeAgentMeta(metaPath: string, meta: AgentMeta): void {
  const tempPath = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
  let tempFd: number | undefined;
  let tempCreated = false;
  try {
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    assertSafeReplaceableTarget(metaPath);
    tempFd = openSyncNoFollowWrite(tempPath, {
      access: 'write',
      createExclusive: true,
      mode: OWNER_ONLY_FILE_MODE,
      nonBlocking: true,
    });
    tempCreated = true;
    const tempStats = fs.fstatSync(tempFd, { bigint: true });
    assertSafeTranscriptStats(tempPath, tempStats);
    assertPathStillNamesHandle(tempPath, tempStats);
    if (process.platform !== 'win32') {
      const mode = Number(tempStats.mode & 0o777n);
      if ((mode & 0o077) !== 0) {
        fs.fchmodSync(tempFd, OWNER_ONLY_FILE_MODE);
      }
    }
    writeAllSync(tempFd, JSON.stringify(meta, null, 2));
    fs.closeSync(tempFd);
    tempFd = undefined;
    assertSafeReplaceableTarget(metaPath);
    fs.renameSync(tempPath, metaPath);
    tempCreated = false;
  } catch (error) {
    if (tempFd !== undefined) {
      try {
        fs.closeSync(tempFd);
      } catch {
        // Best-effort cleanup after the write failed.
      }
    }
    if (tempCreated) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup after the write failed.
      }
    }
    debugLogger.warn(`Failed to write agent meta sidecar ${metaPath}:`, error);
    return;
  }
  try {
    const now = new Date();
    fs.utimesSync(path.dirname(metaPath), now, now);
  } catch (error) {
    debugLogger.warn(
      `Failed to refresh agent session directory for ${metaPath}:`,
      error,
    );
  }
}

export function readAgentMeta(metaPath: string): AgentMeta | undefined {
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as AgentMeta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
    }
    return undefined;
  }
}

export type RootAgentToolOwnerResolver = (
  agentId: string,
) =>
  | { promptId?: string; callId?: string; legacyLaunchId?: string }
  | undefined;

export function rootAgentLaunchCallId(meta: AgentMeta): string | undefined {
  if (typeof meta.toolUseId === 'string' && meta.toolUseId) {
    return meta.toolUseId;
  }
  return meta.workflowOwner
    ? /^workflow-agent-[a-f0-9]{16}-(.+)$/.exec(meta.agentId)?.[1]
    : undefined;
}

function legacyRootAgentLaunch(meta: AgentMeta) {
  // Older Workflow sidecars kept the launch call only in the agent ID.
  const callId = rootAgentLaunchCallId(meta);
  if (!callId) return undefined;
  const legacyLaunchId =
    // Workflow sidecars record child dispatch time, not root launch time.
    !meta.workflowOwner &&
    typeof meta.createdAt === 'string' &&
    Number.isFinite(Date.parse(meta.createdAt))
      ? JSON.stringify([meta.agentId, meta.createdAt, callId])
      : undefined;
  return { callId, legacyLaunchId };
}

export function findDeletedLegacyAgentLaunchIds(
  projectDir: string,
  sessionId: string,
  wasCallDeleted: (callId: string, createdAt: number) => boolean,
): string[] {
  const dir = getSubagentSessionDir(projectDir, sessionId);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn('Failed to read legacy agent launch metadata:', error);
    }
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue;
    const meta = readAgentMeta(path.join(dir, name));
    if (
      !meta ||
      meta.parentSessionId !== sessionId ||
      meta.parentAgentId !== null ||
      meta.rootPromptId ||
      typeof meta.agentId !== 'string' ||
      path.basename(getAgentMetaPath(projectDir, sessionId, meta.agentId)) !==
        name
    )
      continue;
    const launch = legacyRootAgentLaunch(meta);
    if (
      launch?.legacyLaunchId &&
      wasCallDeleted(launch.callId, Date.parse(meta.createdAt))
    )
      ids.push(launch.legacyLaunchId);
  }
  return ids;
}

export function createRootAgentToolOwnerResolver(
  projectDir: string,
  sessionId: string,
): RootAgentToolOwnerResolver {
  const sidecars = new Map<string, AgentMeta | undefined>();
  return (agentId) => {
    const visited = new Set<string>();
    while (!visited.has(agentId)) {
      visited.add(agentId);
      if (!sidecars.has(agentId)) {
        sidecars.set(
          agentId,
          readAgentMeta(getAgentMetaPath(projectDir, sessionId, agentId)),
        );
      }
      const meta = sidecars.get(agentId);
      if (meta?.agentId !== agentId || meta.parentSessionId !== sessionId)
        return undefined;
      if (typeof meta.rootPromptId === 'string' && meta.rootPromptId)
        return { promptId: meta.rootPromptId };
      if (meta.parentAgentId === null) return legacyRootAgentLaunch(meta);
      if (typeof meta.parentAgentId !== 'string' || !meta.parentAgentId)
        return undefined;
      agentId = meta.parentAgentId;
    }
    return undefined;
  };
}

export async function readAgentMetaAsync(
  metaPath: string,
  options?: { throwOnReadError?: boolean },
): Promise<AgentMeta | undefined> {
  let contents: string;
  try {
    contents = await fs.promises.readFile(metaPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
      if (options?.throwOnReadError) throw error;
    }
    return undefined;
  }
  try {
    return JSON.parse(contents) as AgentMeta;
  } catch (error) {
    debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
    return undefined;
  }
}

export function patchAgentMeta(
  metaPath: string,
  updates: Partial<AgentMeta>,
): AgentMeta | undefined {
  const current = readAgentMeta(metaPath);
  if (!current) return undefined;
  const next: AgentMeta = {
    ...current,
    ...updates,
  };
  writeAgentMeta(metaPath, next);
  return next;
}

/**
 * Returns the JSON-safe terminal summary persisted in an agent sidecar.
 * Legacy sidecars simply omit these optional fields.
 */
export function getAgentMetaTerminalSummary(
  stats?: AgentCompletionStats,
  recentActivities?: readonly BackgroundActivity[],
): Pick<AgentMeta, 'stats' | 'recentActivities'> {
  const candidateStats = stats as unknown as
    | Record<string, unknown>
    | undefined;
  const normalizedStats =
    candidateStats &&
    Number.isFinite(candidateStats['totalTokens']) &&
    Number.isFinite(candidateStats['outputTokens']) &&
    Number.isFinite(candidateStats['toolUses']) &&
    Number.isFinite(candidateStats['durationMs'])
      ? {
          totalTokens: candidateStats['totalTokens'] as number,
          outputTokens: candidateStats['outputTokens'] as number,
          toolUses: candidateStats['toolUses'] as number,
          durationMs: candidateStats['durationMs'] as number,
        }
      : undefined;
  const normalizedActivities = Array.isArray(recentActivities)
    ? recentActivities.filter(
        (activity): activity is BackgroundActivity =>
          activity !== null &&
          typeof activity === 'object' &&
          activity.pendingToolCallId === undefined &&
          typeof activity.name === 'string' &&
          typeof activity.description === 'string' &&
          Number.isFinite(activity.at),
      )
    : undefined;

  return {
    ...(normalizedStats ? { stats: normalizedStats } : {}),
    ...(normalizedActivities
      ? {
          recentActivities: normalizedActivities
            .slice(-MAX_PERSISTED_RECENT_ACTIVITIES)
            .map(({ name, description, at }) => ({ name, description, at })),
        }
      : {}),
  };
}

export function readLastTranscriptRecordUuidSync(
  jsonlPath: string,
): string | null {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(jsonlPath, { nonBlocking: true });
    const stats = fs.fstatSync(fd, { bigint: true });
    assertSafeTranscriptStats(jsonlPath, stats);
    const raw = fs.readFileSync(fd, 'utf8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]?.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ChatRecord;
        return parsed.uuid ?? null;
      } catch {
        const recovered = _recoverObjectsFromLine<ChatRecord>(trimmed);
        const lastRecovered = recovered[recovered.length - 1];
        if (lastRecovered?.uuid) {
          return lastRecovered.uuid;
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(
        `Failed to read last transcript record UUID from ${jsonlPath}:`,
        error,
      );
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
  return null;
}

export interface AttachJsonlOptions {
  /** Subagent identifier — populated on every record. */
  agentId: string;
  /** Display name (subagent type), e.g. "explore". */
  agentName?: string;
  /** UI hint. */
  agentColor?: string;
  /** Parent user-session UUID — recorded as `sessionId` on every record. */
  sessionId: string;
  /** cwd at launch time, for resume context. */
  cwd: string;
  /** CLI version for compatibility tracking. */
  version: string;
  /** Optional git branch at launch time. */
  gitBranch?: string;
  /**
   * Launching prompt — recorded as the first `user`-role record so the
   * transcript is self-describing. Empty/omitted seeds nothing.
   */
  initialUserPrompt?: string;
  /**
   * Exact bootstrap history that seeded the agent before its first runtime
   * turn. Used by transcript-first resume to reconstruct fork context.
   */
  bootstrapHistory?: Content[];
  /**
   * Launching prompt that should be treated as the first model-facing task
   * prompt during transcript-based resume. For forks this may differ from the
   * bootstrap's visible user directive (e.g. `Begin.` vs full boilerplate).
   */
  launchTaskPrompt?: string;
  /**
   * When true, continue appending onto an existing transcript rather than
   * starting a fresh UUID chain.
   */
  appendToExisting?: boolean;
  /**
   * Optional explicit parent UUID to use for the first appended record.
   * Resume flows pass the last stable transcript UUID here so new records
   * branch away from any dangling tail produced by an interrupted turn.
   */
  initialParentUuid?: string | null;
  /**
   * 1-based attempt number when this attach resumes a transcript after a
   * failed attempt (2+). Seeds an `agent_retry` system marker at the seam so
   * the retry is visible on disk. Not implied by `appendToExisting` —
   * background resume also appends without being a retry.
   */
  retryAttempt?: number;
}

/** Path + options pair for {@link attachJsonlTranscriptWriter}. */
export interface AgentTranscriptAttachTarget {
  jsonlPath: string;
  options: AttachJsonlOptions;
}

/**
 * Single owner of the agent-transcript attach contract: the JSONL path plus
 * the launch metadata shared by every attach site (AgentTool's foreground
 * and background launches, workflow dispatch, background resume). Each site
 * layers its extras on top, so a new launch-metadata field added here lands
 * in every transcript instead of only the sites that happened to be updated.
 *
 * The path follows the merged `sessionId` — the live session by default;
 * background resume overrides it with the persisted parent session.
 */
export function buildAgentTranscriptAttach(
  config: Config,
  agentId: string,
  extras?: Partial<AttachJsonlOptions>,
): AgentTranscriptAttachTarget {
  const projectRoot = config.getProjectRoot();
  const options: AttachJsonlOptions = {
    agentId,
    sessionId: config.getSessionId(),
    cwd: projectRoot,
    version: config.getCliVersion() || 'unknown',
    gitBranch: getCachedGitBranch(projectRoot),
    ...extras,
  };
  return {
    jsonlPath: getAgentJsonlPath(
      config.storage.getProjectDir(),
      options.sessionId,
      options.agentId,
    ),
    options,
  };
}

export interface AttachJsonlTranscriptResult {
  /** Removes the event listeners and closes the file handle. Idempotent. */
  cleanup: () => void;
  /**
   * True once a record could not be written: the transcript cannot be counted
   * on to hold everything the agent produced.
   */
  readonly failed: boolean;
}

/**
 * Subscribes to an AgentEventEmitter and appends ChatRecord-shaped JSONL
 * lines to `jsonlPath`. Maintains a parentUuid chain so consumers can walk
 * the transcript tree the same way they walk the main session log.
 *
 * Holds a single append-mode fd for the lifetime of the writer so streaming
 * tools (which can fire many TOOL_CALL events per round) avoid
 * an open+write+close syscall storm. The fd is opened lazily on the first
 * write so callers that attach but never produce a record don't materialize
 * an empty file.
 */
export function attachJsonlTranscriptWriter(
  emitter: AgentEventEmitter,
  jsonlPath: string,
  options: AttachJsonlOptions,
): AttachJsonlTranscriptResult {
  let lastUuid: string | null =
    options.initialParentUuid !== undefined
      ? options.initialParentUuid
      : options.appendToExisting
        ? readLastTranscriptRecordUuidSync(jsonlPath)
        : null;
  let fd: number | null = null;
  let streamFd: number | null = null;
  const streamPath = `${jsonlPath}.stream`;
  const streamRunId = randomUUID();
  let pendingStreamText = '';
  let pendingStreamBytes = 0;
  let streamFlushTimer: NodeJS.Timeout | null = null;
  let openFailed = false;
  let failed = false;
  // Latch streaming off only on a PERMANENT refusal (planted symlink, foreign
  // or unverifiable entry — coded ELOOP/EUNVERIFIABLE). A transient removal
  // failure (EPERM/EACCES/EBUSY/…) just warns; the first flush then opens
  // and truncates the existing sidecar, the pre-hardening behavior.
  let streamOpenFailed = isPermanentRefusal(
    removeSafeStaleStreamFile(streamPath),
  );

  const ensureOpen = (): boolean => {
    if (fd !== null) return true;
    if (openFailed) return false;
    try {
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
      fd = openHardenedTranscriptSync(jsonlPath, 'append').fd;
      return true;
    } catch (error) {
      debugLogger.warn(`Failed to open JSONL transcript ${jsonlPath}:`, error);
      openFailed = true;
      failed = true;
      return false;
    }
  };

  const baseFields = (type: ChatRecord['type']) => ({
    uuid: randomUUID(),
    parentUuid: lastUuid,
    sessionId: options.sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: options.cwd,
    version: options.version,
    gitBranch: options.gitBranch,
    agentId: options.agentId,
    agentName: options.agentName,
    agentColor: options.agentColor,
    isSidechain: true,
  });

  const append = (record: ChatRecord) => {
    if (!ensureOpen()) return;
    try {
      writeAllSync(fd!, JSON.stringify(record) + '\n');
      lastUuid = record.uuid;
    } catch (error) {
      debugLogger.warn(`Failed to append JSONL record to ${jsonlPath}:`, error);
      failed = true;
    }
  };

  const flushStreamText = () => {
    streamFlushTimer = null;
    if (!pendingStreamText) return;
    const text = pendingStreamText;
    pendingStreamText = '';
    pendingStreamBytes = 0;
    if (streamOpenFailed) return;
    try {
      if (streamFd === null) {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        streamFd = openHardenedTranscriptSync(streamPath, 'write').fd;
      }
      writeAllSync(streamFd, text);
    } catch (error) {
      // A transient failure (EMFILE/ENOSPC/EBUSY) warns and is retried on
      // the next flush; a permanent refusal (a symlink swapped in after
      // attach, a foreign owner, an unverifiable identity) would fail
      // identically on every ~100 ms flush, so it latches streaming off.
      debugLogger.warn(
        `Failed to append streaming transcript ${streamPath}:`,
        error,
      );
      if (isPermanentRefusal(error)) {
        if (streamFd !== null) {
          try {
            fs.closeSync(streamFd);
          } catch {
            // Best-effort; the process releases the descriptor at exit.
          }
          streamFd = null;
        }
        streamOpenFailed = true;
      }
    }
  };

  const appendStreamText = (event: AgentStreamTextEvent) => {
    const record = `${JSON.stringify({
      v: 1,
      runId: event.runId ?? streamRunId,
      round: event.round,
      text: event.text,
      thought: event.thought === true,
      timestamp: event.timestamp,
    })}\n`;
    pendingStreamText += record;
    pendingStreamBytes += Buffer.byteLength(record);
    if (pendingStreamBytes >= MAX_PENDING_STREAM_BYTES) {
      if (streamFlushTimer !== null) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      flushStreamText();
      return;
    }
    if (streamFlushTimer === null) {
      streamFlushTimer = setTimeout(flushStreamText, 100);
      streamFlushTimer.unref();
    }
  };

  const onRoundText = (event: AgentRoundTextEvent) => {
    const parts = [
      ...(event.thoughtText
        ? [{ text: event.thoughtText, thought: true }]
        : []),
      ...(event.text ? [{ text: event.text }] : []),
    ];
    if (parts.length === 0 && !event.usageMetadata) return;
    append({
      ...baseFields('assistant'),
      message: { role: 'model', parts },
      usageMetadata: event.usageMetadata,
      agentRunId: event.runId ?? streamRunId,
      agentRound: event.round,
    });
  };

  const sessionReadiness = new Map<string, boolean>();
  const recordSessionReadiness = (callId: string, ready: boolean) => {
    if (sessionReadiness.get(callId) === ready) return;
    sessionReadiness.set(callId, ready);
    recordSystem('agent_session_ready', {
      callId,
      subagentSessionReady: ready,
    });
  };

  const recordedLifecycle = new Set<string>();
  const pendingLifecycle = new Set<string>();
  let cleanedUp = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const closeLifecycle = () => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = undefined;
    emitter.off(AgentEventType.TOOL_RESULT, onToolResult);
    emitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutputUpdate);
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
      }
      fd = null;
    }
  };
  const recordLifecycle = (event: ToolLifecycleEvent | undefined) => {
    if (!event || (cleanedUp && !pendingLifecycle.has(event.executionId)))
      return;
    const key = `${event.executionId}:${event.phase}`;
    if (recordedLifecycle.has(key)) return;
    recordedLifecycle.add(key);
    if (event.phase === 'started') pendingLifecycle.add(event.executionId);
    else pendingLifecycle.delete(event.executionId);
    if (recordedLifecycle.size > 512)
      recordedLifecycle.delete(recordedLifecycle.values().next().value!);
    append({
      ...baseFields('system'),
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent: { ...event, 'event.name': 'tool_lifecycle' } },
    });
    if (cleanedUp && pendingLifecycle.size === 0) closeLifecycle();
  };
  const onToolResult = (event: { lifecycle?: ToolLifecycleEvent }) =>
    recordLifecycle(event.lifecycle);
  const onToolOutputUpdate = (event: AgentToolOutputUpdateEvent) => {
    recordLifecycle(event.lifecycle);
    if (cleanedUp) return;
    const output = event.outputChunk;
    if (
      typeof output === 'object' &&
      output !== null &&
      'subagentSessionReady' in output &&
      typeof output.subagentSessionReady === 'boolean'
    ) {
      recordSessionReadiness(event.callId, output.subagentSessionReady);
    }
  };

  const onToolCall = (event: AgentToolCallEvent) => {
    append({
      ...baseFields('assistant'),
      message: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: event.callId,
              name: event.modelFacingName ?? event.name,
              args: event.modelFacingArgs ?? event.args,
            },
          },
        ],
      },
    });
    if (event.name === ToolNames.AGENT) {
      recordSessionReadiness(event.callId, false);
    }
  };

  const onToolResponsesFinalized = (
    event: AgentToolResponsesFinalizedEvent,
  ) => {
    for (const response of event.responses) {
      append({
        ...baseFields('tool_result'),
        message: { role: 'user', parts: response.responseParts },
        toolCallResult: {
          callId: response.callId,
          ...(response.ruleReminderDigest && {
            ruleReminderDigest: response.ruleReminderDigest,
          }),
          ...(response.success === false ||
          (sessionReadiness.has(response.callId) &&
            response.responseParts.some(
              (part) => part.functionResponse?.response?.['error'],
            ))
            ? { status: 'error' as const }
            : {}),
          ...(response.durationMs !== undefined
            ? { durationMs: response.durationMs }
            : {}),
        },
      });
    }
  };

  const recordUserMessage = (
    text: string,
    externalInputKind?: AgentExternalMessageEvent['kind'],
  ) => {
    if (!text) return;
    append({
      ...baseFields('user'),
      message: { role: 'user', parts: [{ text }] },
      ...(externalInputKind ? { externalInputKind } : {}),
    });
  };

  const recordSystem = (
    subtype: NonNullable<ChatRecord['subtype']>,
    payload: ChatRecord['systemPayload'],
  ) => {
    append({
      ...baseFields('system'),
      subtype,
      systemPayload: payload,
    });
  };

  const onExternalMessage = (event: AgentExternalMessageEvent) => {
    recordUserMessage(event.text, event.kind ?? 'message');
  };

  if (options.bootstrapHistory !== undefined) {
    const payload: AgentBootstrapRecordPayload = {
      kind: 'fork',
      history: structuredClone(options.bootstrapHistory ?? []),
    };
    recordSystem('agent_bootstrap', payload);
  }

  if (options.initialUserPrompt) {
    recordUserMessage(options.initialUserPrompt);
  }

  if (options.launchTaskPrompt) {
    recordSystem('agent_launch_prompt', {
      displayText: options.launchTaskPrompt,
    });
  }

  if (options.retryAttempt !== undefined) {
    recordSystem('agent_retry', { attempt: options.retryAttempt });
  }

  emitter.on(AgentEventType.ROUND_TEXT, onRoundText);
  emitter.on(AgentEventType.STREAM_TEXT, appendStreamText);
  emitter.on(AgentEventType.TOOL_CALL, onToolCall);
  emitter.on(AgentEventType.TOOL_RESULT, onToolResult);
  emitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutputUpdate);
  emitter.on(AgentEventType.TOOL_RESPONSES_FINALIZED, onToolResponsesFinalized);
  emitter.on(AgentEventType.EXTERNAL_MESSAGE, onExternalMessage);

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    emitter.off(AgentEventType.ROUND_TEXT, onRoundText);
    emitter.off(AgentEventType.STREAM_TEXT, appendStreamText);
    emitter.off(AgentEventType.TOOL_CALL, onToolCall);
    emitter.off(
      AgentEventType.TOOL_RESPONSES_FINALIZED,
      onToolResponsesFinalized,
    );
    emitter.off(AgentEventType.EXTERNAL_MESSAGE, onExternalMessage);
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    flushStreamText();
    if (pendingLifecycle.size === 0) closeLifecycle();
    else {
      drainTimer = setTimeout(closeLifecycle, TOOL_LIFECYCLE_DRAIN_MS);
      drainTimer.unref();
    }
    if (streamFd !== null) {
      try {
        fs.closeSync(streamFd);
      } catch {
        // Best-effort cleanup; the process will release the descriptor.
      }
      streamFd = null;
    }
    // Unconditional: removeSafeStaleStreamFile is its own guard, so a stale
    // sidecar left behind by a failed attach-time removal does not survive
    // the run either.
    removeSafeStaleStreamFile(streamPath);
  };

  return {
    cleanup,
    get failed() {
      return failed;
    },
  };
}
