/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Content, Part } from '@google/genai';
import { Mutex } from 'async-mutex';
import lockfile from 'proper-lockfile';
import { Storage } from '../../config/storage.js';
import type { ChatRecord } from '../../services/chatRecordingService.js';
import { atomicWriteFile } from '../../utils/atomicFileWrite.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { isNodeError } from '../../utils/errors.js';
import { sanitizeFilenameComponent } from '../../utils/paths.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_SCHEMA_VERSION,
  type SwarmBoardMessage,
  type SwarmMemberRecord,
  type SwarmMemberState,
  type SwarmMessageKind,
  type SwarmPlanFile,
  type SwarmPlanPatch,
  type SwarmRosterFile,
  type SwarmSnapshotQuery,
  type SwarmSnapshotResponse,
  type SwarmSnapshotSummary,
  type SwarmWorkItem,
} from './types.js';

const debugLogger = createDebugLogger('SWARM_STORE');

export const SWARMS_DIR = 'swarms';

const LOCK_FILE_NAME = '.swarm.lock';
const BOARD_FILE_NAME = 'board.jsonl';
const MEMBERS_FILE_NAME = 'members.json';
const PLAN_FILE_NAME = 'plan.json';
const TRANSCRIPTS_DIR_NAME = 'transcripts';

const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: (err) => debugLogger.warn('Swarm lock compromised:', err),
};

const swarmMutexes = new Map<string, Mutex>();

