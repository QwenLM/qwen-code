/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedChannelDriver,
  fitInboundText,
  isManagedSenderAllowed,
  isValidManagedCredential,
  managedPersistErrorText,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
  type ManagedChannelControlPlane,
  type ManagedChannelPolicy,
  type ManagedInboundEvent,
} from '@qwen-code/channel-base';
import { sanitizePromptText } from '@qwen-code/channel-base/sanitize';
import {
  GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES,
  extractGitlabNoteIdFromUrl,
  isValidGitlabProjectPath,
  normalizeGitlabBaseUrl,
  normalizeGitlabProjectPath,
  renderGitlabTodoMetadata,
  resolveGitlabTodoTemplate,
  type GitlabTargetType,
  type GitlabTodo,
} from './gitlab-protocol.js';
import {
  DISPATCHED_TODOS_LIMIT,
  MANAGED_GITLAB_PENDING_LIMIT,
  ManagedGitlabStateStore,
  SKIPPED_TODOS_LIMIT,
  computeTodoScanSignature,
  type ManagedGitlabOutboundSegment,
  type ManagedGitlabPendingEvent,
  type ManagedGitlabState,
} from './managed-state.js';
import { stripBotMention } from './mention.js';

const GITLAB_EVENT_PREFIX = 'gitlab:todo:';
const MAX_SUBJECT_CHARS = 200;

export interface GitlabReplyContext {
  readonly projectPath: string;
  readonly targetType: GitlabTargetType;
  readonly iid: number;
  readonly senderId: string;
}

export interface GitlabSendFailure extends Error {
  definitive: boolean;
  status?: number;
}

function includesSortedTodoId(ids: readonly number[], target: number): boolean {
  let low = 0;
  let high = ids.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const value = ids[mid]!;
    if (value === target) return true;
    if (value < target) low = mid + 1;
    else high = mid - 1;
  }
  return false;
}

function insertSortedTodoId(ids: readonly number[], target: number): number[] {
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ids[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return [...ids.slice(0, low), target, ...ids.slice(low)];
}

export interface GitlabSettings {
  readonly token: string;
  readonly baseUrl: string;
  readonly pollInterval: number;
  readonly pollIntervalRewritten: boolean;
  /** Lowercased project path allowlist (`group/project` or nested), or undefined for all projects. */
  readonly projectFilter?: readonly string[];
  readonly actionPromptTemplates: Readonly<Record<string, string>>;
}

export interface ListPendingTodosOptions {
  /** Persisted SHA-256 digest of the last committed multi-page scan without X-Total. */
  readonly lastScanSignature?: string;
  /** Receives the verified scan digest for multi-page uncounted scans, or undefined otherwise. */
  readonly onScanSignature?: (signature: string | undefined) => void;
}

export interface ManagedGitlabClient {
  resolveIdentity(): Promise<string>;
  listPendingTodos(options?: ListPendingTodosOptions): Promise<GitlabTodo[]>;
  getTargetDescription(
    projectPath: string,
    targetType: GitlabTargetType,
    iid: number,
  ): Promise<string>;
  createNote(
    projectPath: string,
    targetType: GitlabTargetType,
    iid: number,
    body: string,
  ): Promise<{ readonly id: string }>;
  markTodoDone(todoId: number): Promise<void>;
  disconnect(): void;
}

export interface ManagedGitlabAdapterDeps {
  createClient(settings: GitlabSettings): Promise<ManagedGitlabClient>;
  lock(
    directory: string,
    onCompromised: () => void,
  ): Promise<() => Promise<void>>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface ManagedGitlabAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  /**
   * The pre-parse channel entry. parseChannelConfig injects policy defaults
   * (privatePolicy/senderPolicy/groupPolicy/groups) into `config`, so reading
   * the operator's explicit choices requires the raw entry when available.
   */
  readonly rawConfig?: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedGitlabAdapterDeps;
  readonly pollLoop?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseActionPromptTemplates(
  raw: unknown,
): Readonly<Record<string, string>> {
  if (raw === undefined || raw === null) {
    return { ...GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES };
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      'GitLab channel field "action_prompt_template" must be an object mapping action names to non-empty strings.',
    );
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new Error(
      'GitLab channel field "action_prompt_template" must contain at least one template when specified.',
    );
  }
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    const trimmedKey = key.trim();
    if (!trimmedKey || typeof value !== 'string' || !value.trim()) {
      throw new Error(
        `GitLab channel field "action_prompt_template.${key}" must be a non-empty string.`,
      );
    }
    result[trimmedKey] = value;
  }
  return result;
}

