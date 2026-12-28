/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolution of the operator's `serve.sessionPrWatch` setting and its two
 * environment overrides (master design §6). Pure: no I/O, no clock.
 *
 * Loaded through the same dynamic import as the watch deps so it stays out of
 * the serve fast path's pre-listen closure.
 */

import {
  boundActionTemplateEntries,
  resolveBoundActionTemplate,
  validateBoundActionEntries,
  type BoundActionKeyVocabulary,
} from '@qwen-code/channel-base/bound-session-prompt';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base/types';
import {
  AUTOFIX_PR_DEFAULT_MAX_CONCURRENT_ROUNDS,
  AUTOFIX_PR_MAX_CONCURRENT_ROUNDS,
  AUTOFIX_PR_MIN_CONCURRENT_ROUNDS,
} from './autofix-concurrency-gate.js';

export type PrTransitionType =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change'
  | 'state_change'
  | 'checks_passed'
  | 'checks_awaiting_approval'
  | 'no_checks'
  | 'merge_queue_removed'
  | 'review_changes_requested'
  | 'unresolved_review_threads'
  | 'new_comment';

/**
 * The closed transition vocabulary. Exported so the operator setting's
 * validation and the persisted-entry check cannot drift apart.
 */
export const PR_TRANSITION_TYPES: ReadonlySet<PrTransitionType> =
  new Set<PrTransitionType>([
    'ci_failure',
    'merge_conflict',
    'head_change',
    'state_change',
    'checks_passed',
    'checks_awaiting_approval',
    'no_checks',
    'merge_queue_removed',
    'review_changes_requested',
    'unresolved_review_threads',
    'new_comment',
  ]);

export const SESSION_PR_WATCH_EVENTS_ENV = 'QWEN_SESSION_PR_WATCH_EVENTS';
export const SESSION_PR_WATCH_WAKE_DORMANT_ENV =
  'QWEN_SESSION_PR_WATCH_WAKE_DORMANT';

/** The transition types as the template-key vocabulary. */
export const SESSION_PR_WATCH_ACTION_VOCABULARY: BoundActionKeyVocabulary = {
  isEventClass: (event) => PR_TRANSITION_TYPES.has(event as PrTransitionType),
  eventClassDescription: `a transition type (${[...PR_TRANSITION_TYPES].join(', ')})`,
};

/**
 * A template map the operator must fix before the daemon starts. The resolver
 * runs outside the settings try/catch, so the throw reaches the serve entry
 * point, which prints the message and exits non-zero; no catch site
 * discriminates on the class. A typo therefore refuses startup instead of
 * silently disabling delivery.
 */
export class InvalidSessionPrWatchConfigError extends Error {
  override readonly name = 'InvalidSessionPrWatchConfigError';
}

export interface SessionPrWatchConfig {
  /** Empty means prompt transition delivery and drain are off (UI observation still runs with the refresh timer). */
  events: ReadonlySet<PrTransitionType>;
  /**
   * True when the operator configured the subscription themselves: the
   * setting key is present, or the events environment override is non-blank.
   * The deprecated channel alias applies only when this is false, so an
   * explicit setting always wins, including one that subscribes nothing.
   */
  explicit: boolean;
  wakeDormant: boolean;
  /** Absent keeps delivery on the legacy single winner with the generic prompt. */
  actions: ReadonlyMap<string, string> | undefined;
}

/** One GitHub channel this daemon hosts, as the deprecated alias reads it. */
export interface HostedGithubChannel {
  name: string;
  /** Normalised watch host (bare hostname, no port) of the channel's PRs. */
  host: string;
  prWatchEvents?: unknown;
  boundSessionActions?: unknown;
  deliverToBoundSessions?: unknown;
}

/**
 * The effective subscription after the explicit setting and, when the
 * operator set none, the deprecated per-host channel alias.
 */
export interface PrWatchSubscription {
  /** The effective event set for a normalised watch host. */
  eventsForHost(host: string): ReadonlySet<PrTransitionType>;
  /**
   * The templates for one transition type on one host. `undefined` keeps the
   * legacy single winner; a map — possibly empty — selects role-aware
   * delivery. An empty map means no role subscribed that type, which is how a
   * role-aware channel with no matching key receives nothing.
   */
  actionsForEvent(
    type: PrTransitionType,
    host: string,
  ): ReadonlyMap<string, string> | undefined;
  /** Whether any host subscribes any event. */
  anyEvents: boolean;
}

const NO_EVENTS: ReadonlySet<PrTransitionType> = new Set();
const NO_ACTIONS: ReadonlyMap<string, string> = new Map();

/** The shape `serve.sessionPrWatch` takes in settings, before validation. */
export interface SessionPrWatchSetting {
  events?: unknown;
  wakeDormant?: unknown;
  actions?: unknown;
}