const MENTION_REGEX =
  /(?:^|[\s([{"'`])@([a-z0-9][a-z0-9-_]{0,23})(?=$|[^a-z0-9-_])/gi;
const SEQ_REF_REGEX = /(?:^|[\s([{"'`])#(\d+)\b/g;

export function getSwarmsRootDir(baseDir?: string): string {
  return baseDir ?? path.join(Storage.getGlobalQwenDir(), SWARMS_DIR);
}

export function getSessionSwarmsDir(
  sessionId: string,
  baseDir?: string,
): string {
  return path.join(
    getSwarmsRootDir(baseDir),
    sanitizeFilenameComponent(sessionId),
  );
}

export function getSwarmDir(
  sessionId: string,
  swarmId: string,
  baseDir?: string,
): string {
  return path.join(
    getSessionSwarmsDir(sessionId, baseDir),
    sanitizeFilenameComponent(swarmId),
  );
}

export function getSwarmBoardPath(swarmDir: string): string {
  return path.join(swarmDir, BOARD_FILE_NAME);
}

export function getSwarmMembersPath(swarmDir: string): string {
  return path.join(swarmDir, MEMBERS_FILE_NAME);
}

export function getSwarmPlanPath(swarmDir: string): string {
  return path.join(swarmDir, PLAN_FILE_NAME);
}

export function getSwarmTranscriptsDir(swarmDir: string): string {
  return path.join(swarmDir, TRANSCRIPTS_DIR_NAME);
}

export function getSwarmTranscriptPath(
  swarmDir: string,
  memberName: string,
): string {
  return path.join(
    getSwarmTranscriptsDir(swarmDir),
    `${sanitizeFilenameComponent(memberName)}.jsonl`,
  );
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch (err) {
    if (
      !isNodeError(err) ||
      (err.code !== 'ENOSYS' && err.code !== 'ENOTSUP')
    ) {
      throw err;
    }
  }
}

async function ensureLockFile(swarmDir: string): Promise<string> {
  const lockPath = path.join(swarmDir, LOCK_FILE_NAME);
  const fh = await fs.open(lockPath, 'a', 0o600);
  await fh.close();
  return lockPath;
}

export function computeRosterKey(
  roster: Pick<SwarmRosterFile, 'swarmId' | 'sessionId' | 'createdAt'>,
): string {
  return createHash('sha256')
    .update(`${roster.swarmId}:${roster.sessionId}:${roster.createdAt}`)
    .digest('hex')
    .slice(0, 16);
}

export function computeSnapshotEtag(
  roster: Pick<SwarmRosterFile, 'swarmId' | 'revision' | 'head'>,
  liveDigest: string,
): string {
  return createHash('sha256')
    .update(`${roster.swarmId}:${roster.revision}:${roster.head}:${liveDigest}`)
    .digest('hex')
    .slice(0, 20);
}

export interface ParsedMentions {
  mentions: string[];
  all: boolean;
  unknownTargets: string[];
  killedTargets: string[];
}

export function parseBoardMentions(
  text: string,
  members: Record<string, SwarmMemberRecord>,
): ParsedMentions {
  const mentions = new Set<string>();
  const unknownTargets = new Set<string>();
  const killedTargets = new Set<string>();
  let all = false;

  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const raw = match[1]!.toLowerCase();
    if (raw === 'all') {
      all = true;
      continue;
    }
    const member = members[raw];
    if (!member) {
      unknownTargets.add(raw);
      continue;
    }
    if (member.state === 'killed') {
      killedTargets.add(raw);
      continue;
    }
    mentions.add(raw);
  }

  return {
    mentions: Array.from(mentions),
    all,
    unknownTargets: Array.from(unknownTargets),
    killedTargets: Array.from(killedTargets),
  };
}

export function parseBoardRefs(text: string, head: number): number[] {
  if (head <= 0) return [];
  const refs = new Set<number>();
  SEQ_REF_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SEQ_REF_REGEX.exec(text)) !== null) {
    const seq = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(seq) && seq >= 1 && seq <= head) {
      refs.add(seq);
    }
  }
  return Array.from(refs).sort((a, b) => a - b);
}

export interface BoardReadResult {
  messages: SwarmBoardMessage[];
  hadMalformedTrailingLine: boolean;
  validPrefixContent: string;
}

function isValidBoardMessage(value: unknown): value is SwarmBoardMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    typeof msg['seq'] === 'number' &&
    Number.isInteger(msg['seq']) &&
    msg['seq'] >= 1 &&
    typeof msg['agent'] === 'string' &&
    typeof msg['text'] === 'string' &&
    Array.isArray(msg['mentions']) &&
    typeof msg['all'] === 'boolean' &&
    Array.isArray(msg['refs']) &&
    typeof msg['ts'] === 'number'
  );
}

/**
 * Parses `board.jsonl` line-by-line, recovering gracefully if the trailing
 * line was truncated mid-write. Pure read — never modifies disk.
 */
export async function readBoardFileRaw(
  boardPath: string,
): Promise<BoardReadResult> {
  let content: string;
  try {
    content = await fs.readFile(boardPath, 'utf8');
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return {
        messages: [],
        hadMalformedTrailingLine: false,
        validPrefixContent: '',
      };
    }
    throw err;
  }

  const lines = content.split('\n');
  // Drop a single trailing empty element caused by final '\n'.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const messages: SwarmBoardMessage[] = [];
  const validLines: string[] = [];
  let hadMalformedTrailingLine = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isValidBoardMessage(parsed)) {
        messages.push(parsed);
        validLines.push(line);
      } else if (i === lines.length - 1) {
        hadMalformedTrailingLine = true;
      } else {
        debugLogger.warn(
          `Skipping invalid board.jsonl record at line ${i + 1}`,
        );
      }
    } catch {
      if (i === lines.length - 1) {
        hadMalformedTrailingLine = true;
      } else {
        debugLogger.warn(
          `Skipping malformed board.jsonl JSON at line ${i + 1}`,
        );
      }
    }
  }

  const validPrefixContent =
    validLines.length > 0 ? `${validLines.join('\n')}\n` : '';
  return { messages, hadMalformedTrailingLine, validPrefixContent };
}

export interface LiveMemberOverlay {
  state?: SwarmMemberState;
  activity?: string;
  awaitingApproval?: boolean;
  waitingOn?: string[];
  model?: string;
}

export interface ReadSwarmSnapshotOptions {
  baseDir?: string;
  liveState?: 'live' | 'persisted';
  liveMembers?: ReadonlyMap<string, LiveMemberOverlay>;
}

export interface SessionSwarmListEntry {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  hasActiveWorkers: boolean;
}

/**
 * Lists persisted swarms for a session sorted by most recently updated first.
 * Strictly read-only.
 */
