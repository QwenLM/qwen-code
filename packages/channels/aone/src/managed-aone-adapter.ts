/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  fitInboundText,
  isManagedSenderAllowed,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  managedPersistErrorText,
  resolveManagedPollInterval,
  sanitizeLogText,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import { AoneCommandError } from './a1-client.js';
import {
  AONE_DISPATCH_BUDGET,
  AONE_EVENTS_WINDOW_DAYS,
  AONE_MAX_PAGES,
  AONE_PAGE_SIZE,
  DEFAULT_AONE_PROMPT_TEMPLATE,
  REPO_PATH_RE,
  formatAoneInboundText,
  localAoneDate,
  normalizeRepos,
  renderAonePromptMetadata,
} from './aone-protocol.js';
import type { AoneCommentEvent } from './aone-protocol.js';
import type { ManagedAoneAdapterDeps } from './managed-aone-deps.js';
import {
  MANAGED_AONE_PENDING_LIMIT,
  RECENT_LIMIT,
  ManagedAoneStateStore,
} from './managed-state.js';
import type {
  AoneReplyContext,
  ManagedAoneOutboundSegment,
  ManagedAonePendingEvent,
  ManagedAoneState,
} from './managed-state.js';
import { matchTrigger, normalizeTriggerPrefixes } from './trigger.js';

export interface AoneSettings {
  readonly repos: string[];
  readonly triggerPrefixes: string[];
  readonly promptTemplate: string;
  readonly pollInterval: number;
  readonly pollIntervalRewritten?: boolean;
}

export function aoneSettings(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): AoneSettings {
  void rawConfig;
  const repos = normalizeRepos(config['repos'], 'aone');
  const triggerPrefixes = normalizeTriggerPrefixes(
    config['triggerPrefixes'],
    'aone',
  );
  const rawTemplate = config['promptTemplate'];
  if (rawTemplate !== undefined && typeof rawTemplate !== 'string') {
    throw new Error('Aone channel promptTemplate must be a string.');
  }
  const promptTemplate =
    typeof rawTemplate === 'string' && rawTemplate.trim().length > 0
      ? rawTemplate
      : DEFAULT_AONE_PROMPT_TEMPLATE;
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    repos,
    triggerPrefixes,
    promptTemplate,
    pollInterval,
    ...(rewritten ? { pollIntervalRewritten: true } : {}),
  };
}

type AoneGroupPolicy = 'open' | 'allowlist';
type AoneGroupSenderPolicy = 'open' | 'allowlist';

interface AoneGroupRule {
  readonly senders?: AoneGroupSenderPolicy;
  readonly allowedUsers?: string[];
}