function parseEvents(
  raw: unknown,
  source: string,
  onWarning: (message: string) => void,
): ReadonlySet<PrTransitionType> {
  if (raw === undefined) return new Set();
  // Only a list is accepted here. The environment's comma-separated form is
  // split by the caller, so a settings value written as a string stays the
  // type error the schema declares it to be.
  if (!Array.isArray(raw)) {
    onWarning(
      `qwen serve: ignoring invalid ${source} (expected a list of transition types)`,
    );
    return new Set();
  }
  const events = new Set<PrTransitionType>();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      onWarning(
        `qwen serve: ignoring invalid ${source} (every entry must be a transition type)`,
      );
      return new Set();
    }
    // Fold case the same way the channel alias does: the two spellings of
    // one event must not behave differently when an operator migrates a
    // value from prWatchEvents into this setting (or its env form).
    const name = entry.trim().toLowerCase();
    // A blank member comes from a trailing comma in the env form; it names no
    // event, so it is ignored rather than invalidating the whole list.
    if (name === '') continue;
    if (!PR_TRANSITION_TYPES.has(name as PrTransitionType)) {
      // A bad member narrows the watch, as the design states; emptying the
      // whole list would instead silence it while `explicit` still suppresses
      // the alias.
      onWarning(
        `qwen serve: ignoring unrecognized transition type ${entry.trim()} in ${source}`,
      );
      continue;
    }
    events.add(name as PrTransitionType);
  }
  return events;
}

function parseWakeDormant(
  raw: unknown,
  source: string,
  onWarning: (message: string) => void,
): boolean {
  if (raw === undefined) return true;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase();
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
  }
  onWarning(
    `qwen serve: ignoring invalid ${source} (expected a boolean); keeping the default`,
  );
  return true;
}

/**
 * Resolve the effective configuration. `actions` validation throws, so a
 * template typo refuses the boot rather than silently disabling delivery;
 * an unrecognized `events` member or a bad `wakeDormant` value warns and
 * narrows the watch, because neither can disable a delivery the operator
 * asked for.
 */
export function resolveSessionPrWatchConfig(
  rawSetting: unknown,
  env: Readonly<Record<string, string | undefined>>,
  onWarning: (message: string) => void = () => {},
): SessionPrWatchConfig {
  // The fast-path summary carries serve sub-keys untyped, so this consumer
  // narrows and validates rather than trusting a cast at the call site — the
  // same shape `maxSessionsFromSettings` uses.
  const setting: SessionPrWatchSetting | undefined =
    rawSetting !== null &&
    typeof rawSetting === 'object' &&
    !Array.isArray(rawSetting)
      ? (rawSetting as SessionPrWatchSetting)
      : undefined;
  if (rawSetting !== undefined && setting === undefined) {
    onWarning(
      'qwen serve: ignoring invalid serve.sessionPrWatch (expected an object)',
    );
  }
  if (setting !== undefined) {
    for (const key of Object.keys(setting)) {
      if (key !== 'events' && key !== 'wakeDormant' && key !== 'actions') {
        // A mistyped sub-key would otherwise make the config explicit with no
        // events — silently suppressing the deprecated per-host alias.
        onWarning(`qwen serve: ignoring unknown serve.sessionPrWatch.${key}`);
      }
    }
  }
  const envEvents = env[SESSION_PR_WATCH_EVENTS_ENV];
  const events =
    envEvents === undefined || envEvents.trim() === ''
      ? parseEvents(setting?.events, 'serve.sessionPrWatch.events', onWarning)
      : parseEvents(
          envEvents.split(','),
          SESSION_PR_WATCH_EVENTS_ENV,
          onWarning,
        );

  const envWake = env[SESSION_PR_WATCH_WAKE_DORMANT_ENV];
  const wakeDormant =
    envWake === undefined || envWake.trim() === ''
      ? parseWakeDormant(
          setting?.wakeDormant,
          'serve.sessionPrWatch.wakeDormant',
          onWarning,
        )
      : parseWakeDormant(envWake, SESSION_PR_WATCH_WAKE_DORMANT_ENV, onWarning);

  const source = {
    settingName: 'serve.sessionPrWatch.actions',
    ownerLabel: 'for the daemon',
  };
  let actions: ReadonlyMap<string, string> | undefined;
  try {
    const entries = boundActionTemplateEntries(setting?.actions, source);
    actions =
      entries === undefined
        ? undefined
        : validateBoundActionEntries(
            entries,
            source,
            SESSION_PR_WATCH_ACTION_VOCABULARY,
          );
  } catch (error) {
    throw new InvalidSessionPrWatchConfigError(
      error instanceof Error ? error.message : String(error),
    );
  }

  return {
    events,
    explicit:
      rawSetting !== undefined ||
      (envEvents !== undefined && envEvents.trim() !== ''),
    wakeDormant,
    actions,
  };
}

interface ParsedAliasChannel {
  name: string;
  host: string;
  events: ReadonlySet<PrTransitionType>;
  /** Undefined keeps the legacy single winner for this channel. */
  templates: ReadonlyMap<string, string> | undefined;
  /** The keys that can resolve each type, following the template chain. */
  actionsByType: ReadonlyMap<PrTransitionType, ReadonlyMap<string, string>>;
}

function parseAliasEvents(
  raw: unknown,
  channelName: string,
  log: (message: string) => void,
): ReadonlySet<PrTransitionType> {
  if (raw === undefined) return NO_EVENTS;
  if (!Array.isArray(raw)) {
    log(
      `PR watch: ignoring prWatchEvents for channel ${channelName} (expected a list)`,
    );
    return NO_EVENTS;
  }
  const events = new Set<PrTransitionType>();
  for (const value of raw) {
    if (typeof value !== 'string') {
      log(
        `PR watch: ignoring prWatchEvents for channel ${channelName} (every entry must be a transition type)`,
      );
      return NO_EVENTS;
    }
    const name = value.trim().toLowerCase();
    if (name === '') continue;
    if (!PR_TRANSITION_TYPES.has(name as PrTransitionType)) {
      // Drop only the unrecognized member: one stale value must not discard
      // the events the channel does subscribe to.
      log(
        `PR watch: ignoring unrecognized transition type ${value.trim()} in prWatchEvents for channel ${channelName}`,
      );
      continue;
    }
    events.add(name as PrTransitionType);
  }
  return events;
}