export async function listSessionSwarms(
  sessionId: string,
  baseDir?: string,
): Promise<SessionSwarmListEntry[]> {
  const sessionDir = getSessionSwarmsDir(sessionId, baseDir);
  let entries: string[];
  try {
    entries = await fs.readdir(sessionDir);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const results: SessionSwarmListEntry[] = [];
  for (const dirName of entries) {
    const membersPath = getSwarmMembersPath(path.join(sessionDir, dirName));
    try {
      const raw = await fs.readFile(membersPath, 'utf8');
      const roster = JSON.parse(raw) as SwarmRosterFile;
      if (
        roster &&
        roster.schemaVersion === SWARM_SCHEMA_VERSION &&
        typeof roster.swarmId === 'string'
      ) {
        const hasActiveWorkers = Object.values(roster.members).some(
          (m) => m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed',
        );
        results.push({
          swarmId: roster.swarmId,
          sessionId: roster.sessionId,
          title: roster.title,
          createdAt: roster.createdAt,
          updatedAt: roster.updatedAt,
          head: roster.head,
          hasActiveWorkers,
        });
      }
    } catch {
      // Ignore incomplete/unrelated directories.
    }
  }

  results.sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
  );
  return results;
}

/**
 * Returns true if at least one persisted swarm exists on disk for `sessionId`.
 * Strictly read-only.
 */
export async function hasPersistedSwarm(
  sessionId: string,
  baseDir?: string,
): Promise<boolean> {
  const swarms = await listSessionSwarms(sessionId, baseDir);
  return swarms.length > 0;
}

/**
 * Strictly read-only snapshot reader for CLI `/swarm board`, ACP
 * `qwen/status/session/swarm`, and Daemon `GET /session/:id/swarm`.
 *
 * INVARIANT: Never mutates `lastReadSeq`, `lastNudgedSeq`, `waitSince`, or any
 * file on disk.
 */
export async function readSwarmSnapshot(
  sessionId: string,
  query: SwarmSnapshotQuery = {},
  options: ReadSwarmSnapshotOptions = {},
): Promise<SwarmSnapshotResponse> {
  let targetSwarmId = query.swarmId;
  if (!targetSwarmId) {
    const list = await listSessionSwarms(sessionId, options.baseDir);
    if (list.length === 0) {
      return { state: 'not_found', unchanged: false, swarm: null };
    }
    targetSwarmId = list[0]!.swarmId;
  }

  const swarmDir = getSwarmDir(sessionId, targetSwarmId, options.baseDir);
  let roster: SwarmRosterFile;
  try {
    const rawRoster = await fs.readFile(getSwarmMembersPath(swarmDir), 'utf8');
    roster = JSON.parse(rawRoster) as SwarmRosterFile;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return { state: 'not_found', unchanged: false, swarm: null };
    }
    throw err;
  }

  const [{ messages }, plan] = await Promise.all([
    readBoardFileRaw(getSwarmBoardPath(swarmDir)),
    readPlanFileReadOnly(getSwarmPlanPath(swarmDir)),
  ]);

  const effectiveHead = Math.max(
    roster.head,
    messages.length > 0 ? messages[messages.length - 1]!.seq : 0,
  );
  const revision = roster.revision ?? 0;
  const rosterKey = computeRosterKey(roster);

  const members: SwarmMemberRecord[] = Object.values(roster.members).map(
    (member) => {
      const live = options.liveMembers?.get(member.name);
      if (!live) {
        return { ...member };
      }
      return {
        ...member,
        ...(live.state !== undefined ? { state: live.state } : {}),
        ...(live.activity !== undefined ? { activity: live.activity } : {}),
        ...(live.awaitingApproval !== undefined
          ? { awaitingApproval: live.awaitingApproval }
          : {}),
        ...(live.waitingOn !== undefined ? { waitingOn: live.waitingOn } : {}),
        ...(live.model !== undefined ? { model: live.model } : {}),
      };
    },
  );

  // Include live ephemeral overlays in the etag digest so live activity or
  // approval transitions invalidate cached UI snapshots even without disk
  // writes. Read cursors are part of the payload but persist with
  // `bumpRevision: false`, so they belong in the digest too — otherwise a
  // cached snapshot keeps reporting `unchanged` after they move.
  const liveDigest = members
    .map(
      (m) =>
        `${m.name}:${m.state}:${m.awaitingApproval ? 1 : 0}:${m.activity ?? ''}:${m.model ?? ''}:${m.lastReadSeq}:${m.lastNudgedSeq}`,
    )
    .sort()
    .join('|');
  const etag = computeSnapshotEtag(
    { swarmId: roster.swarmId, revision, head: effectiveHead },
    liveDigest,
  );
  const lifecycleState = options.liveState ?? 'persisted';

  if (query.etag && query.etag === etag) {
    return {
      state: lifecycleState,
      unchanged: true,
      etag,
      head: effectiveHead,
      revision,
      swarmId: roster.swarmId,
    };
  }

  const canIncremental =
    query.sinceSeq !== undefined &&
    Number.isInteger(query.sinceSeq) &&
    query.sinceSeq >= 0 &&
    query.sinceSeq <= effectiveHead &&
    (query.rosterKey === undefined || query.rosterKey === rosterKey);

  const posts = canIncremental
    ? messages.filter((m) => m.seq > query.sinceSeq!)
    : messages;

  const summary: SwarmSnapshotSummary = {
    swarmId: roster.swarmId,
    sessionId: roster.sessionId,
    title: roster.title,
    createdAt: roster.createdAt,
    updatedAt: roster.updatedAt,
    head: effectiveHead,
    revision,
    rosterKey,
  };

  return {
    state: lifecycleState,
    unchanged: false,
    etag,
    revision,
    rosterKey,
    swarm: summary,
    members,
    plan,
    head: effectiveHead,
    posts,
    incremental: canIncremental,
  };
}

