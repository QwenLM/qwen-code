/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  parseMarkdown,
  walkMarkdown,
} from '../support/ui/utils/export/markdown-document-policy.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MEMBER_NAME_REGEX,
  type SwarmBoardMessage,
  type SwarmBoardMessageType,
  type SwarmDirectMessageRecord,
  type SwarmDreamConsolidationResult,
  type SwarmMemberRecord,
  type SwarmMetadata,
  type SwarmPlanDocument,
  type SwarmPlanPatch,
  type SwarmSnapshotResponse,
  type SwarmUsageLedger,
  type SwarmWorkItem,
  type SwarmWorkItemStatus,
} from './types.js';
import { validatePostGrounding } from './swarm-evidence.js';

export const SWARM_POST_WARN_CHARS = 1500;
export const SWARM_POST_EXTERNALIZE_CHARS = 8000;
export const SWARM_POST_SUMMARY_CHARS = 800;

const SWARM_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
// Swarm directories share this path's parent. Case and trailing dots can
// alias the marker on case-insensitive filesystems and Windows respectively.
const ACTIVE_MARKER_NAME = 'active.json';

export function isValidSwarmId(id: string | undefined): id is string {
  return (
    typeof id === 'string' &&
    SWARM_ID_REGEX.test(id) &&
    id.toLowerCase().replace(/\.+$/, '') !== ACTIVE_MARKER_NAME
  );
}

export function isValidSwarmSessionId(id: string | undefined): id is string {
  return typeof id === 'string' && SESSION_ID_REGEX.test(id);
}

export function isPrototypeKey(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(Object.prototype, name);
}

export function validateSwarmMemberName(name: string): void {
  const trimmed = name.trim();
  if (
    !SWARM_MEMBER_NAME_REGEX.test(trimmed) ||
    trimmed === 'all' ||
    trimmed === SWARM_COORDINATOR_NAME ||
    trimmed.startsWith(`${SWARM_COORDINATOR_NAME}-`) ||
    isPrototypeKey(trimmed)
  ) {
    throw new Error(
      `Invalid swarm member name "${name}". Must match ${SWARM_MEMBER_NAME_REGEX.source} (1-24 lowercase chars) and cannot be "all", "coordinator", "coordinator-*", or a reserved prototype key.`,
    );
  }
}

