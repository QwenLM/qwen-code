/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import type { MutableOriginAllowlist, OriginMatcher } from './auth.js';

export const MAX_ALLOWED_ORIGINS = 32;
export const MAX_REJECTED_ORIGINS = 8;
export const REJECTED_ORIGIN_TTL_MS = 30 * 60_000;
export const MAX_REJECTED_ORIGIN_LENGTH = 512;
const PRIMARY_ORIGIN_ALLOWLIST_KEY = 'primary-origins';
const POLICY_ORIGIN_ALLOWLIST_KEY = 'policy-origins';

export class RemoteAccessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RejectedOrigin {
  origin: string;
  count: number;
  lastSeenAt: number;
}

export interface PrimaryOriginStatus {
  origins: string[];
  staticOrigins: string[];
  rejectedOrigins: RejectedOrigin[];
}

export function normalizeRejectedOrigin(origin: string): string | undefined {
  if (
    origin.length === 0 ||
    origin.length > MAX_REJECTED_ORIGIN_LENGTH ||
    origin === 'null'
  ) {
    return undefined;
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    return url.origin === origin ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function parseExactHttpOrigin(origin: string): string {
  const url = new URL(origin);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.hostname.includes('*')
  ) {
    throw new Error('Invalid origin');
  }
  return url.origin;
}

export function exactOrigins(origins: readonly string[]): string[] {
  if (origins.length > MAX_ALLOWED_ORIGINS) {
    throw new RemoteAccessError(
      'invalid_origins',
      `At most ${MAX_ALLOWED_ORIGINS} page origins are supported.`,
    );
  }
  return [
    ...new Set(
      origins.map((origin) => {
        try {
          return parseExactHttpOrigin(origin);
        } catch {
          throw new RemoteAccessError(
            'invalid_origins',
            'Enter exact HTTP or HTTPS page origins, without paths or wildcards.',
          );
        }
      }),
    ),
  ];
}

export function parsePersistedAllowedOrigins(
  value: unknown,
  onWarning?: (message: string) => void,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    onWarning?.(
      `qwen serve: ignoring invalid serve.allowedOrigins (expected an array of exact HTTP/HTTPS origins).`,
    );
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      onWarning?.(
        `qwen serve: ignoring non-string serve.allowedOrigins entry (${typeof entry}).`,
      );
      continue;
    }
    let normalized: string;
    try {
      normalized = parseExactHttpOrigin(entry);
    } catch {
      onWarning?.(
        `qwen serve: ignoring invalid serve.allowedOrigins entry ${JSON.stringify(entry)} (expected an exact HTTP/HTTPS origin).`,
      );
      continue;
    }
    if (seen.has(normalized)) continue;
    if (out.length >= MAX_ALLOWED_ORIGINS) {
      onWarning?.(
        `qwen serve: ignoring extra serve.allowedOrigins entries beyond ${MAX_ALLOWED_ORIGINS}.`,
      );
      break;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export interface ResolvedBootAllowedOrigins {
  userOrigins: string[];
  policyOrigins: string[];
}

export function resolvePersistedAllowedOriginsForBoot(input: {
  rawValue?: unknown;
  scopes?: {
    systemDefaults?: unknown;
    user?: unknown;
    system?: unknown;
  };
  externallyConfigured: boolean;
  authConfigured: boolean;
  onMessage?: (message: string) => void;
}): ResolvedBootAllowedOrigins {
  const userOrigins =
    input.scopes !== undefined
      ? parsePersistedAllowedOrigins(input.scopes.user, input.onMessage)
      : parsePersistedAllowedOrigins(input.rawValue, input.onMessage);
  const policyOrigins =
    input.scopes !== undefined
      ? [
          ...new Set([
            ...parsePersistedAllowedOrigins(
              input.scopes.systemDefaults,
              input.onMessage,
            ),
            ...parsePersistedAllowedOrigins(
              input.scopes.system,
              input.onMessage,
            ),
          ]),
        ]
      : [];
  const total = new Set([...userOrigins, ...policyOrigins]).size;
  if (total === 0 || !input.externallyConfigured) {
    return { userOrigins: [], policyOrigins: [] };
  }
  if (!input.authConfigured) {
    input.onMessage?.(
      'qwen serve: ignoring persisted serve.allowedOrigins because no bearer token or remote OAuth is configured.',
    );
    return { userOrigins: [], policyOrigins: [] };
  }
  input.onMessage?.(
    `qwen serve: loaded ${total} persisted serve.allowedOrigins`,
  );
  return { userOrigins, policyOrigins };
}

export interface PrimaryOriginBootState {
  readonly bootstrapOrigins: readonly string[];
  readonly onBootstrapRejected?: (origin: string) => void;
  serveAppDeps(): {
    persistedAllowedOrigins: readonly string[];
    policyAllowedOrigins: readonly string[];
    rejectedTracker: RejectedOriginTracker;
    persistAllowedOrigins: (origins: readonly string[]) => Promise<void>;
  };
}

export function createPrimaryOriginBootState(input: {
  rawValue?: unknown;
  scopes?: {
    systemDefaults?: unknown;
    user?: unknown;
    system?: unknown;
  };
  externallyConfigured: boolean;
  authConfigured: boolean;
  environment: Readonly<NodeJS.ProcessEnv>;
  onMessage?: (message: string) => void;
}): PrimaryOriginBootState | undefined {
  let resolved = resolvePersistedAllowedOriginsForBoot(input);
  if (!input.externallyConfigured || !input.authConfigured) return undefined;
  const rejectedTracker = new RejectedOriginTracker();
  return {
    bootstrapOrigins: [...resolved.userOrigins, ...resolved.policyOrigins],
    onBootstrapRejected: (origin: string) => {
      rejectedTracker.record(origin);
    },
    serveAppDeps: () => ({
      persistedAllowedOrigins: resolved.userOrigins,
      policyAllowedOrigins: resolved.policyOrigins,
      rejectedTracker,
      persistAllowedOrigins: async (next: readonly string[]) => {
        await persistUserAllowedOrigins(next, input.environment);
        resolved = { ...resolved, userOrigins: [...next] };
      },
    }),
  };
}

export class RejectedOriginTracker {
  readonly #entries = new Map<string, RejectedOrigin>();

  record(origin: string): void {
    const normalized = normalizeRejectedOrigin(origin);
    if (!normalized) return;
    const now = Date.now();
    this.#pruneExpired(now);
    const existing = this.#entries.get(normalized);
    if (existing) {
      existing.count += 1;
      existing.lastSeenAt = now;
      this.#entries.delete(normalized);
      this.#entries.set(normalized, existing);
      return;
    }
    this.#entries.set(normalized, {
      origin: normalized,
      count: 1,
      lastSeenAt: now,
    });
    while (this.#entries.size > MAX_REJECTED_ORIGINS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  dismiss(origin: string): boolean {
    if (this.#entries.delete(origin)) return true;
    const normalized = normalizeRejectedOrigin(origin.trim());
    return normalized ? this.#entries.delete(normalized) : false;
  }

  pruneAllowed(matcher: OriginMatcher): void {
    for (const origin of [...this.#entries.keys()]) {
      if (matcher.allows(origin)) this.#entries.delete(origin);
    }
  }

  snapshot(): RejectedOrigin[] {
    this.#pruneExpired(Date.now());
    return [...this.#entries.values()]
      .reverse()
      .map((entry) => ({ ...entry }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  clear(): void {
    this.#entries.clear();
  }

  #pruneExpired(now: number): void {
    for (const [origin, entry] of this.#entries) {
      if (now - entry.lastSeenAt >= REJECTED_ORIGIN_TTL_MS) {
        this.#entries.delete(origin);
      }
    }
  }
}

export async function persistUserAllowedOrigins(
  origins: readonly string[],
  environment?: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const { loadSettings, readSettingsSnapshot, SettingScope } = await import(
    '@qwen-code/settings/config/settings.js'
  );
  const loaded =
    environment !== undefined
      ? readSettingsSnapshot(os.homedir(), {
          environment,
          workspaceTrusted: false,
          tolerateUnsupportedVersion: true,
        })
      : loadSettings(os.homedir(), {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: true,
        });
  loaded.setValue(
    SettingScope.User,
    'serve.allowedOrigins',
    origins.length > 0 ? [...origins] : undefined,
    undefined,
    { throwOnWriteFailure: true },
  );
}

export class PrimaryOriginApprovalManager {
  readonly #originAllowlist: MutableOriginAllowlist;
  readonly #staticOrigins: readonly string[];
  readonly #persist: (origins: readonly string[]) => Promise<void>;
  readonly #rejected: RejectedOriginTracker;
  #origins: string[];
  #transition: Promise<unknown> = Promise.resolve();

  constructor(deps: {
    originAllowlist: MutableOriginAllowlist;
    staticOrigins?: readonly string[];
    policyOrigins?: readonly string[];
    initialOrigins?: readonly string[];
    rejectedTracker?: RejectedOriginTracker;
    environment?: Readonly<NodeJS.ProcessEnv>;
    persist?: (origins: readonly string[]) => Promise<void>;
  }) {
    this.#originAllowlist = deps.originAllowlist;
    this.#rejected = deps.rejectedTracker ?? new RejectedOriginTracker();
    const policyOrigins = parsePersistedAllowedOrigins(
      deps.policyOrigins ?? [],
    );
    if (policyOrigins.length > 0) {
      this.#originAllowlist.set(POLICY_ORIGIN_ALLOWLIST_KEY, policyOrigins, {
        webSocket: true,
      });
    }
    this.#staticOrigins = [
      ...new Set([
        ...(deps.staticOrigins ?? []).filter(Boolean),
        ...policyOrigins,
      ]),
    ];
    this.#persist =
      deps.persist ??
      ((origins) => persistUserAllowedOrigins(origins, deps.environment));
    this.#origins = parsePersistedAllowedOrigins(deps.initialOrigins ?? []);
    if (this.#origins.length > 0) {
      this.#originAllowlist.set(PRIMARY_ORIGIN_ALLOWLIST_KEY, this.#origins, {
        webSocket: true,
      });
    }
    this.#rejected.pruneAllowed(this.#originAllowlist);
  }

  recordRejectedOrigin(origin: string): void {
    this.#rejected.record(origin);
  }

  status(): PrimaryOriginStatus {
    return {
      origins: [...this.#origins],
      staticOrigins: [...this.#staticOrigins],
      rejectedOrigins: this.#rejected.snapshot(),
    };
  }

  updateOrigins(origins: readonly string[]): Promise<PrimaryOriginStatus> {
    return this.#serialize(async () => {
      const exact = exactOrigins(origins);
      await this.#persist(exact);
      this.#origins = exact;
      this.#originAllowlist.set(PRIMARY_ORIGIN_ALLOWLIST_KEY, exact, {
        webSocket: true,
      });
      this.#rejected.pruneAllowed(this.#originAllowlist);
      return this.status();
    });
  }

  dismissRejectedOrigin(origin: string): Promise<PrimaryOriginStatus> {
    return this.#serialize(async () => {
      this.#rejected.dismiss(origin);
      return this.status();
    });
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#transition.then(operation);
    this.#transition = next.catch(() => {});
    return next;
  }
}