async function readPlanFileReadOnly(
  planPath: string,
): Promise<SwarmPlanFile | null> {
  try {
    const raw = await fs.readFile(planPath, 'utf8');
    return JSON.parse(raw) as SwarmPlanFile;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export interface TranscriptRecoveryResult {
  found: boolean;
  history: Content[];
  warning?: string;
}

/**
 * Reconstructs `Content[]` chat history from a persisted worker transcript
 * (`transcripts/<name>.jsonl`, ChatRecord JSONL format) for cold-restart
 * revival. Tolerates a truncated trailing line and returns an explicit warning
 * when the file is missing or unreadable.
 */
export async function readSwarmTranscriptHistory(
  transcriptPath: string,
): Promise<TranscriptRecoveryResult> {
  let raw: string;
  try {
    raw = await fs.readFile(transcriptPath, 'utf8');
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return {
        found: false,
        history: [],
        warning: `Transcript file not found at ${transcriptPath}; reviving without prior conversation history.`,
      };
    }
    return {
      found: false,
      history: [],
      warning: `Transcript file at ${transcriptPath} could not be read (${err instanceof Error ? err.message : String(err)}); reviving without prior conversation history.`,
    };
  }

  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const history: Content[] = [];
  let droppedTrailing = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    let record: ChatRecord;
    try {
      record = JSON.parse(line) as ChatRecord;
    } catch {
      if (i === lines.length - 1) {
        droppedTrailing = true;
      }
      continue;
    }

    if (
      record.type === 'system' &&
      record.subtype === 'agent_bootstrap' &&
      record.systemPayload &&
      typeof record.systemPayload === 'object' &&
      'history' in record.systemPayload &&
      Array.isArray(record.systemPayload.history)
    ) {
      history.push(...(record.systemPayload.history as Content[]));
      continue;
    }

    if (
      (record.type === 'user' ||
        record.type === 'assistant' ||
        record.type === 'tool_result') &&
      record.message &&
      Array.isArray(record.message.parts) &&
      record.message.parts.length > 0
    ) {
      const role = record.type === 'assistant' ? 'model' : 'user';
      const parts = record.message.parts as Part[];
      // Merge consecutive same-role messages (e.g. parallel tool_result records
      // or model thought + tool call records) to keep LlmChat alternation valid.
      const prev = history[history.length - 1];
      if (prev && prev.role === role && prev.parts) {
        prev.parts = [...prev.parts, ...parts];
      } else {
        history.push({ role, parts: [...parts] });
      }
    }
  }

  return {
    found: true,
    history,
    ...(droppedTrailing
      ? {
          warning: `Recovered transcript ${transcriptPath} after discarding a truncated trailing line.`,
        }
      : {}),
  };
}