function parseAllowedProjects(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      'GitLab channel field "allowedProjects" must be a non-empty array of project paths (e.g. "group/project").',
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidGitlabProjectPath(item.trim())) {
      throw new Error(
        `GitLab channel field "allowedProjects" contains an invalid project path "${String(item)}".`,
      );
    }
    const lower = normalizeGitlabProjectPath(item);
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }
  return normalized;
}

function parseGroupsProjectFilter(raw: unknown): {
  readonly projects: string[];
  readonly hasEntries: boolean;
} {
  if (raw === undefined || raw === null) {
    return { projects: [], hasEntries: false };
  }
  if (!isPlainObject(raw)) {
    throw new Error('GitLab channel field "groups" must be an object.');
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return { projects: [], hasEntries: false };
  }
  const seen = new Set<string>();
  const projects: string[] = [];
  for (const [key, value] of entries) {
    if (isPlainObject(value)) {
      const senders = value['senders'];
      const groupAllowedUsers = value['allowedUsers'];
      if (senders !== undefined || groupAllowedUsers !== undefined) {
        throw new Error(
          'The managed GitLab path does not support per-project sender rules in "groups"; configure allowedUsers instead.',
        );
      }
    }
    const trimmed = key.trim();
    // "*" is GroupGate's default group config (e.g. requireMention), not an
    // explicitly allowlisted project.
    if (trimmed === '*') continue;
    if (!isValidGitlabProjectPath(trimmed)) {
      throw new Error(
        `GitLab channel field "groups" contains an invalid project path "${key}".`,
      );
    }
    const lower = normalizeGitlabProjectPath(trimmed);
    if (!seen.has(lower)) {
      seen.add(lower);
      projects.push(lower);
    }
  }
  return { projects, hasEntries: true };
}

export function gitlabSettings(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): GitlabSettings {
  const raw = rawConfig ?? config;
  const token = config['token'];
  if (!isValidManagedCredential(token)) {
    throw new Error('GitLab channel requires a valid "token".');
  }
  const rawBaseUrl = config['baseUrl'];
  if (
    rawBaseUrl !== undefined &&
    rawBaseUrl !== null &&
    typeof rawBaseUrl !== 'string'
  ) {
    throw new Error('GitLab channel field "baseUrl" must be a string.');
  }
  const baseUrl = normalizeGitlabBaseUrl(rawBaseUrl ?? undefined);
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );

  const rawGroupPolicy = raw['groupPolicy'];
  if (rawGroupPolicy === 'pairing') {
    throw new Error(
      'The managed GitLab path does not support groupPolicy "pairing"; use allowedProjects or groups with groupPolicy "allowlist", or "open"/"disabled".',
    );
  }
  if (
    rawGroupPolicy !== undefined &&
    rawGroupPolicy !== 'open' &&
    rawGroupPolicy !== 'allowlist' &&
    rawGroupPolicy !== 'disabled'
  ) {
    throw new Error(
      'GitLab channel groupPolicy must be one of: allowlist, open, disabled.',
    );
  }

  const allowedProjects = parseAllowedProjects(config['allowedProjects']);
  const groups = parseGroupsProjectFilter(config['groups']);
  if (allowedProjects !== undefined && groups.hasEntries) {
    throw new Error(
      'GitLab channel cannot configure both "allowedProjects" and "groups" on the managed path; choose one.',
    );
  }
  const explicitGroupProjects =
    groups.projects.length > 0 ? groups.projects : undefined;
  const allowlistProjects = allowedProjects ?? explicitGroupProjects;
  if (rawGroupPolicy === 'disabled' && allowedProjects !== undefined) {
    throw new Error(
      'GitLab channel cannot combine groupPolicy "disabled" with "allowedProjects".',
    );
  }
  if (rawGroupPolicy === 'allowlist' && allowlistProjects === undefined) {
    throw new Error(
      'GitLab channel groupPolicy "allowlist" requires "allowedProjects" or non-empty "groups" with explicit project entries; "*" is only a default group config.',
    );
  }
  if (
    rawGroupPolicy === undefined &&
    groups.hasEntries &&
    allowlistProjects === undefined
  ) {
    throw new Error(
      'GitLab channel "groups" must include at least one explicit project entry; "*" is only a default group config.',
    );
  }

  const projectFilter =
    rawGroupPolicy === 'disabled'
      ? []
      : rawGroupPolicy === 'open'
        ? undefined
        : allowlistProjects;

  const actionPromptTemplates = parseActionPromptTemplates(
    config['action_prompt_template'],
  );

  return {
    token: token.trim(),
    baseUrl,
    pollInterval,
    pollIntervalRewritten: rewritten,
    projectFilter,
    actionPromptTemplates,
  };
}