interface AonePolicyState {
  readonly policy: ManagedChannelPolicy;
  readonly groupPolicy?: AoneGroupPolicy;
  readonly groups: Map<string, AoneGroupRule>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAoneGroups(raw: unknown): Map<string, AoneGroupRule> {
  const rules = new Map<string, AoneGroupRule>();
  if (raw === undefined || raw === null) return rules;
  if (!isPlainObject(raw)) {
    throw new Error('Aone channel field "groups" must be an object.');
  }
  const rawKeysByNormalized = new Map<string, string>();
  for (const [rawKey, value] of Object.entries(raw)) {
    const trimmedKey = rawKey.trim();
    if (trimmedKey !== rawKey) {
      throw new Error(
        `Aone channel field "groups" contains a key with leading or trailing whitespace "${rawKey}".`,
      );
    }
    const key = trimmedKey.toLowerCase();
    if (key.length === 0) {
      throw new Error('Aone channel field "groups" contains an empty key.');
    }
    const conflicting = rawKeysByNormalized.get(key);
    if (conflicting !== undefined) {
      throw new Error(
        `Aone channel field "groups" contains conflicting repository keys "${conflicting}" and "${trimmedKey}".`,
      );
    }
    rawKeysByNormalized.set(key, trimmedKey);
    if (key !== '*' && !REPO_PATH_RE.test(key)) {
      throw new Error(
        `Aone channel field "groups" contains an invalid repository path "${rawKey}".`,
      );
    }
    if (!isPlainObject(value)) {
      throw new Error(`Aone channel group "${rawKey}" must be an object.`);
    }
    const senders = value['senders'];
    if (
      senders !== undefined &&
      senders !== 'open' &&
      senders !== 'allowlist'
    ) {
      throw new Error(
        `Aone channel group "${rawKey}" senders must be "open" or "allowlist".`,
      );
    }
    let allowedUsers: string[] | undefined;
    const rawAllowed = value['allowedUsers'];
    if (rawAllowed !== undefined) {
      if (!Array.isArray(rawAllowed)) {
        throw new Error(
          `Aone channel group "${rawKey}" allowedUsers must be an array of strings.`,
        );
      }
      const seen = new Set<string>();
      allowedUsers = [];
      for (const entry of rawAllowed) {
        if (typeof entry !== 'string') {
          throw new Error(
            `Aone channel group "${rawKey}" allowedUsers must be an array of strings.`,
          );
        }
        if (entry.trim() !== entry) {
          throw new Error(
            `Aone channel group "${rawKey}" allowedUsers contains an entry with leading or trailing whitespace.`,
          );
        }
        // eslint-disable-next-line no-control-regex
        if (entry.length === 0 || /[\u0000-\u001f\u007f]/.test(entry)) {
          throw new Error(
            `Aone channel group "${rawKey}" allowedUsers entries must be non-empty strings without control characters.`,
          );
        }
        const lower = entry.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          allowedUsers.push(lower);
        }
      }
    }
    rules.set(key, {
      ...(senders !== undefined ? { senders } : {}),
      ...(allowedUsers !== undefined ? { allowedUsers } : {}),
    });
  }
  return rules;
}

function resolveAonePolicy(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): AonePolicyState {
  const raw = rawConfig ?? config;
  const rawGroupPolicy = raw['groupPolicy'];
  let groupPolicy: AoneGroupPolicy | undefined;
  if (rawGroupPolicy !== undefined) {
    if (rawGroupPolicy === 'pairing') {
      throw new Error(
        'The managed Aone path does not support groupPolicy "pairing"; use groupPolicy "open" or "allowlist".',
      );
    }
    if (rawGroupPolicy === 'disabled') {
      throw new Error(
        'The managed Aone path does not support groupPolicy "disabled"; set groupPolicy to "open" or "allowlist".',
      );
    }
    if (rawGroupPolicy !== 'open' && rawGroupPolicy !== 'allowlist') {
      throw new Error(
        'Aone channel groupPolicy must be one of: open, allowlist.',
      );
    }
    groupPolicy = rawGroupPolicy;
  }
  const dispatchMode =
    config['dispatchMode'] === 'steer' ? 'steer' : 'followup';
  const groups = parseAoneGroups(raw['groups'] ?? config['groups']);
  if (!groupPolicy) {
    throw new Error(
      'Aone channel requires "groupPolicy" ("open" or "allowlist") on the managed path.',
    );
  }
  // Aone comments are group messages: only groupPolicy and groups govern them.
  // privatePolicy/senderPolicy/dmPolicy apply to DMs and must never admit or
  // block repository comments. Mirror the Legacy group gate exactly:
  // groupPolicy open admits every watched repo, allowlist admits only repos
  // listed in groups; sender rules resolve repo -> "*" -> open/empty. The
  // registered senderPolicy is the narrowest envelope that covers those rules;
  // per-repo narrowing stays in groupAllowsSender.
  const repos = normalizeRepos(config['repos'], 'aone');
  const sendersFor = (repo: string): AoneGroupSenderPolicy =>
    groups.get(repo)?.senders ?? groups.get('*')?.senders ?? 'open';
  const allowedFor = (repo: string): string[] =>
    groups.get(repo)?.allowedUsers ?? groups.get('*')?.allowedUsers ?? [];
  const reachable = repos.filter(
    (repo) => groupPolicy === 'open' || groups.has(repo),
  );
  const anyOpen = reachable.some((repo) => sendersFor(repo) === 'open');
  const union = new Set<string>();
  if (!anyOpen) {
    for (const repo of reachable) {
      for (const user of allowedFor(repo)) union.add(user);
    }
  }
  const policy: ManagedChannelPolicy = {
    adapter: 'aone',
    senderPolicy: anyOpen ? 'open' : 'allowlist',
    allowedSenders: anyOpen ? [] : [...union],
    dispatchMode,
  };
  return { policy, groupPolicy, groups };
}