export interface AppendPostInput {
  agent: string;
  text: string;
  kind?: SwarmMessageKind;
  requestId?: string;
  waitingOn?: string[];
  ts?: number;
}

export interface AppendPostResult {
  message: SwarmBoardMessage;
  head: number;
  revision: number;
  deduplicated: boolean;
  warnings: string[];
}

export interface CreateSwarmStoreOptions {
  sessionId: string;
  swarmId?: string;
  title?: string;
  workspacePath: string;
  coordinatorModel?: string;
  baseDir?: string;
}

export class SwarmStore {
  readonly sessionId: string;
  readonly swarmId: string;
  readonly swarmDir: string;
  readonly baseDir?: string;

  private constructor(sessionId: string, swarmId: string, baseDir?: string) {
    this.sessionId = sessionId;
    this.swarmId = swarmId;
    this.baseDir = baseDir;
    this.swarmDir = getSwarmDir(sessionId, swarmId, baseDir);
  }

  static async create(options: CreateSwarmStoreOptions): Promise<SwarmStore> {
    const swarmId = options.swarmId ?? `swarm-${randomUUID().slice(0, 8)}`;
    const store = new SwarmStore(options.sessionId, swarmId, options.baseDir);
    await ensurePrivateDir(getSwarmsRootDir(options.baseDir));
    await ensurePrivateDir(
      getSessionSwarmsDir(options.sessionId, options.baseDir),
    );
    await ensurePrivateDir(store.swarmDir);
    await ensurePrivateDir(getSwarmTranscriptsDir(store.swarmDir));
    await ensureLockFile(store.swarmDir);

    const now = Date.now();
    const coordinatorRecord: SwarmMemberRecord = {
      name: SWARM_COORDINATOR_NAME,
      role: 'coordinator',
      addedBy: SWARM_COORDINATOR_NAME,
      agentId: `coordinator-${options.sessionId}`,
      conversationId: options.sessionId,
      model: options.coordinatorModel,
      workspaceMode: 'inherit',
      workspacePath: options.workspacePath,
      state: 'working',
      postsCount: 0,
      lastPostSeq: 0,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      waitMentionsOnly: true,
      createdAt: now,
    };

    const roster: SwarmRosterFile = {
      schemaVersion: SWARM_SCHEMA_VERSION,
      swarmId,
      sessionId: options.sessionId,
      title: options.title?.trim() || 'Swarm',
      createdAt: now,
      updatedAt: now,
      head: 0,
      revision: 1,
      members: {
        [SWARM_COORDINATOR_NAME]: coordinatorRecord,
      },
    };

    await store.withLock(async () => {
      await store.writeRosterUnlocked(roster);
      // Ensure board.jsonl exists with 0o600 permissions.
      const boardPath = getSwarmBoardPath(store.swarmDir);
      const fh = await fs.open(boardPath, 'a', 0o600);
      await fh.close();
    });

    return store;
  }

  static async open(
    sessionId: string,
    swarmId: string,
    baseDir?: string,
  ): Promise<SwarmStore> {
    const store = new SwarmStore(sessionId, swarmId, baseDir);
    await ensurePrivateDir(getSwarmTranscriptsDir(store.swarmDir));
    await ensureLockFile(store.swarmDir);
    await store.reconcile();
    return store;
  }

  getBoardPath(): string {
    return getSwarmBoardPath(this.swarmDir);
  }

  getMembersPath(): string {
    return getSwarmMembersPath(this.swarmDir);
  }

  getPlanPath(): string {
    return getSwarmPlanPath(this.swarmDir);
  }

  getTranscriptPath(memberName: string): string {
    return getSwarmTranscriptPath(this.swarmDir, memberName);
  }