/**
 * The channel's templates as strings. Keys this alias does not recognise —
 * notification reasons, for example — are kept in the map and simply never
 * match a transition type; the channel itself is the validator for them.
 */
function parseAliasTemplates(
  raw: unknown,
  channelName: string,
  log: (message: string) => void,
): ReadonlyMap<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    log(
      `PR watch: ignoring boundSessionActions for channel ${channelName} (expected an object)`,
    );
    return undefined;
  }
  const templates = new Map<string, string>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.trim() === '') {
      log(
        `PR watch: ignoring boundSessionActions["${key}"] for channel ${channelName} (expected a non-empty template)`,
      );
      continue;
    }
    templates.set(key, value.trim());
  }
  return templates.size > 0 ? templates : undefined;
}

/**
 * The subset of a role-aware channel's templates that resolves one type,
 * after stripping the channel's `watch:` prefix. `default` and `<role>:default`
 * are kept: the resolution chain falls back to them.
 */
function aliasActionsForType(
  templates: ReadonlyMap<string, string>,
  type: PrTransitionType,
): ReadonlyMap<string, string> {
  const actions = new Map<string, string>();
  for (const [key, value] of templates) {
    if (key === 'default') {
      actions.set('default', value);
      continue;
    }
    if (key === `watch:${type}`) {
      actions.set(type, value);
      continue;
    }
    const colon = key.indexOf(':');
    if (colon === -1) continue;
    const role = key.slice(0, colon);
    if (!(PR_BINDING_ROLES as readonly string[]).includes(role)) continue;
    const event = key.slice(colon + 1);
    if (event === 'default') actions.set(`${role}:default`, value);
    else if (event === `watch:${type}`) actions.set(`${role}:${type}`, value);
  }
  return actions;
}

function aliasCanDeliver(
  actions: ReadonlyMap<string, string>,
  type: PrTransitionType,
): boolean {
  if (actions.size === 0) return false;
  if (resolveBoundActionTemplate(actions, undefined, type) !== undefined) {
    return true;
  }
  return PR_BINDING_ROLES.some(
    (role) => resolveBoundActionTemplate(actions, role, type) !== undefined,
  );
}

/**
 * The deprecated per-host alias: each hosted GitHub channel contributes its
 * `prWatchEvents` and its `watch:*` actions for PRs on its web host. An
 * explicit setting never reaches here, so it wins by construction.
 */
function resolveAlias(
  channels: readonly HostedGithubChannel[],
  log: (message: string) => void,
): PrWatchSubscription {
  const parsed: ParsedAliasChannel[] = [];
  for (const channel of channels) {
    // The channel requires this for prWatchEvents; a stale configuration that
    // violates it must contribute neither events nor actions.
    if (channel.deliverToBoundSessions !== true) continue;
    const events = parseAliasEvents(channel.prWatchEvents, channel.name, log);
    if (events.size === 0) continue;
    const templates = parseAliasTemplates(
      channel.boundSessionActions,
      channel.name,
      log,
    );
    const actionsByType = new Map<
      PrTransitionType,
      ReadonlyMap<string, string>
    >();
    if (templates !== undefined) {
      for (const type of events) {
        actionsByType.set(type, aliasActionsForType(templates, type));
      }
    }
    parsed.push({
      name: channel.name,
      host: channel.host,
      events,
      templates,
      actionsByType,
    });
  }

  const byHost = new Map<string, ParsedAliasChannel[]>();
  for (const channel of parsed) {
    const list = byHost.get(channel.host) ?? [];
    // Two workspaces may carry the same channel name; the first by name is
    // the one the conflict rule selects, so one entry per name is enough.
    if (!list.some((existing) => existing.name === channel.name)) {
      list.push(channel);
    }
    byHost.set(channel.host, list);
  }

  const eventsByHost = new Map<string, ReadonlySet<PrTransitionType>>();
  const actionsByHost = new Map<
    string,
    Map<PrTransitionType, ReadonlyMap<string, string> | undefined>
  >();
  const activeHosts: string[] = [];
  for (const [host, hostChannels] of byHost) {
    const events = new Set<PrTransitionType>();
    for (const channel of hostChannels) {
      for (const type of channel.events) events.add(type);
    }
    if (events.size === 0) continue;
    activeHosts.push(host);
    eventsByHost.set(host, events);
    const sorted = [...hostChannels].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const selections = new Map<
      PrTransitionType,
      ReadonlyMap<string, string> | undefined
    >();
    for (const type of events) {
      const candidates = sorted.filter((channel) => channel.events.has(type));
      const deliverable = candidates.filter(
        (channel) =>
          channel.templates === undefined ||
          aliasCanDeliver(channel.actionsByType.get(type)!, type),
      );
      // A role-aware channel with no key for this type is still selected when
      // no channel can deliver: it stays role-aware, and the drain drops the
      // entry because no role subscribed it. Falling back to the single
      // winner would deliver to everyone instead.
      const chosen = deliverable.length > 0 ? deliverable[0]! : candidates[0]!;
      selections.set(
        type,
        chosen.templates === undefined
          ? undefined
          : chosen.actionsByType.get(type)!,
      );
      if (deliverable.length > 1) {
        log(
          `PR watch: channels ${deliverable.map((c) => c.name).join(', ')} on ${host} all deliver ${type}; using ${chosen.name}`,
        );
      }
    }
    actionsByHost.set(host, selections);
  }

  if (activeHosts.length > 0) {
    log(
      `PR watch: reading the deprecated channel alias for ${activeHosts.join(', ')}`,
    );
  }

  return {
    eventsForHost: (host) => eventsByHost.get(host) ?? NO_EVENTS,
    // An unsubscribed type (or host) yields the empty map, not undefined: the
    // drain reads undefined as the legacy single-winner and would deliver a
    // pending entry for an event the operator just removed.
    actionsForEvent: (type, host) => {
      const byType = actionsByHost.get(host);
      if (!byType || !byType.has(type)) return NO_ACTIONS;
      return byType.get(type);
    },
    anyEvents: activeHosts.length > 0,
  };
}

