/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PrAttentionState } from '../../utils/prAttention';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

/** Must match `BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS` in `@qwen-code/channel-base`. */
export const PR_ACTION_TEMPLATE_MAX_CODE_POINTS = 2_000;

/** Must match `BOUND_ACTION_VARIABLE_MAX_CODE_POINTS` in `@qwen-code/channel-base`. */
export const PR_ACTION_VARIABLE_MAX_CODE_POINTS = 200;

/** Must match `PR_BINDING_ROLES` in `@qwen-code/channel-base`. */
export const PR_TEMPLATE_ROLES = ['fix', 'review', 'verify'] as const;
export type PrTemplateRole = (typeof PR_TEMPLATE_ROLES)[number];

/** Must match `PR_TRANSITION_TYPES` in `packages/serve/src/server/pr-watch-config.ts`. */
export const PR_TEMPLATE_EVENT_KEYS = [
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
] as const;
export type PrTemplateEventKey = (typeof PR_TEMPLATE_EVENT_KEYS)[number];

const VALID_ROLES: ReadonlySet<string> = new Set(PR_TEMPLATE_ROLES);
const VALID_EVENTS: ReadonlySet<string> = new Set(PR_TEMPLATE_EVENT_KEYS);

export type PrActionTemplateMap = ReadonlyMap<string, string>;

export interface PrTemplateVariables {
  readonly repo: string;
  readonly pr: string;
  readonly url: string;
  readonly event: string;
  readonly sender: string;
  readonly role: string;
}

export interface RenderedPrActionPrompt {
  readonly prompt: string;
  readonly prNumberOffset?: number;
}

export interface ResolvedPrActionPrompt extends RenderedPrActionPrompt {
  readonly source: 'template' | 'builtin';
  readonly matchedKey?: string;
  /** Writable `serve.sessionPrWatch.actions` key for saving overrides, when this action has one. */
  readonly templateKey?: string;
  /** Raw matched template before variable substitution, when `source === 'template'`. */
  readonly rawTemplate?: string;
  readonly eventClass?: PrTemplateEventKey;
  readonly role?: PrTemplateRole;
}

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function isValidPrActionTemplateKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  let event = key;
  const colon = key.indexOf(':');
  if (colon !== -1 && VALID_ROLES.has(key.slice(0, colon))) {
    event = key.slice(colon + 1);
  }
  return event === 'default' || VALID_EVENTS.has(event);
}

export function validatePrActionTemplate(
  template: string,
): 'empty' | 'too_long' | undefined {
  const trimmed = template.trim();
  if (!trimmed) return 'empty';
  if (countCodePoints(trimmed) > PR_ACTION_TEMPLATE_MAX_CODE_POINTS) {
    return 'too_long';
  }
  return undefined;
}

/**
 * Extract validated `serve.sessionPrWatch.actions` entries into a prototype-free `Map`.
 * Malformed or unrecognized keys (including `__proto__`, `constructor`, `prototype`)
 * and invalid values are silently dropped on read.
 */
export function extractPrActionTemplates(raw: unknown): PrActionTemplateMap {
  const map = new Map<string, string>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return map;
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidPrActionTemplateKey(key)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (countCodePoints(trimmed) > PR_ACTION_TEMPLATE_MAX_CODE_POINTS) {
      continue;
    }
    map.set(key, trimmed);
  }
  return map;
}

/**
 * Build a plain JSON-serializable object from an existing template map plus optional updates/deletions.
 * Every key is checked against the closed vocabulary so prototype keys can never enter the payload.
 */
export function serializePrActionTemplates(
  base: PrActionTemplateMap,
  updates?: ReadonlyArray<readonly [string, string | undefined]>,
): Record<string, string> {
  const merged = new Map<string, string>(base);
  if (updates) {
    for (const [key, value] of updates) {
      if (!isValidPrActionTemplateKey(key)) continue;
      if (value === undefined) {
        merged.delete(key);
        continue;
      }
      const trimmed = value.trim();
      if (
        !trimmed ||
        countCodePoints(trimmed) > PR_ACTION_TEMPLATE_MAX_CODE_POINTS
      ) {
        continue;
      }
      merged.set(key, trimmed);
    }
  }
  const out: Record<string, string> = {};
  for (const [key, value] of merged) {
    if (isValidPrActionTemplateKey(key)) {
      out[key] = value;
    }
  }
  return out;
}

function sanitizeTemplateVar(value: string, cap = false): string {
  const cleaned = value
    .replace(/[\r\n]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
  if (!cap) return cleaned;
  const chars = Array.from(cleaned);
  return chars.length > PR_ACTION_VARIABLE_MAX_CODE_POINTS
    ? `${chars.slice(0, PR_ACTION_VARIABLE_MAX_CODE_POINTS).join('')}[truncated]`
    : cleaned;
}

export function extractPrRepoAndNumber(url: string): {
  repo: string;
  pr: string;
} {
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(
      /^\/([^/]+(?:\/[^/]+)+?)\/(?:-\/merge_requests|merge_requests|pull|pulls)\/(\d+)(?:\/|$)/,
    );
    if (match) {
      return { repo: match[1]!, pr: match[2]! };
    }
  } catch {
    // Unparseable URL falls back to empty tokens.
  }
  return { repo: '', pr: '' };
}