  /**
   * Two-tier lock: per-swarm in-process Mutex wrapping a cross-process
   * `proper-lockfile` on `.swarm.lock`.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    let mutex = swarmMutexes.get(this.swarmDir);
    if (!mutex) {
      mutex = new Mutex();
      swarmMutexes.set(this.swarmDir, mutex);
    }

    return mutex
      .runExclusive(async () => {
        const lockPath = await ensureLockFile(this.swarmDir);
        const release = await lockfile.lock(lockPath, LOCK_OPTIONS);
        try {
          return await fn();
        } finally {
          try {
            await release();
          } catch (err) {
            debugLogger.warn('Failed to release swarm lock:', err);
          }
        }
      })
      .finally(() => {
        const held = swarmMutexes.get(this.swarmDir);
        if (held && !held.isLocked()) {
          swarmMutexes.delete(this.swarmDir);
        }
      });
  }

  /**
   * Reconciles `board.jsonl` (repairing any truncated trailing line) and syncs
   * `roster.head` against the actual last valid JSON record.
   */
  async reconcile(): Promise<SwarmRosterFile> {
    return this.withLock(async () => {
      const roster = await this.readRosterUnlocked();
      const board = await readBoardFileRaw(this.getBoardPath());
      if (board.hadMalformedTrailingLine) {
        await atomicWriteFile(this.getBoardPath(), board.validPrefixContent, {
          mode: 0o600,
          forceMode: true,
        });
      }
      const actualHead =
        board.messages.length > 0
          ? board.messages[board.messages.length - 1]!.seq
          : 0;
      if (roster.head !== actualHead) {
        roster.head = actualHead;
        roster.updatedAt = Date.now();
        roster.revision = (roster.revision ?? 0) + 1;
        await this.writeRosterUnlocked(roster);
      }
      return roster;
    });
  }

  async readRoster(): Promise<SwarmRosterFile> {
    const raw = await fs.readFile(this.getMembersPath(), 'utf8');
    return JSON.parse(raw) as SwarmRosterFile;
  }

  async readPlan(): Promise<SwarmPlanFile | null> {
    return readPlanFileReadOnly(this.getPlanPath());
  }

  async readBoardMessages(): Promise<SwarmBoardMessage[]> {
    const { messages } = await readBoardFileRaw(this.getBoardPath());
    return messages;
  }

  async readSnapshot(
    query: SwarmSnapshotQuery = {},
    live?: {
      liveState?: 'live' | 'persisted';
      liveMembers?: ReadonlyMap<string, LiveMemberOverlay>;
    },
  ): Promise<SwarmSnapshotResponse> {
    return readSwarmSnapshot(
      this.sessionId,
      { ...query, swarmId: query.swarmId ?? this.swarmId },
      {
        baseDir: this.baseDir,
        liveState: live?.liveState,
        liveMembers: live?.liveMembers,
      },
    );
  }

  async mutateRoster<T>(
    mutator: (roster: SwarmRosterFile) => T | Promise<T>,
    options?: { bumpRevision?: boolean },
  ): Promise<{ roster: SwarmRosterFile; result: T }> {
    return this.withLock(async () => {
      const roster = await this.readRosterUnlocked();
      const result = await mutator(roster);
      roster.updatedAt = Date.now();
      if (options?.bumpRevision !== false) {
        roster.revision = (roster.revision ?? 0) + 1;
      }
      await this.writeRosterUnlocked(roster);
      return { roster, result };
    });
  }