function gitlabPolicy(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): ManagedChannelPolicy {
  const raw = rawConfig ?? config;
  const base = resolveManagedPrivatePolicy('gitlab', config, 'GitLab');
  const allowedSenders = [
    ...new Set(
      base.allowedSenders
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0),
    ),
  ];

  let senderPolicy = base.senderPolicy;
  const hasExplicitRawAllowedUsers =
    Array.isArray(raw['allowedUsers']) && raw['allowedUsers'].length > 0;
  if (
    raw['privatePolicy'] === undefined &&
    raw['senderPolicy'] === undefined &&
    raw['groupPolicy'] === 'open' &&
    !hasExplicitRawAllowedUsers
  ) {
    senderPolicy = 'open';
  }

  return {
    ...base,
    senderPolicy,
    allowedSenders,
  };
}

function fitSubject(title: string | undefined): string | null {
  if (!title) return null;
  let bounded = title.slice(0, MAX_SUBJECT_CHARS);
  if (/[\uD800-\uDBFF]$/.test(bounded)) bounded = bounded.slice(0, -1);
  return bounded;
}

/**
 * GitLab todo-polling adapter on the managed session path. Shares the durable
 * ledger store and control-plane state machine via ManagedChannelDriver.
 */
export class ManagedGitlabAdapter {
  readonly settings: GitlabSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedGitlabStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedGitlabAdapterDeps;
  private readonly pollLoop: boolean;
  private readonly log: (line: string) => void;
  private readonly driver: ManagedChannelDriver<
    ManagedGitlabPendingEvent,
    ManagedGitlabOutboundSegment
  >;

  private state?: ManagedGitlabState;
  private client?: ManagedGitlabClient;
  private botUsername?: string;
  private accountId?: string;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private abort?: AbortController;
  private loop?: Promise<void>;
  private loggedNoClaimSlot = false;
  private skippedRollback: {
    skippedTodos: number[];
    lastTodoId: number;
    lastScanSignature: string | undefined;
    lastTodoIdForLog: number;
    hasSkippedChange: boolean;
  } | null = null;