export interface ManagedAoneAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly rawConfig?: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedAoneAdapterDeps;
  readonly pollLoop?: boolean;
}

function commentIdFromResponse(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const id = (value as { id?: unknown }).id;
  if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) {
    return String(id);
  }
  if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  return undefined;
}

/**
 * Aone comment-polling adapter on the managed session path. Shares the durable
 * ledger store and control-plane state machine via ManagedChannelDriver; the
 * a1 CLI identity and its authenticated account are machine-local, so no
 * token or secret is persisted in the state ledger.
 */
export class ManagedAoneAdapter {
  readonly settings: AoneSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly name: string;
  private readonly workspaceCwd: string;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedAoneAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly groupPolicy?: AoneGroupPolicy;
  private readonly groups: Map<string, AoneGroupRule>;
  private readonly driver: ManagedChannelDriver<
    ManagedAonePendingEvent,
    ManagedAoneOutboundSegment
  >;

  private store?: ManagedAoneStateStore;
  private state?: ManagedAoneState;
  private accountId?: string;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private abort?: AbortController;
  private loop?: Promise<void>;
  private loggedNoClaimSlot = false;

  constructor(options: ManagedAoneAdapterOptions) {
    this.name = options.name;
    this.workspaceCwd = options.cwd;
    this.settings = aoneSettings(options.config, options.rawConfig);
    const resolvedPolicy = resolveAonePolicy(options.config, options.rawConfig);
    this.policy = resolvedPolicy.policy;
    this.groupPolicy = resolvedPolicy.groupPolicy;
    this.groups = resolvedPolicy.groups;
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.pollLoop = options.pollLoop ?? true;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed Aone pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.driver = new ManagedChannelDriver<
      ManagedAonePendingEvent,
      ManagedAoneOutboundSegment
    >({
      label: 'Aone',
      itemNoun: 'event',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running && !this.ownershipLost,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      isPendingAllowed: (event) => this.isPendingEventAllowed(event),
      policyDropReason: 'the current sender policy or repository group policy',
      latchRegistrationErrors: true,
      containTransientOrphanRefusal: true,
    });
  }