  /**
   * Appends a post to `board.jsonl` with monotonic `seq`, `requestId`
   * idempotency, malformed trailing line recovery, and roster reconciliation.
   */
  async appendPost(input: AppendPostInput): Promise<AppendPostResult> {
    return this.withLock(async () => {
      const roster = await this.readRosterUnlocked();
      const board = await readBoardFileRaw(this.getBoardPath());

      if (board.hadMalformedTrailingLine) {
        await atomicWriteFile(this.getBoardPath(), board.validPrefixContent, {
          mode: 0o600,
          forceMode: true,
        });
      }

      const currentHead =
        board.messages.length > 0
          ? board.messages[board.messages.length - 1]!.seq
          : 0;

      if (input.requestId) {
        const existing = board.messages.find(
          (m) => m.requestId === input.requestId,
        );
        if (existing) {
          return {
            message: existing,
            head: Math.max(roster.head, currentHead),
            revision: roster.revision ?? 0,
            deduplicated: true,
            warnings: [],
          };
        }
      }

      const parsed = parseBoardMentions(input.text, roster.members);
      const nextSeq = Math.max(roster.head, currentHead) + 1;
      const refs = parseBoardRefs(input.text, nextSeq - 1);
      const ts = input.ts ?? Date.now();

      const message: SwarmBoardMessage = {
        seq: nextSeq,
        agent: input.agent,
        text: input.text,
        mentions: parsed.mentions,
        all: parsed.all,
        refs,
        kind: input.kind ?? 'post',
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ts,
      };

      const line = `${JSON.stringify(message)}\n`;
      await fs.appendFile(this.getBoardPath(), line, {
        encoding: 'utf8',
        mode: 0o600,
      });

      const warnings: string[] = [];
      for (const unknown of parsed.unknownTargets) {
        warnings.push(`Unknown @${unknown} ignored (not on roster).`);
      }
      for (const killed of parsed.killedTargets) {
        warnings.push(
          `@${killed} is killed and cannot be woken; mention ignored.`,
        );
      }

      roster.head = nextSeq;
      roster.updatedAt = ts;
      roster.revision = (roster.revision ?? 0) + 1;

      const sender = roster.members[input.agent];
      if (sender) {
        sender.postsCount += 1;
        sender.lastPostSeq = nextSeq;
        if (input.waitingOn !== undefined) {
          sender.waitingOn = input.waitingOn.filter(
            (name) => Boolean(roster.members[name]) && name !== input.agent,
          );
        } else if (parsed.mentions.length > 0 && input.kind !== 'system') {
          // Record directed handoff peers as waitingOn hints for Hive visualization.
          const targets = parsed.mentions.filter((m) => m !== input.agent);
          if (targets.length > 0) {
            sender.waitingOn = targets;
          }
        }
      }

      // Clear waitingOn entries on members who just received a post from a peer
      // they were waiting on.
      for (const member of Object.values(roster.members)) {
        if (member.name === input.agent || !member.waitingOn?.length) continue;
        if (member.waitingOn.includes(input.agent)) {
          member.waitingOn = member.waitingOn.filter(
            (peer) => peer !== input.agent,
          );
          if (member.waitingOn.length === 0) {
            delete member.waitingOn;
          }
        }
      }

      await this.writeRosterUnlocked(roster);

      return {
        message,
        head: nextSeq,
        revision: roster.revision,
        deduplicated: false,
        warnings,
      };
    });
  }

  /**
   * Advances `member.lastReadSeq` monotonically. Called ONLY by `read_board`.
   */
  async markRead(
    memberName: string,
    upToSeq: number,
  ): Promise<{ lastReadSeq: number; head: number }> {
    const { roster, result } = await this.mutateRoster(
      (r) => {
        const member = r.members[memberName];
        if (!member) {
          throw new Error(`Unknown swarm member "${memberName}".`);
        }
        const bounded = Math.min(Math.max(0, upToSeq), r.head);
        if (bounded > member.lastReadSeq) {
          member.lastReadSeq = bounded;
        }
        return member.lastReadSeq;
      },
      { bumpRevision: false },
    );
    return { lastReadSeq: result, head: roster.head };
  }

  /**
   * Advances `member.lastNudgedSeq` monotonically. Called ONLY by SwarmWakeEngine.
   */
  async markNudged(
    memberName: string,
    upToSeq: number,
  ): Promise<{ lastNudgedSeq: number; head: number }> {
    const { roster, result } = await this.mutateRoster(
      (r) => {
        const member = r.members[memberName];
        if (!member) {
          return 0;
        }
        const bounded = Math.min(Math.max(0, upToSeq), r.head);
        if (bounded > member.lastNudgedSeq) {
          member.lastNudgedSeq = bounded;
        }
        return member.lastNudgedSeq;
      },
      { bumpRevision: false },
    );
    return { lastNudgedSeq: result, head: roster.head };
  }

  async recordWaitIntent(
    memberName: string,
    waitSince: number,
    waitMentionsOnly: boolean,
    waitingOn?: string[],
  ): Promise<SwarmRosterFile> {
    const { roster } = await this.mutateRoster(
      (r) => {
        const member = r.members[memberName];
        if (!member) {
          throw new Error(`Unknown swarm member "${memberName}".`);
        }
        member.waitSince = Math.max(0, Math.min(waitSince, r.head));
        member.waitMentionsOnly = waitMentionsOnly;
        if (waitingOn !== undefined) {
          const valid = waitingOn.filter(
            (peer) => Boolean(r.members[peer]) && peer !== memberName,
          );
          if (valid.length > 0) {
            member.waitingOn = valid;
          } else {
            delete member.waitingOn;
          }
        }
      },
      { bumpRevision: true },
    );
    return roster;
  }