function boardProse(text: string): string {
  if (!/[@#]/.test(text) || !/[`\t]|~~~| {4}/.test(text)) return text;

  // Distinguish indented code from list continuations. Use source ranges so
  // decoding a Markdown entity cannot introduce a new @all.
  const root = parseMarkdown(text);
  if (!root) return ''; // Avoid unintended wakes if the parser budget is exceeded.
  const parts: string[] = [];
  let offset = 0;
  walkMarkdown(root, (node) => {
    if (node.type !== 'code' && node.type !== 'inlineCode') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    parts.push(text.slice(offset, start));
    offset = end;
  });
  parts.push(text.slice(offset));
  return parts.join(' ');
}

export function parseBoardMentions(text: string): {
  mentions: string[];
  all: boolean;
  refs: number[];
} {
  const stripped = boardProse(text);
  const mentions = new Set<string>();
  let all = false;
  const mentionRegex = /(^|[^a-zA-Z0-9._-])@([a-z0-9][a-z0-9-_]{0,23})\b/gi;
  for (const match of stripped.matchAll(mentionRegex)) {
    const token = (match[2] ?? '').toLowerCase();
    if (!token || isPrototypeKey(token)) continue;
    if (token === 'all') {
      all = true;
    } else {
      mentions.add(token);
    }
  }
  const refs = new Set<number>();
  const refRegex = /(^|[^a-zA-Z0-9_])#([1-9]\d*)\b/g;
  for (const match of stripped.matchAll(refRegex)) {
    const num = Number(match[2]);
    if (Number.isSafeInteger(num) && num > 0) refs.add(num);
  }
  return { mentions: [...mentions], all, refs: [...refs] };
}

function computeRosterKey(members: readonly SwarmMemberRecord[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(members.map((m) => [m.name, m.role, m.createdAt])))
    .digest('hex')
    .slice(0, 12);
  return `rk-${digest}`;
}

function computeMemberStateDigest(
  members: readonly SwarmMemberRecord[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        members.map((m) => [
          m.name,
          m.state,
          m.canReceiveDirectMessage,
          m.awaitingApproval ?? false,
          m.model ?? '',
          m.postsCount,
          m.lastPostSeq,
          m.activity ?? '',
          m.waitingOn ?? [],
        ]),
      ),
    )
    .digest('hex')
    .slice(0, 12);
}

function swarmsRootForSession(
  sessionRuntimeBaseDir: string,
  sessionId: string,
): string {
  if (!isValidSwarmSessionId(sessionId)) {
    throw new Error(`Invalid session id "${sessionId}" for swarm storage.`);
  }
  return path.join(sessionRuntimeBaseDir, 'swarms', sessionId);
}

function swarmDirFor(
  sessionRuntimeBaseDir: string,
  sessionId: string,
  swarmId: string,
): string {
  if (!isValidSwarmId(swarmId)) {
    throw new Error(`Invalid swarm id "${swarmId}".`);
  }
  return path.join(
    swarmsRootForSession(sessionRuntimeBaseDir, sessionId),
    swarmId,
  );
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function atomicWriteText(
  filePath: string,
  content: string,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readJsonOrNull<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

export interface SwarmReadSnapshotOptions {
  swarmId?: string;
  sinceSeq?: number;
  etag?: string;
  rosterKey?: string;
  limit?: number;
  includePlan?: boolean;
  state?: 'live' | 'persisted';
}

export function defaultSwarmUsageLedger(now = 0): SwarmUsageLedger {
  return {
    schemaVersion: 1,
    budgetTokens: null,
    totalOutputTokens: 0,
    workflowOutputTokens: 0,
    memberOutputTokens: 0,
    memberTokensByName: {},
    workflowRuns: [],
    updatedAt: now,
  };
}

export class SwarmStore {
  private readonly metaPath: string;
  private readonly rosterPath: string;
  private readonly boardPath: string;
  private readonly dmPath: string;
  private readonly planPath: string;
  private cachedHead: number | null = null;
  private readonly usagePath: string;
  private readonly dreamPath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly sessionRuntimeBaseDir: string,
    readonly sessionId: string,
    readonly swarmId: string,
  ) {
    const dir = swarmDirFor(sessionRuntimeBaseDir, sessionId, swarmId);
    this.metaPath = path.join(dir, 'meta.json');
    this.rosterPath = path.join(dir, 'roster.json');
    this.boardPath = path.join(dir, 'board.jsonl');
    this.dmPath = path.join(dir, 'dm.jsonl');
    this.planPath = path.join(dir, 'plan.json');
    this.usagePath = path.join(dir, 'usage.json');
    this.dreamPath = path.join(dir, 'dream.json');
  }

  get dir(): string {
    return swarmDirFor(
      this.sessionRuntimeBaseDir,
      this.sessionId,
      this.swarmId,
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  static async create(options: {
    sessionRuntimeBaseDir: string;
    sessionId: string;
    workspaceCwd: string;
    title?: string;
    swarmId?: string;
    coordinatorModel?: string;
  }): Promise<{ store: SwarmStore; meta: SwarmMetadata }> {
    const swarmId = options.swarmId ?? `swarm-${randomUUID().slice(0, 8)}`;
    const store = new SwarmStore(
      options.sessionRuntimeBaseDir,
      options.sessionId,
      swarmId,
    );
    const now = Date.now();
    const meta: SwarmMetadata = {
      swarmId,
      sessionId: options.sessionId,
      title: options.title?.trim() || swarmId,
      createdAt: now,
      updatedAt: now,
      workspaceCwd: options.workspaceCwd,
    };
    const coordinator: SwarmMemberRecord = {
      name: SWARM_COORDINATOR_NAME,
      role: 'coordinator',
      addedBy: SWARM_COORDINATOR_NAME,
      agentId: options.sessionId,
      conversationId: options.sessionId,
      state: 'waiting',
      workspaceMode: 'inherit',
      workspacePath: options.workspaceCwd,
      sessionId: options.sessionId,
      ...(options.coordinatorModel ? { model: options.coordinatorModel } : {}),
      createdAt: now,
      updatedAt: now,
      postsCount: 0,
      lastPostSeq: 0,
      lastReadSeq: 0,
      lastDeliveredSeq: 0,
    };
    const initialPlan: SwarmPlanDocument = {
      schemaVersion: 1,
      revision: 0,
      goal: meta.title,
      threads: [],
      workItems: {},
      updatedAt: now,
    };
    await fs.mkdir(store.dir, { recursive: true });
    await atomicWriteJson(store.metaPath, meta);
    await atomicWriteJson(store.rosterPath, [coordinator]);
    await atomicWriteJson(store.planPath, initialPlan);
    await fs.writeFile(store.boardPath, '', { flag: 'a' });
    store.cachedHead = 0;
    return { store, meta };
  }

  static async setActiveSwarmId(
    sessionRuntimeBaseDir: string,
    sessionId: string,
    swarmId: string,
  ): Promise<void> {
    const activePath = path.join(
      swarmsRootForSession(sessionRuntimeBaseDir, sessionId),
      ACTIVE_MARKER_NAME,
    );
    await atomicWriteJson(activePath, { swarmId, updatedAt: Date.now() });
  }

  static async getActiveSwarmId(
    sessionRuntimeBaseDir: string,
    sessionId: string,
  ): Promise<string | null> {
    if (!isValidSwarmSessionId(sessionId)) return null;
    const activePath = path.join(
      swarmsRootForSession(sessionRuntimeBaseDir, sessionId),
      ACTIVE_MARKER_NAME,
    );
    const active = await readJsonOrNull<{ swarmId?: string }>(activePath);
    return isValidSwarmId(active?.swarmId) ? active.swarmId : null;
  }

  static async openLatest(
    sessionRuntimeBaseDir: string,
    sessionId: string,
    swarmId?: string,
    workspaceCwd?: string,
  ): Promise<SwarmStore | null> {
    const resolvedId =
      swarmId ??
      (await SwarmStore.getActiveSwarmId(sessionRuntimeBaseDir, sessionId));
    if (resolvedId === null) return null;
    const store = new SwarmStore(sessionRuntimeBaseDir, sessionId, resolvedId);
    const meta = await store.readMeta();
    if (!meta) return null;
    if (
      meta.sessionId !== sessionId ||
      meta.swarmId !== resolvedId ||
      (workspaceCwd !== undefined && meta.workspaceCwd !== workspaceCwd)
    ) {
      throw new Error('Swarm does not belong to this session and workspace.');
    }
    return store;
  }

  static async readPersistedSnapshot(
    sessionRuntimeBaseDir: string,
    sessionId: string,
    options: SwarmReadSnapshotOptions = {},
    workspaceCwd?: string,
  ): Promise<SwarmSnapshotResponse> {
    const store = await SwarmStore.openLatest(
      sessionRuntimeBaseDir,
      sessionId,
      options.swarmId,
      workspaceCwd,
    );
    if (!store) {
      return {
        state: 'not_found',
        unchanged: false,
        swarm: null,
        head: 0,
        members: [],
        posts: [],
      };
    }
    return store.buildSnapshot({
      ...options,
      state: options.state ?? 'persisted',
    });
  }

  async readMeta(): Promise<SwarmMetadata | null> {
    return readJsonOrNull<SwarmMetadata>(this.metaPath);
  }

  async writeMeta(meta: SwarmMetadata): Promise<void> {
    await this.runSerialized(async () => {
      await atomicWriteJson(this.metaPath, {
        ...meta,
        updatedAt: Date.now(),
      });
    });
  }

  async readRoster(): Promise<SwarmMemberRecord[]> {
    const roster = await readJsonOrNull<SwarmMemberRecord[]>(this.rosterPath);
    if (!Array.isArray(roster)) return [];
    for (const member of roster) {
      if (member.workspaceMode === 'share') member.workspaceMode = 'branch';
    }
    return roster;
  }

  async updateRoster(
    mutator: (members: SwarmMemberRecord[]) => SwarmMemberRecord[] | void,
  ): Promise<SwarmMemberRecord[]> {
    return this.runSerialized(async () => {
      const current = await this.readRoster();
      const result = mutator(current) ?? current;
      await atomicWriteJson(this.rosterPath, result);
      return result;
    });
  }

  async getHead(): Promise<number> {
    if (this.cachedHead !== null) return this.cachedHead;
    return this.runSerialized(async () => {
      if (this.cachedHead !== null) return this.cachedHead;
      const { posts } = await this.readBoardFile();
      const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
      this.cachedHead = head;
      return head;
    });
  }

  async readBoard(): Promise<SwarmBoardMessage[]> {
    return (await this.readBoardFile()).posts;
  }

  private async readBoardFile() {
    try {
      const raw = await fs.readFile(this.boardPath, 'utf8');
      const posts: SwarmBoardMessage[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as SwarmBoardMessage;
          posts.push({
            ...parsed,
            refs: Array.isArray(parsed.refs) ? parsed.refs : [],
          });
        } catch {
          // Ignore partial trailing line
        }
      }
      const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
      this.cachedHead = Math.max(this.cachedHead ?? 0, head);
      return { posts, separator: raw && !raw.endsWith('\n') ? '\n' : '' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (this.cachedHead === null) this.cachedHead = 0;
        return { posts: [], separator: '' };
      }
      throw err;
    }
  }

  async appendPost(input: {
    agent: string;
    text: string;
    requestId?: string;
    waitingOn?: string[];
    kind?: 'brief' | 'post' | 'system';
    messageType?: SwarmBoardMessageType;
    scope?: string;
    basis?: string;
    resolvesFailSeqs?: number[];
  }): Promise<{
    post: SwarmBoardMessage;
    head: number;
    deduplicated: boolean;
    warnings?: string[];
  }> {
    return this.runSerialized(async () => {
      const { posts: existing, separator } = await this.readBoardFile();
      if (input.requestId) {
        const dup = existing.find(
          (p) => p.agent === input.agent && p.requestId === input.requestId,
        );
        if (dup) {
          const head =
            existing.length > 0 ? existing[existing.length - 1]!.seq : 0;
          this.cachedHead = head;
          return { post: dup, head, deduplicated: true };
        }
      }
      const nextSeq =
        existing.length > 0 ? existing[existing.length - 1]!.seq + 1 : 1;
      const { mentions, all, refs } = parseBoardMentions(input.text);
      const grounding = validatePostGrounding({
        messageType: input.messageType,
        scope: input.scope,
        basis: input.basis,
        resolvesFailSeqs: input.resolvesFailSeqs,
        parsedRefs: refs,
        existingPosts: existing,
      });
      const warnings: string[] = [...grounding.warnings];
      let storedText = input.text;
      let attachmentPath: string | undefined;
      if (input.text.length > SWARM_POST_EXTERNALIZE_CHARS) {
        attachmentPath = path.join(
          this.dir,
          'attachments',
          `post-${nextSeq}.txt`,
        );
        await atomicWriteText(attachmentPath, input.text);
        storedText = `${input.text.slice(0, SWARM_POST_SUMMARY_CHARS)}\n[Full content (${input.text.length} chars) saved to ${attachmentPath}; read only if needed]`;
        warnings.push(
          `Post exceeded ${SWARM_POST_EXTERNALIZE_CHARS} chars (${input.text.length}); full content saved to ${attachmentPath}. Prefer concise summaries with file paths or #seq refs.`,
        );
      } else if (input.text.length > SWARM_POST_WARN_CHARS) {
        warnings.push(
          `Post is ${input.text.length} chars (recommended <= ${SWARM_POST_WARN_CHARS}); prefer concise summaries with file paths or #seq refs.`,
        );
      }
      const post: SwarmBoardMessage = {
        seq: nextSeq,
        ts: Date.now(),
        agent: input.agent,
        text: storedText,
        mentions,
        all,
        refs: grounding.groundedRefs,
        kind: input.kind ?? 'post',
        ...(grounding.messageType
          ? { messageType: grounding.messageType }
          : {}),
        ...(grounding.scope ? { scope: grounding.scope } : {}),
        ...(grounding.basis ? { basis: grounding.basis } : {}),
        ...(grounding.resolvesFailSeqs
          ? { resolvesFailSeqs: grounding.resolvesFailSeqs }
          : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.waitingOn && input.waitingOn.length > 0
          ? { waitingOn: [...input.waitingOn] }
          : {}),
        ...(attachmentPath ? { attachmentPath } : {}),
      };
      await fs.mkdir(this.dir, { recursive: true });
      await fs.appendFile(
        this.boardPath,
        `${separator}${JSON.stringify(post)}\n`,
        'utf8',
      );
      this.cachedHead = nextSeq;

      const roster = await this.readRoster();
      const sender = roster.find((m) => m.name === input.agent);
      if (sender) {
        sender.postsCount = (sender.postsCount ?? 0) + 1;
        sender.lastPostSeq = post.seq;
        sender.updatedAt = post.ts;
        await atomicWriteJson(this.rosterPath, roster);
      }

      return {
        post,
        head: nextSeq,
        deduplicated: false,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  private async readDirectMessageFile() {
    try {
      const raw = await fs.readFile(this.dmPath, 'utf8');
      const messages: SwarmDirectMessageRecord[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          messages.push(JSON.parse(trimmed) as SwarmDirectMessageRecord);
        } catch {
          // Ignore partial trailing line
        }
      }
      return { messages, separator: raw && !raw.endsWith('\n') ? '\n' : '' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { messages: [], separator: '' };
      }
      throw err;
    }
  }

  async readDirectMessages(
    memberName?: string,
    since?: number,
  ): Promise<SwarmDirectMessageRecord[]> {
    const { messages } = await this.readDirectMessageFile();
    return messages.filter((m) => {
      if (
        memberName !== undefined &&
        m.to !== memberName &&
        m.from !== memberName
      ) {
        return false;
      }
      if (since !== undefined && m.seq <= since) {
        return false;
      }
      return true;
    });
  }

  async appendDirectMessage(input: {
    from: string;
    to: string;
    text: string;
    requestId?: string;
    urgent?: boolean;
  }): Promise<{
    message: SwarmDirectMessageRecord;
    head: number;
    deduplicated: boolean;
  }> {
    return this.runSerialized(async () => {
      const { messages: existing, separator } =
        await this.readDirectMessageFile();
      if (input.requestId) {
        const dup = existing.find(
          (m) =>
            m.from === input.from &&
            m.to === input.to &&
            m.requestId === input.requestId,
        );
        if (dup) {
          const head =
            existing.length > 0 ? existing[existing.length - 1]!.seq : 0;
          return { message: dup, head, deduplicated: true };
        }
      }
      const nextSeq =
        existing.length > 0 ? existing[existing.length - 1]!.seq + 1 : 1;
      const message: SwarmDirectMessageRecord = {
        seq: nextSeq,
        ts: Date.now(),
        from: input.from,
        to: input.to,
        text: input.text,
        ...(input.urgent ? { urgent: true } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      };
      await fs.mkdir(this.dir, { recursive: true });
      await fs.appendFile(
        this.dmPath,
        `${separator}${JSON.stringify(message)}\n`,
        'utf8',
      );
      return { message, head: nextSeq, deduplicated: false };
    });
  }

  async readPlan(): Promise<SwarmPlanDocument | null> {
    return readJsonOrNull<SwarmPlanDocument>(this.planPath);
  }

  async updatePlan(patch: SwarmPlanPatch): Promise<SwarmPlanDocument> {
    const { plan } = await this.updatePlanWithTransitions(patch);
    return plan;
  }

  async updatePlanWithTransitions(patch: SwarmPlanPatch): Promise<{
    plan: SwarmPlanDocument;
    completedOrSubmittedIds: string[];
  }> {
    return this.runSerialized(async () => {
      const now = Date.now();
      const existing = (await this.readPlan()) ?? {
        schemaVersion: 1 as const,
        revision: 0,
        goal: '',
        threads: [],
        workItems: {},
        updatedAt: now,
      };

      const removedThreadIds = new Set(patch.removeThreadIds ?? []);
      const nextThreads = existing.threads.filter(
        (thread) => !removedThreadIds.has(thread.id),
      );
      for (const input of patch.threads ?? []) {
        const at = nextThreads.findIndex((thread) => thread.id === input.id);
        if (at >= 0) nextThreads[at] = { ...nextThreads[at]!, ...input };
        else nextThreads.push(input);
      }

      const nextItems: Record<string, SwarmWorkItem> = {
        ...existing.workItems,
      };
      for (const id of patch.removeWorkItemIds ?? []) {
        delete nextItems[id];
      }
      const completedOrSubmittedIds: string[] = [];
      for (const input of patch.upsertWorkItems ?? []) {
        const prev = nextItems[input.id];
        const nextItem: SwarmWorkItem = {
          ...prev,
          ...input,
          submissionState:
            input.submissionState ?? prev?.submissionState ?? 'not_submitted',
          verificationState:
            input.verificationState ?? prev?.verificationState ?? 'unverified',
          updatedAt: now,
        };
        nextItems[input.id] = nextItem;
        const becameDone =
          nextItem.status === 'done' && prev?.status !== 'done';
        const becameSubmitted =
          nextItem.submissionState === 'submitted' &&
          prev?.submissionState !== 'submitted';
        if (becameDone || becameSubmitted) {
          completedOrSubmittedIds.push(input.id);
        }
      }

      const next: SwarmPlanDocument = {
        schemaVersion: 1,
        revision: existing.revision + 1,
        goal: patch.goal !== undefined ? patch.goal : existing.goal,
        goalSummary:
          patch.goalSummary !== undefined
            ? patch.goalSummary
            : existing.goalSummary,
        threads: nextThreads,
        workItems: nextItems,
        updatedAt: now,
      };
      await atomicWriteJson(this.planPath, next);
      return { plan: next, completedOrSubmittedIds };
    });
  }

  async claimWorkItem(
    workItemId: string,
    callerName: string,
  ): Promise<
    | {
        claimed: true;
        revision: number;
        workItem: SwarmWorkItem;
      }
    | {
        claimed: false;
        reason: 'not_found' | 'not_queued' | 'already_owned' | 'caller_busy';
        message: string;
        currentStatus?: SwarmWorkItemStatus;
        currentOwners?: string[];
        runningWorkItemIds?: string[];
      }
  > {
    const trimmedId = workItemId.trim();
    if (!trimmedId || isPrototypeKey(trimmedId)) {
      throw new Error(`Invalid work item id "${workItemId}".`);
    }
    return this.runSerialized(async () => {
      const [plan, roster] = await Promise.all([
        this.readPlan(),
        this.readRoster(),
      ]);
      if (
        !plan ||
        !Object.prototype.hasOwnProperty.call(plan.workItems, trimmedId)
      ) {
        return {
          claimed: false,
          reason: 'not_found',
          message: `Work item "${trimmedId}" does not exist in the current plan.`,
        };
      }
      const target = plan.workItems[trimmedId]!;
      const killedNames = new Set(
        roster.filter((m) => m.state === 'killed').map((m) => m.name),
      );
      if (target.status !== 'queued') {
        return {
          claimed: false,
          reason: 'not_queued',
          message: `Work item "${trimmedId}" has status "${target.status}" (must be "queued" to claim).`,
          currentStatus: target.status,
          currentOwners: [...target.owners],
        };
      }
      const activeOwners = target.owners.filter(
        (owner) => !killedNames.has(owner),
      );
      if (activeOwners.length > 0) {
        return {
          claimed: false,
          reason: 'already_owned',
          message: `Work item "${trimmedId}" is already assigned to ${activeOwners.map((o) => `@${o}`).join(', ')}.`,
          currentStatus: target.status,
          currentOwners: activeOwners,
        };
      }
      const runningWorkItemIds = Object.values(plan.workItems)
        .filter(
          (item) =>
            item.status === 'running' && item.owners.includes(callerName),
        )
        .map((item) => item.id);
      if (runningWorkItemIds.length > 0) {
        return {
          claimed: false,
          reason: 'caller_busy',
          message: `Member @${callerName} already owns running work item(s): ${runningWorkItemIds.join(', ')}. Finish or hand off existing work before claiming another.`,
          runningWorkItemIds,
        };
      }

      const now = Date.now();
      const updatedItem: SwarmWorkItem = {
        ...target,
        status: 'running',
        owners: [callerName],
        updatedAt: now,
      };
      const next: SwarmPlanDocument = {
        ...plan,
        revision: plan.revision + 1,
        workItems: {
          ...plan.workItems,
          [trimmedId]: updatedItem,
        },
        updatedAt: now,
      };
      await atomicWriteJson(this.planPath, next);
      return {
        claimed: true,
        revision: next.revision,
        workItem: updatedItem,
      };
    });
  }

  async readUsage(): Promise<SwarmUsageLedger> {
    const raw = await readJsonOrNull<SwarmUsageLedger>(this.usagePath);
    if (!raw) return defaultSwarmUsageLedger(0);
    return {
      schemaVersion: 1,
      budgetTokens: raw.budgetTokens ?? null,
      totalOutputTokens: raw.totalOutputTokens ?? 0,
      workflowOutputTokens: raw.workflowOutputTokens ?? 0,
      memberOutputTokens: raw.memberOutputTokens ?? 0,
      memberTokensByName: raw.memberTokensByName
        ? { ...raw.memberTokensByName }
        : {},
      workflowRuns: Array.isArray(raw.workflowRuns)
        ? raw.workflowRuns.map((run) => ({ ...run }))
        : [],
      updatedAt: raw.updatedAt ?? 0,
    };
  }

  async updateUsage(
    mutator: (ledger: SwarmUsageLedger) => void,
  ): Promise<SwarmUsageLedger> {
    return this.runSerialized(async () => {
      const current = await this.readUsage();
      mutator(current);
      current.memberOutputTokens = Object.values(
        current.memberTokensByName,
      ).reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0);
      current.totalOutputTokens =
        current.workflowOutputTokens + current.memberOutputTokens;
      current.updatedAt = Date.now();
      await atomicWriteJson(this.usagePath, current);
      return current;
    });
  }

  async readDreamResult(): Promise<SwarmDreamConsolidationResult | null> {
    return readJsonOrNull<SwarmDreamConsolidationResult>(this.dreamPath);
  }

  async writeDreamResult(result: SwarmDreamConsolidationResult): Promise<void> {
    await this.runSerialized(async () => {
      await atomicWriteJson(this.dreamPath, result);
    });
  }

  async buildSnapshot(
    options: SwarmReadSnapshotOptions = {},
    liveSessions?: Pick<ReadonlyMap<string, string>, 'has'>,
  ): Promise<SwarmSnapshotResponse> {
    const [meta, members, allPosts, plan, usage, dream] = await Promise.all([
      this.readMeta(),
      this.readRoster(),
      this.readBoard(),
      options.includePlan === false ? Promise.resolve(null) : this.readPlan(),
      this.readUsage(),
      this.readDreamResult(),
    ]);
    if (!meta) {
      return {
        state: 'not_found',
        unchanged: false,
        swarm: null,
        head: 0,
        members: [],
        posts: [],
      };
    }

    const head = allPosts.length > 0 ? allPosts[allPosts.length - 1]!.seq : 0;
    const revision = plan?.revision ?? 0;
    for (const member of members) {
      member.canReceiveDirectMessage =
        member.role !== 'coordinator' &&
        member.state !== 'killed' &&
        !!member.sessionId &&
        !!liveSessions?.has(member.sessionId);
    }
    const rosterKey = computeRosterKey(members);
    const stateDigest = computeMemberStateDigest(members);
    const state = options.state ?? 'live';
    const dreamTag = dream ? `:${dream.status}:${dream.completedAt}` : '';
    const etag = `${meta.swarmId}:${state}:${head}:${revision}:${rosterKey}:${stateDigest}:${meta.updatedAt}:${usage.updatedAt}${dreamTag}`;

    if (
      options.etag &&
      options.etag === etag &&
      (!options.rosterKey || options.rosterKey === rosterKey)
    ) {
      return {
        state,
        unchanged: true,
        etag,
        head,
        revision,
        swarmId: meta.swarmId,
      };
    }

    const rosterChanged = Boolean(
      options.rosterKey && options.rosterKey !== rosterKey,
    );
    const effectiveSinceSeq = rosterChanged ? undefined : options.sinceSeq;
    const incremental =
      effectiveSinceSeq !== undefined && effectiveSinceSeq > 0;
    let posts =
      effectiveSinceSeq !== undefined
        ? allPosts.filter((p) => p.seq > effectiveSinceSeq)
        : allPosts;
    if (options.limit !== undefined && options.limit > 0) {
      posts =
        effectiveSinceSeq !== undefined
          ? posts.slice(0, options.limit)
          : posts.slice(-options.limit);
    }

    return {
      state,
      unchanged: false,
      etag,
      revision,
      rosterKey,
      swarmId: meta.swarmId,
      swarm: {
        ...meta,
        head,
        revision,
        rosterKey,
      },
      members,
      plan: options.includePlan === false ? null : plan,
      usage,
      ...(dream ? { dream } : {}),
      head,
      posts,
      incremental,
    };
  }
}