/** The effective subscription: explicit setting first, deprecated alias else. */
export function resolvePrWatchSubscription(
  config: SessionPrWatchConfig,
  channels: readonly HostedGithubChannel[],
  log: (message: string) => void = () => {},
): PrWatchSubscription {
  if (config.explicit) {
    return {
      eventsForHost: () => config.events,
      // undefined keeps the legacy single winner; an explicitly configured
      // empty map stays empty so no role matches and pending entries drop.
      actionsForEvent: () =>
        config.actions === undefined ? undefined : config.actions,
      anyEvents: config.events.size > 0,
    };
  }
  return resolveAlias(channels, log);
}

/** A stable identity for the alias inputs, so an edit rebuilds the deps. */
export function prWatchChannelsSignature(
  channels: readonly HostedGithubChannel[],
): string {
  return [...channels]
    .map(
      (channel) =>
        `${channel.host}\u0000${channel.name}\u0000${JSON.stringify(channel.prWatchEvents ?? null)}\u0000${JSON.stringify(channel.boundSessionActions ?? null)}\u0000${String(channel.deliverToBoundSessions ?? null)}`,
    )
    .sort()
    .join('\u0001');
}

export type AutofixPrOnMergedMode = 'notify_only' | 'safe_closeout';

export interface AutofixPrConfig {
  /** Global concurrency cap across active autofix repair rounds (1..16). */
  maxConcurrentRounds: number;
  /**
   * When true, the daemon central PR watch driver schedules bounded autofix
   * rounds from observation/drain events without pinning resident crons.
   */
  centralDriver: boolean;
  /** Post-merge closeout behavior when an observed PR transitions to merged. */
  onMerged: AutofixPrOnMergedMode;
  /**
   * When true in `safe_closeout` mode, deletes the local merged branch using
   * its pinned OID after detaching a clean dedicated linked worktree, and the
   * `origin` branch when it still points at that same OID.
   */
  deleteMergedBranch: boolean;
  /**
   * Optional post-fix multi-round audit pipeline configuration (user/system
   * scope only; repository workspace overrides are stripped for trust safety).
   * Always populated by `resolveAutofixPrConfig`; direct programmatic configs
   * may omit it (treated as disabled defaults).
   */
  audit?: AutofixPrAuditConfig;
  /**
   * Optional PR repair model pool configuration (user/system scope only;
   * repository workspace overrides are stripped for trust safety). Always
   * populated by `resolveAutofixPrConfig`; direct programmatic configs may
   * omit it (treated as unconfigured no-op defaults).
   */
  repair?: AutofixPrRepairConfig;
  /**
   * True only when the operator explicitly supplied a `serve.autofixPr` object.
   * Default-resolved configs (no setting) leave `configured: false` so the
   * driver stays inert and existing daemon installations see zero new closeout
   * traffic. Direct programmatic configs omit it (treated as configured).
   */
  configured?: boolean;
}

export type AutofixAuditReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'default'
  | 'none';

export const AUTOFIX_PR_AUDIT_REASONING_EFFORTS: readonly AutofixAuditReasoningEffort[] =
  ['low', 'medium', 'high', 'xhigh', 'max', 'default', 'none'] as const;

const AUTOFIX_PR_AUDIT_REASONING_EFFORT_SET = new Set<string>(
  AUTOFIX_PR_AUDIT_REASONING_EFFORTS,
);

export const AUTOFIX_PR_AUDIT_DEFAULT_REASONING_EFFORT: AutofixAuditReasoningEffort =
  'max';