  /**
   * Atomic partial upsert against `plan.json`. Preserves independent
   * `submissionState` and `verificationState` fields (never inferring verified
   * completion from submission or status).
   */
  async updatePlan(
    patch: SwarmPlanPatch,
  ): Promise<{ plan: SwarmPlanFile; revision: number }> {
    return this.withLock(async () => {
      const now = Date.now();
      const existing = await readPlanFileReadOnly(this.getPlanPath());
      const plan: SwarmPlanFile = existing
        ? {
            ...existing,
            threads: [...existing.threads],
            workItems: { ...existing.workItems },
          }
        : {
            schemaVersion: SWARM_SCHEMA_VERSION,
            goal: patch.goal?.trim() || '',
            threads: [],
            workItems: {},
            updatedAt: now,
          };

      if (patch.goal !== undefined) {
        plan.goal = patch.goal;
      }
      if (patch.goalSummary !== undefined) {
        plan.goalSummary = patch.goalSummary;
      }
      if (patch.threads !== undefined) {
        // Deduplicate workItemIds within each thread while preserving order.
        plan.threads = patch.threads.map((thread) => ({
          id: thread.id,
          title: thread.title,
          ...(thread.description !== undefined
            ? { description: thread.description }
            : {}),
          workItemIds: Array.from(new Set(thread.workItemIds)),
        }));
      }
      if (patch.upsertWorkItems !== undefined) {
        for (const item of patch.upsertWorkItems) {
          const prev = plan.workItems[item.id];
          const next: SwarmWorkItem = {
            id: item.id,
            title: item.title,
            ...(item.description !== undefined
              ? { description: item.description }
              : prev?.description !== undefined
                ? { description: prev.description }
                : {}),
            owners: Array.from(new Set(item.owners)),
            status: item.status,
            // Explicitly separate submissionState and verificationState — never
            // infer one from the other or from `status === 'done'`.
            ...(item.submissionState !== undefined
              ? { submissionState: item.submissionState }
              : prev?.submissionState !== undefined
                ? { submissionState: prev.submissionState }
                : {}),
            ...(item.verificationState !== undefined
              ? { verificationState: item.verificationState }
              : prev?.verificationState !== undefined
                ? { verificationState: prev.verificationState }
                : {}),
            ...(item.blockedReason !== undefined
              ? { blockedReason: item.blockedReason }
              : item.status === 'blocked' && prev?.blockedReason !== undefined
                ? { blockedReason: prev.blockedReason }
                : {}),
            updatedAt: now,
          };
          plan.workItems[item.id] = next;
        }
      }
      if (
        patch.removeWorkItemIds !== undefined &&
        patch.removeWorkItemIds.length > 0
      ) {
        const removeSet = new Set(patch.removeWorkItemIds);
        for (const id of removeSet) {
          delete plan.workItems[id];
        }
        plan.threads = plan.threads.map((thread) => ({
          ...thread,
          workItemIds: thread.workItemIds.filter((id) => !removeSet.has(id)),
        }));
      }

      plan.updatedAt = now;

      await atomicWriteFile(this.getPlanPath(), JSON.stringify(plan, null, 2), {
        mode: 0o600,
        forceMode: true,
      });

      const roster = await this.readRosterUnlocked();
      roster.updatedAt = now;
      roster.revision = (roster.revision ?? 0) + 1;
      await this.writeRosterUnlocked(roster);

      return { plan, revision: roster.revision };
    });
  }

  private async readRosterUnlocked(): Promise<SwarmRosterFile> {
    const raw = await fs.readFile(this.getMembersPath(), 'utf8');
    return JSON.parse(raw) as SwarmRosterFile;
  }

  private async writeRosterUnlocked(roster: SwarmRosterFile): Promise<void> {
    await atomicWriteFile(
      this.getMembersPath(),
      JSON.stringify(roster, null, 2),
      { mode: 0o600, forceMode: true },
    );
  }
}