  get stateFile(): string {
    if (!this.store) {
      throw new Error('Managed Aone adapter is not connected.');
    }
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
      throw new Error('Managed Aone adapter is already connected.');
    }
    this.ownershipLost = false;
    // The lock directory and ledger are keyed by the authenticated bot
    // account; whoami is the only source of that identity and is read-only
    // (the credential itself stays in the a1 CLI login store).
    const rawAccount = await this.deps.whoami();
    const account =
      typeof rawAccount === 'string' ? rawAccount.trim().toLowerCase() : '';
    // eslint-disable-next-line no-control-regex
    if (!account || /[\u0000-\u001f\u007f]/.test(account)) {
      throw new Error('Aone identity resolution returned an invalid account.');
    }
    this.accountId = account;
    this.store = new ManagedAoneStateStore(
      this.name,
      this.workspaceCwd,
      account,
      this.controlPlane.destinationKey ?? '',
    );
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the
        // file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed Aone state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Aone state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      const nowIso = new Date((this.deps.now ?? Date.now)()).toISOString();
      this.state = loaded ?? {
        version: 1,
        generation: 1,
        cursor: { baselineAt: nowIso, repos: {} },
        pending: [],
        outbound: [],
        recent: [],
      };
      // Prune cursor keys for repos no longer watched: a stale key would skip
      // the first-observation baseline when the repo is re-added later and
      // replay its whole 3-day window as "new".
      const watched = new Set(this.settings.repos);
      for (const key of Object.keys(this.state.cursor.repos)) {
        if (!watched.has(key.toLowerCase())) {
          delete this.state.cursor.repos[key];
        }
      }
      if (this.state.cursor.lastPoll) {
        for (const key of Object.keys(this.state.cursor.lastPoll)) {
          if (!watched.has(key.toLowerCase())) {
            delete this.state.cursor.lastPoll[key];
          }
        }
      }
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.driver.resetSessionState();
      await this.driver.ensureRegistered(
        'aone',
        this.accountId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed Aone adapter stopped during connection.');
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
      if (
        !this.ownershipLost &&
        this.state &&
        this.driver.registeredGeneration === this.state.generation
      ) {
        await this.controlPlane.disconnect().catch(() => undefined);
      }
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
    if (!this.running || this.ownershipLost) return;
    this.deps.resetAoneViewCache();
    await this.driver.ensureRegistered(
      'aone',
      this.accountId!,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.pollInbound();
    await this.driver.reportOrphanedOutbound(this.state);
    await this.pullOutbox();
  }

  private groupAllowsRepo(repo: string): boolean {
    if (this.groupPolicy === 'open') return true;
    return this.groups.has(repo);
  }

  private groupAllowsSender(repo: string, senderId: string): boolean {
    const repoRule = this.groups.get(repo);
    const starRule = this.groups.get('*');
    const senders = repoRule?.senders ?? starRule?.senders ?? 'open';
    if (senders === 'open') return true;
    const allowed = repoRule?.allowedUsers ?? starRule?.allowedUsers ?? [];
    return allowed.includes(senderId);
  }

  private repoAllowedForSender(repo: string, senderId: string): boolean {
    if (!this.settings.repos.includes(repo)) return false;
    if (!isManagedSenderAllowed(this.policy, senderId)) return false;
    if (!this.groupAllowsRepo(repo)) return false;
    if (!this.groupAllowsSender(repo, senderId)) return false;
    return true;
  }

  private isPendingEventAllowed(event: ManagedInboundEvent): boolean {
    const senderId = event.senderId.toLowerCase();
    const replyContext = event.replyContext as Partial<AoneReplyContext> | null;
    const repo =
      typeof replyContext?.repo === 'string'
        ? replyContext.repo.toLowerCase()
        : event.chatId.toLowerCase();
    return this.repoAllowedForSender(repo, senderId);
  }

  private async pollInbound(): Promise<void> {
    const state = this.state!;
    if (!state || !this.running || this.ownershipLost) return;
    if (
      this.driver.instanceStalled ||
      this.driver.registeredGeneration !== state.generation
    ) {
      return;
    }
    if (state.pending.length >= MANAGED_AONE_PENDING_LIMIT) {
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          'Managed Aone has no durable claim slot; the inbound poll waits for pending admissions to settle.',
        );
      }
      return;
    }
    this.loggedNoClaimSlot = false;
    // The window is computed ONCE per tick, not per page: a walk crossing
    // local midnight would otherwise shift --since/--until between pages and
    // drop the oldest day where the not-yet-reached events sit.
    const now = new Date((this.deps.now ?? Date.now)());
    const untilStr = localAoneDate(now);
    const sinceDate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - AONE_EVENTS_WINDOW_DAYS,
    );
    const sinceStr = localAoneDate(sinceDate);
    const nowIso = now.toISOString();
    const baselineMs = Date.parse(state.cursor.baselineAt);
    for (const repo of this.settings.repos) {
      if (!this.running || this.ownershipLost) return;
      try {
        await this.pollRepo(repo, sinceStr, untilStr, nowIso, baselineMs);
      } catch (error) {
        // Per-repo isolation: a failing repo logs a sanitized, bounded line
        // and never starves the repos after it; the driver's poll cadence
        // continues even when every repo fails.
        const message = sanitizeLogText(managedPersistErrorText(error), 300);
        this.log(`Managed Aone poll failed for ${repo}: ${message}`);
      }
    }
  }

  private async pollRepo(
    repo: string,
    since: string,
    until: string,
    nowIso: string,
    baselineMs: number,
  ): Promise<void> {
    const state = this.state!;
    const cursorId = state.cursor.repos[repo];
    if (cursorId === undefined) {
      // First observation: baseline to the newest event id, dispatch nothing
      // (GitLab first-poll drain precedent). Page 1 is newest-first.
      const page = await this.fetchEventsPage(repo, 1, since, until);
      if (!this.running || this.ownershipLost) return;
      const baseline = page.reduce((max, event) => Math.max(max, event.id), 0);
      const previousRepo = state.cursor.repos[repo];
      const hadLastPoll = state.cursor.lastPoll !== undefined;
      const previousLastPoll = state.cursor.lastPoll?.[repo];
      state.cursor.repos[repo] = baseline;
      (state.cursor.lastPoll ??= {})[repo] = nowIso;
      try {
        this.persist();
      } catch (error) {
        if (previousRepo === undefined) delete state.cursor.repos[repo];
        else state.cursor.repos[repo] = previousRepo;
        if (state.cursor.lastPoll) {
          if (previousLastPoll === undefined) {
            delete state.cursor.lastPoll[repo];
          } else {
            state.cursor.lastPoll[repo] = previousLastPoll;
          }
          if (!hadLastPoll && Object.keys(state.cursor.lastPoll).length === 0) {
            delete state.cursor.lastPoll;
          }
        }
        throw error;
      }
      return;
    }

    const fresh: AoneCommentEvent[] = [];
    // Offset pagination over a newest-first list can repeat a boundary event
    // when a comment lands between two page fetches and shifts every offset;
    // dedupe by id so one comment is never dispatched twice in one poll.
    const seen = new Set<number>();
    let reachedCursor = false;
    for (let page = 1; ; page++) {
      const events = await this.fetchEventsPage(repo, page, since, until);
      if (!this.running || this.ownershipLost) return;
      for (const event of events) {
        if (event.id <= cursorId) {
          reachedCursor = true;
        } else if (!seen.has(event.id)) {
          seen.add(event.id);
          fresh.push(event);
        }
      }
      if (reachedCursor || events.length < AONE_PAGE_SIZE) break;
      if (page >= AONE_MAX_PAGES) {
        throw new AoneCommandError(
          `comment events backlog for ${repo} exceeds the platform window (${AONE_MAX_PAGES * AONE_PAGE_SIZE} events); cursor unchanged`,
        );
      }
    }

    fresh.sort((a, b) => a.id - b.id);
    const slice = fresh.slice(0, AONE_DISPATCH_BUDGET);
    let stoppedByPending = false;
    for (const event of slice) {
      if (!this.running || this.ownershipLost) return;
      if (state.pending.length >= MANAGED_AONE_PENDING_LIMIT) {
        // No durable claim slot: leave the cursor before this event so the
        // remainder is re-fetched on a later tick, never dropped.
        stoppedByPending = true;
        break;
      }
      await this.consumeEvent(repo, event, baselineMs);
    }
    if (!this.running || this.ownershipLost) return;
    // Stamp lastPoll only when the walk completely drained the fresh set and
    // pending backpressure did not stop the slice.
    if (!stoppedByPending && fresh.length <= slice.length) {
      const hadLastPoll = state.cursor.lastPoll !== undefined;
      const previousLastPoll = state.cursor.lastPoll?.[repo];
      (state.cursor.lastPoll ??= {})[repo] = nowIso;
      try {
        this.persist();
      } catch (error) {
        if (state.cursor.lastPoll) {
          if (previousLastPoll === undefined) {
            delete state.cursor.lastPoll[repo];
          } else {
            state.cursor.lastPoll[repo] = previousLastPoll;
          }
          if (!hadLastPoll && Object.keys(state.cursor.lastPoll).length === 0) {
            delete state.cursor.lastPoll;
          }
        }
        throw error;
      }
    }
  }

  private async fetchEventsPage(
    repo: string,
    page: number,
    since: string,
    until: string,
  ): Promise<AoneCommentEvent[]> {
    const raw = await this.deps.runA1Json<unknown>([
      'events',
      'repo',
      repo,
      '--type',
      'comments',
      '--since',
      since,
      '--until',
      until,
      '--per-page',
      String(AONE_PAGE_SIZE),
      '--page',
      String(page),
    ]);
    if (!Array.isArray(raw)) {
      throw new AoneCommandError('unexpected a1 events output');
    }
    return raw.map((entry) => {
      if (typeof entry !== 'object' || entry === null) {
        throw new AoneCommandError('unexpected a1 events entry shape');
      }
      const id = (entry as { id?: unknown }).id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
        throw new AoneCommandError('unexpected a1 events entry shape');
      }
      return entry as AoneCommentEvent;
    });
  }

  private commitProgress(
    repo: string,
    cursorEventId: number,
    eventId: string,
    pendingEntry: ManagedAonePendingEvent | undefined,
  ): void {
    if (!this.running || this.ownershipLost) return;
    const state = this.state!;
    const previousPending = state.pending;
    const previousRecent = state.recent;
    const hadRepo = Object.hasOwn(state.cursor.repos, repo);
    const previousRepoValue = state.cursor.repos[repo];
    if (pendingEntry) {
      state.pending = [...state.pending, pendingEntry].slice(
        -MANAGED_AONE_PENDING_LIMIT,
      );
    } else if (
      !state.recent.includes(eventId) &&
      !state.pending.some((entry) => entry.eventId === eventId)
    ) {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
    }
    state.cursor.repos[repo] = cursorEventId;
    try {
      this.persist();
    } catch (error) {
      // A failed save must not leave pending, recent, or cursor advanced in
      // memory: the next tick re-fetches and re-stages the unpersisted event
      // instead of silently dropping it.
      state.pending = previousPending;
      state.recent = previousRecent;
      if (hadRepo) state.cursor.repos[repo] = previousRepoValue;
      else delete state.cursor.repos[repo];
      throw error;
    }
  }

  private async consumeEvent(
    repo: string,
    event: AoneCommentEvent,
    baselineMs: number,
  ): Promise<void> {
    // a1 event ids are globally unique monotonic integers, stable across
    // polls, so prefixing yields a key that also binds the persisted cursor
    // entry to the exact event it settled.
    const eventId = `aone:${event.id}`;
    const skip = () => this.commitProgress(repo, event.id, eventId, undefined);

    const rawAuthor =
      typeof event.author === 'string' ? event.author : event.user?.username;
    if (typeof rawAuthor !== 'string' || rawAuthor.length === 0) {
      skip();
      return;
    }
    const author = rawAuthor.toLowerCase();
    if (author === this.accountId) {
      skip();
      return;
    }
    if (event.note?.noteable_type !== 'MergeRequest') {
      skip();
      return;
    }
    const mrId = event.mergeRequest?.id;
    if (typeof mrId !== 'number' || !Number.isSafeInteger(mrId) || mrId < 1) {
      skip();
      return;
    }
    const body = event.note?.note;
    if (typeof body !== 'string') {
      skip();
      return;
    }
    const trigger = matchTrigger(body, this.settings.triggerPrefixes);
    if (!trigger || !trigger.text) {
      skip();
      return;
    }
    const createdMs = Date.parse(event.createdAt ?? '');
    if (Number.isNaN(createdMs)) {
      this.log(
        `Managed Aone event ${event.id} has an unparseable createdAt; skipping.`,
      );
      skip();
      return;
    }
    if (createdMs < baselineMs) {
      skip();
      return;
    }
    const state = this.state!;
    const rawChatId = event.projectDetail?.path_with_namespace;
    const candidate = (
      typeof rawChatId === 'string' && rawChatId.trim().length > 0
        ? rawChatId.trim()
        : repo
    ).toLowerCase();
    const chatId = REPO_PATH_RE.test(candidate) ? candidate : repo;
    if (!this.repoAllowedForSender(chatId, author)) {
      skip();
      return;
    }
    if (
      state.pending.some((entry) => entry.eventId === eventId) ||
      state.recent.includes(eventId)
    ) {
      skip();
      return;
    }
    const rawNoteId = event.note?.id;
    const commentId = String(
      typeof rawNoteId === 'number' || typeof rawNoteId === 'string'
        ? rawNoteId
        : event.id,
    );
    const metadata = await renderAonePromptMetadata({
      template: this.settings.promptTemplate,
      repo: chatId,
      mrId,
      mrIid: event.mergeRequest?.iid,
      author,
      commentId,
      readView: (targetRepo, targetMrId) =>
        this.deps.fetchAoneView(targetRepo, targetMrId),
      onViewError: (error) => {
        this.log(
          `Managed Aone fetchView failed (metadata only): ${sanitizeLogText(
            error instanceof Error ? error.message : String(error),
            200,
          )}`,
        );
      },
    });
    if (!this.running || this.ownershipLost) return;
    const replyContext: AoneReplyContext = {
      repo: chatId,
      mrId,
      senderId: author,
      commentId,
    };
    const inbound: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId,
        threadId: `mr:${mrId}`,
      },
      senderId: author,
      chatId,
      threadId: `mr:${mrId}`,
      subject: null,
      text: fitInboundText(formatAoneInboundText(metadata, trigger.text)),
      attachments: [],
      replyContext,
    };
    this.commitProgress(repo, event.id, eventId, {
      eventId,
      event: inbound,
      repo: chatId,
    });
  }

  private async pullOutbox(): Promise<void> {
    await this.driver.pullOutbox<{ repo: string; mrId: number }>(this.state, {
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<AoneReplyContext> | null;
        const rawRepo = context?.repo;
        const mrId = context?.mrId;
        const rawSender = context?.senderId;
        if (
          typeof rawRepo !== 'string' ||
          typeof rawSender !== 'string' ||
          rawRepo.trim() !== rawRepo ||
          rawSender.trim() !== rawSender
        ) {
          return { ok: false };
        }
        const repo = rawRepo.toLowerCase();
        const senderId = rawSender.toLowerCase();
        if (
          !REPO_PATH_RE.test(repo) ||
          !this.settings.repos.includes(repo) ||
          typeof mrId !== 'number' ||
          !Number.isSafeInteger(mrId) ||
          mrId < 1 ||
          !this.repoAllowedForSender(repo, senderId)
        ) {
          return { ok: false };
        }
        return { ok: true, target: { repo, mrId } };
      },
      prepareSegment: () => ({ messageId: randomUUID() }),
      sendSegment: async (delivery, segment, target, prepared) => {
        if (segment.text.trim().length === 0) {
          this.log(
            `Managed Aone rejected blank reply segment ${segment.ordinal} for delivery ${delivery.deliveryId}.`,
          );
          return { outcome: 'rejected' };
        }
        const messageId = prepared.messageId ?? randomUUID();
        try {
          const posted = await this.deps.postComment(
            target.repo,
            target.mrId,
            segment.text,
            messageId,
          );
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: commentIdFromResponse(posted) ?? messageId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          // Conservative classification: authentication, network, timeout,
          // CLI-unavailable, and unknown a1 business errors all settle
          // unknown so the lease reconciler can recover — never rejected.
          this.log(
            `Managed Aone comment create failed for delivery ${delivery.deliveryId} (segment ${segment.ordinal}); outcome unknown: ${sanitizeLogText(
              error instanceof Error ? error.message : String(error),
              300,
            )}`,
          );
          return { outcome: 'unknown' };
        }
      },
    });
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    if (this.ownershipLost) return;
    if (this.state && this.store) this.store.save(this.state);
  }

  private stop(): void {
    this.running = false;
    this.abort?.abort();
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