export const AUTOFIX_PR_AUDIT_MAX_MODEL_ID_LENGTH = 256;
export const AUTOFIX_PR_AUDIT_MAX_FALLBACK_MODELS = 8;
export const AUTOFIX_PR_AUDIT_MIN_OPEN_ENDED_CLEAN_ROUNDS = 1;
export const AUTOFIX_PR_AUDIT_MAX_OPEN_ENDED_CLEAN_ROUNDS = 5;
export const AUTOFIX_PR_AUDIT_DEFAULT_OPEN_ENDED_CLEAN_ROUNDS = 2;
export const AUTOFIX_PR_AUDIT_MIN_MAX_AUDIT_ROUNDS = 1;
export const AUTOFIX_PR_AUDIT_MAX_MAX_AUDIT_ROUNDS = 10;
export const AUTOFIX_PR_AUDIT_DEFAULT_MAX_AUDIT_ROUNDS = 5;
export const AUTOFIX_PR_AUDIT_MIN_CONCURRENT_AUDITS = 1;
export const AUTOFIX_PR_AUDIT_MAX_CONCURRENT_AUDITS = 8;
export const AUTOFIX_PR_AUDIT_DEFAULT_CONCURRENT_AUDITS = 2;
export const AUTOFIX_PR_AUDIT_MIN_TIMEOUT_MS = 60_000;
export const AUTOFIX_PR_AUDIT_MAX_TIMEOUT_MS = 3_600_000;
export const AUTOFIX_PR_AUDIT_DEFAULT_TIMEOUT_MS = 900_000;

export interface AutofixPrAuditConfig {
  /** When true (together with centralDriver), run post-fix audit rounds. */
  readonly enabled: boolean;
  /** Preferred ACP modelServiceId; empty means workspace default. */
  readonly modelServiceId: string;
  /** Ordered fallback ACP modelServiceIds (up to 8). */
  readonly fallbackModelServiceIds: readonly string[];
  /** Explicit reasoningEffort passed via startupConfig. */
  readonly reasoningEffort: AutofixAuditReasoningEffort;
  /** Consecutive CLEAN Stage 1 open-ended rounds required before Stage 2. */
  readonly openEndedCleanRounds: number;
  /** Hard cap on total audit rounds per fix-audit cycle before needs_human. */
  readonly maxAuditRounds: number;
  /** Whether Stage 2 adversarial red-team audit runs after Stage 1. */
  readonly adversarial: boolean;
  /** Global cap on concurrent read-only audit sessions. */
  readonly maxConcurrentAudits: number;
  /** Per-round wall-clock timeout in milliseconds. */
  readonly auditTimeoutMs: number;
}

export const DEFAULT_AUTOFIX_PR_AUDIT_CONFIG: AutofixPrAuditConfig =
  Object.freeze({
    enabled: false,
    modelServiceId: '',
    fallbackModelServiceIds: Object.freeze([]),
    reasoningEffort: AUTOFIX_PR_AUDIT_DEFAULT_REASONING_EFFORT,
    openEndedCleanRounds: AUTOFIX_PR_AUDIT_DEFAULT_OPEN_ENDED_CLEAN_ROUNDS,
    maxAuditRounds: AUTOFIX_PR_AUDIT_DEFAULT_MAX_AUDIT_ROUNDS,
    adversarial: true,
    maxConcurrentAudits: AUTOFIX_PR_AUDIT_DEFAULT_CONCURRENT_AUDITS,
    auditTimeoutMs: AUTOFIX_PR_AUDIT_DEFAULT_TIMEOUT_MS,
  });

export const AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH = 256;
export const AUTOFIX_PR_REPAIR_MAX_FALLBACK_MODELS = 8;
export const AUTOFIX_PR_REPAIR_MIN_ESCALATE_FAILURES = 1;
export const AUTOFIX_PR_REPAIR_MAX_ESCALATE_FAILURES = 10;
export const AUTOFIX_PR_REPAIR_DEFAULT_ESCALATE_FAILURES = 2;
export const AUTOFIX_PR_REPAIR_MIN_COOLDOWN_MS = 5_000;
export const AUTOFIX_PR_REPAIR_MAX_COOLDOWN_MS = 3_600_000;
export const AUTOFIX_PR_REPAIR_DEFAULT_COOLDOWN_MS = 120_000;

export interface AutofixPrRepairConfig {
  /** Preferred ACP modelServiceId for repair rounds; empty keeps current model. */
  readonly modelServiceId: string;
  /** Ordered fallback ACP modelServiceIds (up to 8) for multi-channel failover. */
  readonly fallbackModelServiceIds: readonly string[];
  /** Optional stronger ACP modelServiceId used after consecutive PR failures. */
  readonly escalationModelServiceId: string;
  /** Consecutive failed repair rounds on a PR before escalating (1..10). */
  readonly escalateAfterConsecutiveFailures: number;
  /** Cooldown duration in milliseconds after failover-eligible channel failure. */
  readonly cooldownMs: number;
}

export const DEFAULT_AUTOFIX_PR_REPAIR_CONFIG: AutofixPrRepairConfig =
  Object.freeze({
    modelServiceId: '',
    fallbackModelServiceIds: Object.freeze([]),
    escalationModelServiceId: '',
    escalateAfterConsecutiveFailures:
      AUTOFIX_PR_REPAIR_DEFAULT_ESCALATE_FAILURES,
    cooldownMs: AUTOFIX_PR_REPAIR_DEFAULT_COOLDOWN_MS,
  });

export type ResolvedAutofixPrConfig = AutofixPrConfig & {
  readonly audit: AutofixPrAuditConfig;
  readonly repair: AutofixPrRepairConfig;
};

const KNOWN_AUTOFIX_PR_KEYS = new Set<string>([
  'maxConcurrentRounds',
  'centralDriver',
  'onMerged',
  'deleteMergedBranch',
  'audit',
  'repair',
]);