/**
 * Substitute `%repo%`, `%pr%`, `%url%`, `%event%`, `%sender%`, `%role%`, and `%%`.
 * Uses a `Map` so prototype names (`%constructor%`, `%toString%`, `%__proto__%`)
 * and unknown placeholders (including `%title%`) remain literal. Never interpolates
 * raw PR title or comment body.
 */
export function renderPrActionTemplate(
  template: string,
  variables: PrTemplateVariables,
): RenderedPrActionPrompt {
  const vars = new Map<string, string>([
    ['repo', sanitizeTemplateVar(variables.repo)],
    ['pr', sanitizeTemplateVar(variables.pr)],
    ['url', sanitizeTemplateVar(variables.url)],
    ['event', sanitizeTemplateVar(variables.event)],
    ['sender', sanitizeTemplateVar(variables.sender, true)],
    ['role', sanitizeTemplateVar(variables.role)],
  ]);
  let prNumberOffset: number | undefined;
  let delta = 0;
  const prompt = template.replace(
    /%%|%(\w+)%/g,
    (match, name: string, offset: number) => {
      const value = match === '%%' ? '%' : (vars.get(name) ?? match);
      if (name === 'pr' && value) prNumberOffset ??= offset + delta;
      delta += value.length - match.length;
      return value;
    },
  );
  return { prompt, prNumberOffset };
}

interface SuggestionTemplateSpec {
  readonly eventClass?: PrTemplateEventKey;
  readonly role?: PrTemplateRole;
  readonly templateKey: string;
  readonly chain: readonly string[];
}

const SUGGESTION_TEMPLATE_SPECS: Partial<
  Record<PrSuggestionKind, SuggestionTemplateSpec>
> = {
  conflict: {
    eventClass: 'merge_conflict',
    role: 'fix',
    templateKey: 'fix:merge_conflict',
    chain: ['fix:merge_conflict', 'fix:default', 'merge_conflict', 'default'],
  },
  ci: {
    eventClass: 'ci_failure',
    role: 'fix',
    templateKey: 'fix:ci_failure',
    chain: ['fix:ci_failure', 'fix:default', 'ci_failure', 'default'],
  },
  changes: {
    eventClass: 'review_changes_requested',
    role: 'fix',
    templateKey: 'fix:review_changes_requested',
    chain: [
      'fix:review_changes_requested',
      'fix:default',
      'review_changes_requested',
      'default',
    ],
  },
  review: {
    eventClass: 'unresolved_review_threads',
    role: 'fix',
    templateKey: 'fix:unresolved_review_threads',
    chain: [
      'fix:unresolved_review_threads',
      'fix:default',
      'unresolved_review_threads',
      'default',
    ],
  },
  // `comment` is strictly read-only: only an explicit `new_comment` template
  // overrides it; it must never inherit `default` or `fix:default` (which may
  // carry commit/push instructions).
  comment: {
    eventClass: 'new_comment',
    templateKey: 'new_comment',
    chain: ['new_comment'],
  },
  all: {
    role: 'fix',
    templateKey: 'fix:default',
    chain: ['fix:default', 'default'],
  },
  // `verify`, `behind`, `analyze`, and `deep` intentionally have no spec:
  // `PR_TRANSITION_TYPES` defines no event key for `verify` or `behind`, and
  // `analyze` / `deep` are built-in presets. All four stay on built-in `prPrompt`.
};

export function resolvePrActionPrompt(args: {
  readonly kind: PrSuggestionKind;
  readonly prUrl: string;
  readonly attention?: Pick<
    PrAttentionState,
    'latestComment' | 'commentsStale'
  >;
  readonly templates: PrActionTemplateMap;
  readonly builtInPrompt: string;
}): ResolvedPrActionPrompt {
  const { kind, prUrl, attention, templates, builtInPrompt } = args;
  const spec = SUGGESTION_TEMPLATE_SPECS[kind];
  if (!spec) {
    return {
      prompt: builtInPrompt,
      source: 'builtin',
    };
  }

  for (const key of spec.chain) {
    const raw = templates.get(key);
    if (raw !== undefined) {
      const { repo, pr } = extractPrRepoAndNumber(prUrl);
      const rendered = renderPrActionTemplate(raw, {
        repo,
        pr,
        url: prUrl,
        event: spec.eventClass ?? '',
        sender: attention?.commentsStale
          ? ''
          : (attention?.latestComment?.author ?? ''),
        role: spec.role ?? '',
      });
      return {
        ...rendered,
        source: 'template',
        matchedKey: key,
        templateKey: spec.templateKey,
        rawTemplate: raw,
        eventClass: spec.eventClass,
        role: spec.role,
      };
    }
  }

  return {
    prompt: builtInPrompt,
    source: 'builtin',
    templateKey: spec.templateKey,
    eventClass: spec.eventClass,
    role: spec.role,
  };
}