  constructor(options: ManagedGitlabAdapterOptions) {
    this.settings = gitlabSettings(options.config, options.rawConfig);
    this.policy = gitlabPolicy(options.config, options.rawConfig);
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.pollLoop = options.pollLoop ?? true;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed GitLab pollInterval was adjusted to ${this.settings.pollInterval}ms.`,
      );
    }
    this.store = new ManagedGitlabStateStore(
      options.name,
      options.cwd,
      this.settings.baseUrl,
      options.controlPlane.destinationKey,
    );
    this.driver = new ManagedChannelDriver<
      ManagedGitlabPendingEvent,
      ManagedGitlabOutboundSegment
    >({
      label: 'GitLab',
      itemNoun: 'todo',
      controlPlane: this.controlPlane,
      policy: this.policy,
      isRunning: () => this.running && !this.ownershipLost,
      persist: () => this.persist(),
      log: (line) => this.log(line),
      isPendingAllowed: (event) => this.isPendingEventAllowed(event),
      policyDropReason: 'the current sender policy or project filter',
      recordSettledEvent: (eventId) => {
        const state = this.state!;
        const previousDispatched = state.cursor.dispatchedTodos;
        this.recordDispatched(eventId);
        return () => {
          state.cursor.dispatchedTodos = previousDispatched;
        };
      },
      latchRegistrationErrors: true,
      containTransientOrphanRefusal: true,
    });
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  get registeredAccountId(): string | undefined {
    return this.accountId;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock) {
      throw new Error('Managed GitLab adapter is already connected.');
    }
    this.ownershipLost = false;
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        this.ownershipLost = true;
        this.log(
          'Managed GitLab state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'GitLab state is owned by another process; managed adapter not started.',
      );
    }
    try {
      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        cursor: {
          initialized: false,
          initialTodoId: 0,
          lastTodoId: 0,
          dispatchedTodos: [],
          skippedTodos: [],
        },
        pending: [],
        outbound: [],
      };
      this.driver.rearmStallIfHeld(this.state);
      this.skippedRollback = null;
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.driver.resetSessionState();
      this.client = await this.deps.createClient(this.settings);
      const username = (await this.client.resolveIdentity()).trim();
      // eslint-disable-next-line no-control-regex
      if (!username || /[\u0000-\u001f\u007f]/.test(username)) {
        throw new Error(
          'GitLab identity resolution returned an invalid username.',
        );
      }
      this.botUsername = username;
      const parsedBaseUrl = new URL(this.settings.baseUrl);
      const instancePath = parsedBaseUrl.pathname.replace(/\/+$/, '');
      this.accountId = `${parsedBaseUrl.host}${instancePath}/${username}`;
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed GitLab adapter stopped during connection.');
      }
      await this.driver.ensureRegistered(
        'gitlab',
        this.accountId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed GitLab adapter stopped during connection.');
      }
      if (this.pollLoop) {
        this.loop = this.driver.runPollLoop({
          tick: () => this.tick(),
          getIntervalMs: () => this.settings.pollInterval,
          signal: this.abort.signal,
          onFinally: () => this.stop(),
        });
      }
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    if (!this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'gitlab',
      this.accountId!,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.pollInbound();
    await this.pullOutbox();
  }

  private projectAllowed(normalizedProjectPath: string): boolean {
    return (
      !this.settings.projectFilter ||
      this.settings.projectFilter.includes(normalizedProjectPath)
    );
  }

  private isPendingEventAllowed(event: ManagedInboundEvent): boolean {
    if (!isManagedSenderAllowed(this.policy, event.senderId.toLowerCase())) {
      return false;
    }
    if (!this.projectAllowed(normalizeGitlabProjectPath(event.chatId))) {
      return false;
    }
    const rc = event.replyContext as Partial<GitlabReplyContext> | null;
    if (
      typeof rc?.projectPath === 'string' &&
      !this.projectAllowed(normalizeGitlabProjectPath(rc.projectPath))
    ) {
      return false;
    }
    return true;
  }

  private recordDispatched(eventId: string): void {
    const state = this.state!;
    if (!state.cursor.dispatchedTodos.includes(eventId)) {
      state.cursor.dispatchedTodos = [
        ...state.cursor.dispatchedTodos,
        eventId,
      ].slice(-DISPATCHED_TODOS_LIMIT);
    }
  }

  private advanceCursorOnly(todoId: number): boolean {
    const state = this.state!;
    if (!this.running || this.ownershipLost) return false;
    const prevLastTodoId = state.cursor.lastTodoId;
    if (todoId <= prevLastTodoId) return true;
    state.cursor.lastTodoId = todoId;
    try {
      this.persist();
      this.skippedRollback = null;
      return true;
    } catch (error) {
      state.cursor.lastTodoId = prevLastTodoId;
      this.rollbackSkippedTodos();
      this.log(
        `Managed GitLab could not persist cursor advancement past todo ${todoId}: ${managedPersistErrorText(error)}; retrying on the next tick.`,
      );
      return false;
    }
  }

  private ensureSkippedRollback(
    todoIdForLog: number,
    hasSkippedChange: boolean,
  ): void {
    const state = this.state!;
    if (!this.skippedRollback) {
      this.skippedRollback = {
        skippedTodos: state.cursor.skippedTodos,
        lastTodoId: state.cursor.lastTodoId,
        lastScanSignature: state.cursor.lastScanSignature,
        lastTodoIdForLog: todoIdForLog,
        hasSkippedChange,
      };
      return;
    }
    this.skippedRollback.lastTodoIdForLog = todoIdForLog;
    if (hasSkippedChange) {
      this.skippedRollback.hasSkippedChange = true;
    }
  }

  private rollbackSkippedTodos(): void {
    if (!this.skippedRollback || !this.state) return;
    const rollback = this.skippedRollback;
    this.state.cursor.skippedTodos = rollback.skippedTodos;
    this.state.cursor.lastTodoId = rollback.lastTodoId;
    if (rollback.lastScanSignature === undefined) {
      delete this.state.cursor.lastScanSignature;
    } else {
      this.state.cursor.lastScanSignature = rollback.lastScanSignature;
    }
    this.skippedRollback = null;
  }

  private pruneSkippedTodos(validTodos: readonly GitlabTodo[]): void {
    const state = this.state!;
    if (state.cursor.skippedTodos.length === 0) return;
    const pendingIds = new Set<number>();
    for (const todo of validTodos) {
      if (todo.id > state.cursor.initialTodoId) {
        pendingIds.add(todo.id);
      }
    }
    let pruned = state.cursor.skippedTodos.filter((id) => pendingIds.has(id));
    if (pruned.length > SKIPPED_TODOS_LIMIT) {
      pruned = pruned.slice(-SKIPPED_TODOS_LIMIT);
    }
    if (pruned.length !== state.cursor.skippedTodos.length) {
      this.ensureSkippedRollback(state.cursor.lastTodoId, true);
      state.cursor.skippedTodos = pruned;
    }
  }

  private recordSkippedTodo(todoId: number): void {
    const state = this.state!;
    const currentSkipped = state.cursor.skippedTodos;
    let nextSkipped = currentSkipped;
    let skippedChanged = false;
    if (
      !includesSortedTodoId(currentSkipped, todoId) &&
      !(
        currentSkipped.length >= SKIPPED_TODOS_LIMIT &&
        todoId < currentSkipped[0]!
      )
    ) {
      const inserted = insertSortedTodoId(currentSkipped, todoId);
      nextSkipped =
        inserted.length > SKIPPED_TODOS_LIMIT
          ? inserted.slice(-SKIPPED_TODOS_LIMIT)
          : inserted;
      skippedChanged = true;
    }
    const cursorChanged = todoId > state.cursor.lastTodoId;
    if (!skippedChanged && !cursorChanged) return;
    this.ensureSkippedRollback(todoId, true);
    if (skippedChanged) {
      state.cursor.skippedTodos = nextSkipped;
    }
    if (cursorChanged) {
      state.cursor.lastTodoId = todoId;
    }
  }

  private flushSkippedTodos(): boolean {
    if (!this.skippedRollback) return true;
    const rollback = this.skippedRollback;
    try {
      this.persist();
      this.skippedRollback = null;
      return true;
    } catch (error) {
      this.rollbackSkippedTodos();
      if (rollback.hasSkippedChange) {
        this.log(
          `Managed GitLab could not persist skipped todo ${rollback.lastTodoIdForLog}: ${managedPersistErrorText(error)}; retrying on the next tick.`,
        );
      } else {
        this.log(
          `Managed GitLab could not persist scan signature: ${managedPersistErrorText(error)}; retrying on the next tick.`,
        );
      }
      return false;
    }
  }

  private async pollInbound(): Promise<void> {
    const state = this.state!;
    if (
      !this.running ||
      this.ownershipLost ||
      this.driver.instanceStalled ||
      this.driver.registeredGeneration !== state.generation ||
      !this.client
    ) {
      return;
    }
    if (state.pending.length >= MANAGED_GITLAB_PENDING_LIMIT) {
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          'Managed GitLab has no durable claim slot; the inbound poll waits for pending admissions to settle.',
        );
      }
      return;
    }
    this.loggedNoClaimSlot = false;

    let allTodos: GitlabTodo[];
    let scanSignatureReported = false;
    let reportedScanSignature: string | undefined;
    try {
      allTodos = await this.client.listPendingTodos({
        lastScanSignature: state.cursor.lastScanSignature,
        onScanSignature: (signature) => {
          scanSignatureReported = true;
          reportedScanSignature = signature;
        },
      });
    } catch (error) {
      this.log(`Managed GitLab todo poll failed: ${String(error)}`);
      return;
    }
    if (!this.running || this.ownershipLost) return;

    const validTodos = allTodos.filter(
      (todo) => Number.isSafeInteger(todo?.id) && todo.id >= 1,
    );

    if (!state.cursor.initialized) {
      const prevInitialTodoId = state.cursor.initialTodoId;
      const prevLastTodoId = state.cursor.lastTodoId;
      const prevLastScanSignature = state.cursor.lastScanSignature;
      const maxId = validTodos.reduce(
        (max, todo) => (todo.id > max ? todo.id : max),
        prevLastTodoId,
      );
      state.cursor.initialTodoId = maxId;
      state.cursor.lastTodoId = maxId;
      state.cursor.initialized = true;
      if (scanSignatureReported) {
        if (reportedScanSignature === undefined) {
          delete state.cursor.lastScanSignature;
        } else {
          state.cursor.lastScanSignature = reportedScanSignature;
        }
      }
      try {
        this.persist();
      } catch (error) {
        state.cursor.initialTodoId = prevInitialTodoId;
        state.cursor.lastTodoId = prevLastTodoId;
        state.cursor.initialized = false;
        if (prevLastScanSignature === undefined) {
          delete state.cursor.lastScanSignature;
        } else {
          state.cursor.lastScanSignature = prevLastScanSignature;
        }
        this.log(
          `Managed GitLab could not persist initial todo cursor: ${managedPersistErrorText(error)}; retrying on the next tick.`,
        );
      }
      return;
    }

    this.pruneSkippedTodos(validTodos);

    // Keep the initialization high-water immutable so a pending todo missed
    // by a page-boundary skew can still be admitted when a later listing
    // returns it, while historical pending todos are never replayed.
    const newTodos = validTodos
      .filter((todo) => todo.id > state.cursor.initialTodoId)
      .sort((a, b) => a.id - b.id);

    let stagedAny = false;
    const markedDoneIds = new Set<number>();
    for (const todo of newTodos) {
      if (!this.running || this.ownershipLost) {
        this.rollbackSkippedTodos();
        return;
      }
      if (state.pending.length >= MANAGED_GITLAB_PENDING_LIMIT) {
        if (!this.loggedNoClaimSlot) {
          this.loggedNoClaimSlot = true;
          this.log(
            'Managed GitLab has no durable claim slot; remaining todos wait for the next tick.',
          );
        }
        break;
      }

      const eventId = `${GITLAB_EVENT_PREFIX}${todo.id}`;
      if (
        state.cursor.dispatchedTodos.includes(eventId) ||
        includesSortedTodoId(state.cursor.skippedTodos, todo.id) ||
        state.pending.some((entry) => entry.eventId === eventId)
      ) {
        if (!this.advanceCursorOnly(todo.id)) return;
        continue;
      }

      if (todo.target_type !== 'Issue' && todo.target_type !== 'MergeRequest') {
        this.recordSkippedTodo(todo.id);
        continue;
      }
      const targetType: GitlabTargetType =
        todo.target_type === 'MergeRequest' ? 'mr' : 'issue';
      const rawProjectPath = todo.project?.path_with_namespace?.trim() ?? '';
      const iid = todo.target?.iid;
      if (
        !isValidGitlabProjectPath(rawProjectPath) ||
        typeof iid !== 'number' ||
        !Number.isSafeInteger(iid) ||
        iid < 1
      ) {
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const authorUsername = todo.author?.username?.trim() ?? '';
      if (
        !authorUsername ||
        authorUsername.toLowerCase() === this.botUsername!.toLowerCase()
      ) {
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const template = resolveGitlabTodoTemplate(
        this.settings.actionPromptTemplates,
        todo.action_name,
      );
      if (!template) {
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const normalizedProject = normalizeGitlabProjectPath(rawProjectPath);
      if (!this.projectAllowed(normalizedProject)) {
        this.log(
          `Managed GitLab project ${normalizedProject} is not allowed; todo ${todo.id} skipped.`,
        );
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const senderId = authorUsername.toLowerCase();
      if (!isManagedSenderAllowed(this.policy, senderId)) {
        this.log(
          `Managed GitLab sender ${senderId} is not allowed; todo ${todo.id} skipped.`,
        );
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const noteId = extractGitlabNoteIdFromUrl(todo.target_url ?? '');
      const isNoteMention = noteId !== null;
      let description = '';
      if (isNoteMention) {
        if (template.includes('%description%')) {
          try {
            description = await this.client.getTargetDescription(
              rawProjectPath,
              targetType,
              iid,
            );
          } catch (error) {
            this.log(
              `Managed GitLab description lookup for ${rawProjectPath} ${targetType}:${iid} failed (${String(error)}); continuing with metadata only.`,
            );
          }
          if (!this.running || this.ownershipLost) {
            this.rollbackSkippedTodos();
            return;
          }
        }
      } else {
        try {
          description = await this.client.getTargetDescription(
            rawProjectPath,
            targetType,
            iid,
          );
        } catch (error) {
          if ((error as Partial<GitlabSendFailure>).definitive === true) {
            this.log(
              `Managed GitLab drops unreadable target ${rawProjectPath} ${targetType}:${iid} for todo ${todo.id}: ${String(error)}`,
            );
            this.recordSkippedTodo(todo.id);
            continue;
          }
          this.log(
            `Managed GitLab could not read target ${rawProjectPath} ${targetType}:${iid} for todo ${todo.id}: ${String(error)}; cursor held for retry.`,
          );
          break;
        }
        if (!this.running || this.ownershipLost) {
          this.rollbackSkippedTodos();
          return;
        }
      }

      const rawBody = isNoteMention
        ? todo.body || ''
        : description || todo.body || '';
      const cleanedBody = stripBotMention(rawBody, this.botUsername!).trim();
      if (!cleanedBody) {
        this.recordSkippedTodo(todo.id);
        continue;
      }

      const metadata = sanitizePromptText(
        renderGitlabTodoMetadata(template, {
          project: rawProjectPath,
          project_url:
            todo.project?.web_url ||
            `${this.settings.baseUrl}/${rawProjectPath}`,
          author: authorUsername,
          target_type: todo.target_type,
          iid: String(iid),
          title: todo.target?.title ?? '',
          description,
          todo_id: String(todo.id),
        }),
      ).trim();
      const combined = metadata ? `${metadata}\n\n${cleanedBody}` : cleanedBody;
      const threadId = `${targetType}:${iid}`;
      const event: ManagedInboundEvent = {
        accountGeneration: state.generation,
        platformEventId: eventId,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: normalizedProject,
          threadId,
        },
        senderId,
        chatId: normalizedProject,
        threadId,
        subject: fitSubject(todo.target?.title),
        text: fitInboundText(combined),
        attachments: [],
        replyContext: {
          projectPath: rawProjectPath,
          targetType,
          iid,
          senderId,
        } satisfies GitlabReplyContext,
      };

      if (!this.running || this.ownershipLost) {
        this.rollbackSkippedTodos();
        return;
      }
      const previousPending = state.pending;
      const previousLastTodoId = state.cursor.lastTodoId;
      state.pending = [...state.pending, { eventId, event }];
      state.cursor.lastTodoId = Math.max(previousLastTodoId, todo.id);
      try {
        this.persist();
      } catch (error) {
        state.pending = previousPending;
        state.cursor.lastTodoId = previousLastTodoId;
        this.rollbackSkippedTodos();
        this.log(
          `Managed GitLab could not persist todo ${todo.id}: ${managedPersistErrorText(error)}; cursor held and todo not marked done.`,
        );
        return;
      }
      this.skippedRollback = null;
      stagedAny = true;

      if (!this.running || this.ownershipLost) return;
      try {
        await this.client.markTodoDone(todo.id);
        markedDoneIds.add(todo.id);
      } catch (error) {
        this.log(
          `Managed GitLab could not mark todo ${todo.id} done (${String(error)}); cursor and pending claim are already persisted.`,
        );
      }
    }

    if (!this.running || this.ownershipLost) {
      this.rollbackSkippedTodos();
      return;
    }

    if (scanSignatureReported) {
      const nextScanSignature =
        reportedScanSignature === undefined
          ? undefined
          : markedDoneIds.size === 0
            ? reportedScanSignature
            : computeTodoScanSignature(
                allTodos.filter(
                  (todo) =>
                    !(
                      typeof todo?.id === 'number' && markedDoneIds.has(todo.id)
                    ),
                ),
              );
      if (state.cursor.lastScanSignature !== nextScanSignature) {
        this.ensureSkippedRollback(state.cursor.lastTodoId, false);
        if (nextScanSignature === undefined) {
          delete state.cursor.lastScanSignature;
        } else {
          state.cursor.lastScanSignature = nextScanSignature;
        }
      }
    }

    if (!this.flushSkippedTodos()) return;

    if (
      stagedAny &&
      this.running &&
      !this.ownershipLost &&
      !this.driver.instanceStalled &&
      this.driver.registeredGeneration === state.generation
    ) {
      await this.driver.resubmitPending(this.state);
    }
  }

  private async pullOutbox(): Promise<void> {
    const state = this.state;
    await this.driver.pullOutbox<GitlabReplyContext>(state, {
      canClaim: () =>
        this.running &&
        !this.ownershipLost &&
        state !== undefined &&
        this.driver.registeredGeneration === state.generation,
      canSendSegment: () => this.running && !this.ownershipLost,
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<GitlabReplyContext> | null;
        const projectPath = context?.projectPath;
        const targetType = context?.targetType;
        const iid = context?.iid;
        const senderId = context?.senderId;
        if (
          typeof projectPath !== 'string' ||
          !isValidGitlabProjectPath(projectPath) ||
          (targetType !== 'issue' && targetType !== 'mr') ||
          typeof iid !== 'number' ||
          !Number.isSafeInteger(iid) ||
          iid < 1 ||
          typeof senderId !== 'string' ||
          senderId.length === 0 ||
          !isManagedSenderAllowed(this.policy, senderId.toLowerCase()) ||
          !this.projectAllowed(normalizeGitlabProjectPath(projectPath))
        ) {
          return { ok: false };
        }
        return {
          ok: true,
          target: {
            projectPath,
            targetType,
            iid,
            senderId,
          },
        };
      },
      prepareSegment: () => ({}),
      sendSegment: async (_delivery, segment, target) => {
        try {
          const posted = await this.client!.createNote(
            target.projectPath,
            target.targetType,
            target.iid,
            segment.text,
          );
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: posted.id,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          const definitive =
            (error as Partial<GitlabSendFailure>).definitive === true;
          return definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
        }
      },
    });
  }

  private persist(): void {
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  private stop(): void {
    this.running = false;
    this.abort?.abort();
    const client = this.client;
    this.client = undefined;
    try {
      client?.disconnect();
    } catch {
      // Best-effort client cleanup.
    }
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