const KNOWN_AUTOFIX_PR_AUDIT_KEYS = new Set<string>([
  'enabled',
  'modelServiceId',
  'fallbackModelServiceIds',
  'reasoningEffort',
  'openEndedCleanRounds',
  'maxAuditRounds',
  'adversarial',
  'maxConcurrentAudits',
  'auditTimeoutMs',
]);

const KNOWN_AUTOFIX_PR_REPAIR_KEYS = new Set<string>([
  'modelServiceId',
  'fallbackModelServiceIds',
  'escalationModelServiceId',
  'escalateAfterConsecutiveFailures',
  'cooldownMs',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

function parseModelServiceIdOption(
  rawSetting: Record<string, unknown>,
  key: string,
  pathLabel: string,
  maxLength: number,
  onWarning: (message: string) => void,
): string {
  if (!(key in rawSetting) || rawSetting[key] === undefined) {
    return '';
  }
  const raw = rawSetting[key];
  if (typeof raw !== 'string') {
    onWarning(`${pathLabel} must be a string; falling back to "".`);
    return '';
  }
  const trimmed = raw.trim();
  if (trimmed.length <= maxLength && !hasControlChars(raw)) {
    return trimmed;
  }
  onWarning(
    `${pathLabel} must be at most ${maxLength} characters without control characters; falling back to "".`,
  );
  return '';
}

function parseFallbackModelServiceIdsOption(
  rawSetting: Record<string, unknown>,
  key: string,
  pathLabel: string,
  maxLength: number,
  maxItems: number,
  onWarning: (message: string) => void,
): readonly string[] {
  const result: string[] = [];
  if (!(key in rawSetting) || rawSetting[key] === undefined) {
    return Object.freeze(result);
  }
  const raw = rawSetting[key];
  if (!Array.isArray(raw)) {
    onWarning(`${pathLabel} must be an array of strings; falling back to [].`);
    return Object.freeze(result);
  }
  const seen = new Set<string>();
  let truncated = false;
  for (const item of raw) {
    if (typeof item !== 'string') {
      onWarning(`${pathLabel}: ignoring non-string entry.`);
      continue;
    }
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > maxLength ||
      hasControlChars(item)
    ) {
      onWarning(
        `${pathLabel}: ignoring invalid modelServiceId entry (expected 1-${maxLength} characters without control characters).`,
      );
      continue;
    }
    if (seen.has(trimmed)) continue;
    if (result.length >= maxItems) {
      truncated = true;
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  if (truncated) {
    onWarning(
      `${pathLabel} exceeds ${maxItems} entries; truncating to the first ${maxItems}.`,
    );
  }
  return Object.freeze(result);
}

function parseBoundedIntOption(
  rawSetting: Record<string, unknown>,
  key: string,
  pathLabel: string,
  min: number,
  max: number,
  fallback: number,
  onWarning: (message: string) => void,
): number {
  if (!(key in rawSetting) || rawSetting[key] === undefined) {
    return fallback;
  }
  const raw = rawSetting[key];
  if (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= min &&
    raw <= max
  ) {
    return raw;
  }
  onWarning(
    `${pathLabel} must be an integer between ${min} and ${max} (got ${String(raw)}); falling back to ${fallback}.`,
  );
  return fallback;
}

/**
 * Resolves the user/system-scoped `serve.autofixPr.audit` sub-configuration.
 * Invalid values warn and fall back to conservative defaults (disabled by
 * default). Repository workspace-scoped overrides are stripped upstream for
 * trust safety before reaching this resolver.
 */
export function resolveAutofixPrAuditConfig(
  rawSetting: unknown,
  onWarning: (message: string) => void = () => {},
): AutofixPrAuditConfig {
  if (rawSetting === undefined || rawSetting === null) {
    return DEFAULT_AUTOFIX_PR_AUDIT_CONFIG;
  }
  if (!isPlainRecord(rawSetting)) {
    onWarning(
      'serve.autofixPr.audit must be an object; using conservative defaults.',
    );
    return DEFAULT_AUTOFIX_PR_AUDIT_CONFIG;
  }

  for (const key of Object.keys(rawSetting)) {
    if (!KNOWN_AUTOFIX_PR_AUDIT_KEYS.has(key)) {
      onWarning(`serve.autofixPr.audit: ignoring unknown key "${key}".`);
    }
  }

  let enabled = DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.enabled;
  if ('enabled' in rawSetting && rawSetting['enabled'] !== undefined) {
    const raw = rawSetting['enabled'];
    if (typeof raw === 'boolean') {
      enabled = raw;
    } else {
      onWarning(
        `serve.autofixPr.audit.enabled must be a boolean; falling back to ${String(DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.enabled)}.`,
      );
    }
  }

  const modelServiceId = parseModelServiceIdOption(
    rawSetting,
    'modelServiceId',
    'serve.autofixPr.audit.modelServiceId',
    AUTOFIX_PR_AUDIT_MAX_MODEL_ID_LENGTH,
    onWarning,
  );

  const fallbackModelServiceIds = parseFallbackModelServiceIdsOption(
    rawSetting,
    'fallbackModelServiceIds',
    'serve.autofixPr.audit.fallbackModelServiceIds',
    AUTOFIX_PR_AUDIT_MAX_MODEL_ID_LENGTH,
    AUTOFIX_PR_AUDIT_MAX_FALLBACK_MODELS,
    onWarning,
  );

  let reasoningEffort: AutofixAuditReasoningEffort =
    DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.reasoningEffort;
  if (
    'reasoningEffort' in rawSetting &&
    rawSetting['reasoningEffort'] !== undefined
  ) {
    const raw = rawSetting['reasoningEffort'];
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (AUTOFIX_PR_AUDIT_REASONING_EFFORT_SET.has(normalized)) {
      reasoningEffort = normalized as AutofixAuditReasoningEffort;
    } else {
      onWarning(
        `serve.autofixPr.audit.reasoningEffort must be one of ${AUTOFIX_PR_AUDIT_REASONING_EFFORTS.join(', ')} (got ${String(raw)}); falling back to "${DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.reasoningEffort}".`,
      );
    }
  }

  const openEndedCleanRounds = parseBoundedIntOption(
    rawSetting,
    'openEndedCleanRounds',
    'serve.autofixPr.audit.openEndedCleanRounds',
    AUTOFIX_PR_AUDIT_MIN_OPEN_ENDED_CLEAN_ROUNDS,
    AUTOFIX_PR_AUDIT_MAX_OPEN_ENDED_CLEAN_ROUNDS,
    AUTOFIX_PR_AUDIT_DEFAULT_OPEN_ENDED_CLEAN_ROUNDS,
    onWarning,
  );

  const maxAuditRounds = parseBoundedIntOption(
    rawSetting,
    'maxAuditRounds',
    'serve.autofixPr.audit.maxAuditRounds',
    AUTOFIX_PR_AUDIT_MIN_MAX_AUDIT_ROUNDS,
    AUTOFIX_PR_AUDIT_MAX_MAX_AUDIT_ROUNDS,
    AUTOFIX_PR_AUDIT_DEFAULT_MAX_AUDIT_ROUNDS,
    onWarning,
  );

  if (openEndedCleanRounds > maxAuditRounds) {
    onWarning(
      `serve.autofixPr.audit.openEndedCleanRounds (${openEndedCleanRounds}) exceeds maxAuditRounds (${maxAuditRounds}); maxAuditRounds will cap total rounds.`,
    );
  }

  let adversarial = DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.adversarial;
  if ('adversarial' in rawSetting && rawSetting['adversarial'] !== undefined) {
    const raw = rawSetting['adversarial'];
    if (typeof raw === 'boolean') {
      adversarial = raw;
    } else {
      onWarning(
        `serve.autofixPr.audit.adversarial must be a boolean; falling back to ${String(DEFAULT_AUTOFIX_PR_AUDIT_CONFIG.adversarial)}.`,
      );
    }
  }

  const maxConcurrentAudits = parseBoundedIntOption(
    rawSetting,
    'maxConcurrentAudits',
    'serve.autofixPr.audit.maxConcurrentAudits',
    AUTOFIX_PR_AUDIT_MIN_CONCURRENT_AUDITS,
    AUTOFIX_PR_AUDIT_MAX_CONCURRENT_AUDITS,
    AUTOFIX_PR_AUDIT_DEFAULT_CONCURRENT_AUDITS,
    onWarning,
  );

  const auditTimeoutMs = parseBoundedIntOption(
    rawSetting,
    'auditTimeoutMs',
    'serve.autofixPr.audit.auditTimeoutMs',
    AUTOFIX_PR_AUDIT_MIN_TIMEOUT_MS,
    AUTOFIX_PR_AUDIT_MAX_TIMEOUT_MS,
    AUTOFIX_PR_AUDIT_DEFAULT_TIMEOUT_MS,
    onWarning,
  );

  return {
    enabled,
    modelServiceId,
    fallbackModelServiceIds,
    reasoningEffort,
    openEndedCleanRounds,
    maxAuditRounds,
    adversarial,
    maxConcurrentAudits,
    auditTimeoutMs,
  };
}

/**
 * Resolves the user/system-scoped `serve.autofixPr.repair` sub-configuration.
 * Invalid values warn and fall back to conservative unconfigured defaults.
 */
export function resolveAutofixPrRepairConfig(
  rawSetting: unknown,
  onWarning: (message: string) => void = () => {},
): AutofixPrRepairConfig {
  if (rawSetting === undefined || rawSetting === null) {
    return DEFAULT_AUTOFIX_PR_REPAIR_CONFIG;
  }
  if (!isPlainRecord(rawSetting)) {
    onWarning(
      'serve.autofixPr.repair must be an object; using conservative defaults.',
    );
    return DEFAULT_AUTOFIX_PR_REPAIR_CONFIG;
  }

  for (const key of Object.keys(rawSetting)) {
    if (!KNOWN_AUTOFIX_PR_REPAIR_KEYS.has(key)) {
      onWarning(`serve.autofixPr.repair: ignoring unknown key "${key}".`);
    }
  }

  const modelServiceId = parseModelServiceIdOption(
    rawSetting,
    'modelServiceId',
    'serve.autofixPr.repair.modelServiceId',
    AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH,
    onWarning,
  );

  const fallbackModelServiceIds = parseFallbackModelServiceIdsOption(
    rawSetting,
    'fallbackModelServiceIds',
    'serve.autofixPr.repair.fallbackModelServiceIds',
    AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH,
    AUTOFIX_PR_REPAIR_MAX_FALLBACK_MODELS,
    onWarning,
  );

  const escalationModelServiceId = parseModelServiceIdOption(
    rawSetting,
    'escalationModelServiceId',
    'serve.autofixPr.repair.escalationModelServiceId',
    AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH,
    onWarning,
  );

  const escalateAfterConsecutiveFailures = parseBoundedIntOption(
    rawSetting,
    'escalateAfterConsecutiveFailures',
    'serve.autofixPr.repair.escalateAfterConsecutiveFailures',
    AUTOFIX_PR_REPAIR_MIN_ESCALATE_FAILURES,
    AUTOFIX_PR_REPAIR_MAX_ESCALATE_FAILURES,
    AUTOFIX_PR_REPAIR_DEFAULT_ESCALATE_FAILURES,
    onWarning,
  );

  const cooldownMs = parseBoundedIntOption(
    rawSetting,
    'cooldownMs',
    'serve.autofixPr.repair.cooldownMs',
    AUTOFIX_PR_REPAIR_MIN_COOLDOWN_MS,
    AUTOFIX_PR_REPAIR_MAX_COOLDOWN_MS,
    AUTOFIX_PR_REPAIR_DEFAULT_COOLDOWN_MS,
    onWarning,
  );

  return {
    modelServiceId,
    fallbackModelServiceIds,
    escalationModelServiceId,
    escalateAfterConsecutiveFailures,
    cooldownMs,
  };
}

/**
 * Resolves the operator-only `serve.autofixPr` settings section. Invalid
 * fields warn and fall back to conservative defaults rather than rejecting
 * daemon startup.
 */
export function resolveAutofixPrConfig(
  rawSetting: unknown,
  onWarning: (message: string) => void = () => {},
): ResolvedAutofixPrConfig {
  const defaults: ResolvedAutofixPrConfig = {
    maxConcurrentRounds: AUTOFIX_PR_DEFAULT_MAX_CONCURRENT_ROUNDS,
    centralDriver: false,
    onMerged: 'notify_only',
    deleteMergedBranch: false,
    audit: DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
    repair: DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
    configured: false,
  };
  if (rawSetting === undefined || rawSetting === null) {
    return defaults;
  }
  if (!isPlainRecord(rawSetting)) {
    onWarning(
      'serve.autofixPr must be an object; using conservative defaults.',
    );
    return defaults;
  }

  for (const key of Object.keys(rawSetting)) {
    if (!KNOWN_AUTOFIX_PR_KEYS.has(key)) {
      onWarning(`serve.autofixPr: ignoring unknown key "${key}".`);
    }
  }

  let maxConcurrentRounds = defaults.maxConcurrentRounds;
  if (
    'maxConcurrentRounds' in rawSetting &&
    rawSetting['maxConcurrentRounds'] !== undefined
  ) {
    const raw = rawSetting['maxConcurrentRounds'];
    if (
      typeof raw === 'number' &&
      Number.isInteger(raw) &&
      raw >= AUTOFIX_PR_MIN_CONCURRENT_ROUNDS &&
      raw <= AUTOFIX_PR_MAX_CONCURRENT_ROUNDS
    ) {
      maxConcurrentRounds = raw;
    } else {
      onWarning(
        `serve.autofixPr.maxConcurrentRounds must be an integer between ${AUTOFIX_PR_MIN_CONCURRENT_ROUNDS} and ${AUTOFIX_PR_MAX_CONCURRENT_ROUNDS} (got ${String(raw)}); falling back to ${defaults.maxConcurrentRounds}.`,
      );
    }
  }

  let centralDriver = defaults.centralDriver;
  if (
    'centralDriver' in rawSetting &&
    rawSetting['centralDriver'] !== undefined
  ) {
    const raw = rawSetting['centralDriver'];
    if (typeof raw === 'boolean') {
      centralDriver = raw;
    } else {
      onWarning(
        `serve.autofixPr.centralDriver must be a boolean; falling back to ${String(defaults.centralDriver)}.`,
      );
    }
  }

  let onMerged: AutofixPrOnMergedMode = defaults.onMerged;
  if ('onMerged' in rawSetting && rawSetting['onMerged'] !== undefined) {
    const raw = rawSetting['onMerged'];
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (normalized === 'notify_only' || normalized === 'safe_closeout') {
      onMerged = normalized;
    } else {
      onWarning(
        `serve.autofixPr.onMerged must be "notify_only" or "safe_closeout" (got ${String(raw)}); falling back to "${defaults.onMerged}".`,
      );
    }
  }

  let deleteMergedBranch = defaults.deleteMergedBranch;
  if (
    'deleteMergedBranch' in rawSetting &&
    rawSetting['deleteMergedBranch'] !== undefined
  ) {
    const raw = rawSetting['deleteMergedBranch'];
    if (typeof raw === 'boolean') {
      deleteMergedBranch = raw;
    } else {
      onWarning(
        `serve.autofixPr.deleteMergedBranch must be a boolean; falling back to ${String(defaults.deleteMergedBranch)}.`,
      );
    }
  }

  const audit = resolveAutofixPrAuditConfig(rawSetting['audit'], onWarning);
  const repair = resolveAutofixPrRepairConfig(rawSetting['repair'], onWarning);

  return {
    maxConcurrentRounds,
    centralDriver,
    onMerged,
    deleteMergedBranch,
    audit,
    repair,
    configured: true,
  };
}
