/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @internal
 *
 * Shared test helpers extracted from `bridge.test.ts` so split bridge suites
 * reuse the exact same fakes, event recorders, and active-work fixtures.
 */

import { expect, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import type { BridgeTelemetry } from '../bridgeOptions.js';
import type { ChannelFactory } from '../channel/channel.js';
import type { JournalGrowthSessionLimit } from '../replay/replayWindowLimits.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';
import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  gradeActiveWorkCoverage,
  type AcpSessionBridge,
} from '../bridgeTypes.js';
import { makeChannel, type ChannelHandle } from './testUtils.js';

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function seedRewindTarget(
  bridge: AcpSessionBridge,
  handle: ChannelHandle,
  sessionId: string,
  promptId = 'prompt-1',
  daemonPromptId = 'daemon-target',
  supplyDirectory = true,
): Promise<void> {
  if (supplyDirectory) {
    const original = handle.agent.extMethod.bind(handle.agent);
    vi.spyOn(handle.agent, 'extMethod').mockImplementation((method, params) => {
      if (method === SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots) {
        handle.agent.extMethodCalls.push({ method, params });
        return Promise.resolve({
          snapshots: [{ promptId, daemonPromptId, turnIndex: 0 }],
        });
      }
      return original(method, params);
    });
  }
  await handle.agentConnection.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'rewind target' },
      _meta: { promptId: daemonPromptId },
    },
  });
  await vi.waitFor(() => {
    expect(
      JSON.stringify(bridge.getSessionReplaySnapshot(sessionId)),
    ).toContain(daemonPromptId);
  });
}

/**
 * Test-local fake of the daemon-wide growth aggregator `runQwenServe` wires
 * every bridge to: one shared provider set plus the register/read pair.
 * Both multi-bridge growth tests share it so they cannot drift into
 * modeling different daemon contracts.
 */
export function makeGrowthAggregator(): {
  providers: Set<() => readonly JournalGrowthSessionLimit[]>;
  journalGrowthSessionLimits: () => readonly JournalGrowthSessionLimit[];
  registerJournalGrowthSessionLimits: (
    provider: () => readonly JournalGrowthSessionLimit[],
  ) => () => void;
} {
  const providers = new Set<() => readonly JournalGrowthSessionLimit[]>();
  const journalGrowthSessionLimits =
    (): readonly JournalGrowthSessionLimit[] => {
      const limits: JournalGrowthSessionLimit[] = [];
      for (const provider of providers) limits.push(...provider());
      return limits;
    };
  const registerJournalGrowthSessionLimits = (
    provider: () => readonly JournalGrowthSessionLimit[],
  ): (() => void) => {
    providers.add(provider);
    return () => {
      providers.delete(provider);
    };
  };
  return {
    providers,
    journalGrowthSessionLimits,
    registerJournalGrowthSessionLimits,
  };
}

/**
 * Captures `session.restore.*` events so the timeout path's observability
 * contract is asserted rather than assumed. These events are the operator's
 * only view of a kill_empty-vs-fence_shared decision and of how a late,
 * non-cancellable restore was cleaned up, so renaming an attribute or dropping
 * an emission has to fail a test.
 */
export function recordRestoreEvents(): {
  telemetry: BridgeTelemetry;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
  named: (suffix: string) => Array<Record<string, unknown>>;
} {
  const events: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  return {
    events,
    named: (suffix) =>
      events
        .filter((event) => event.name === `session.restore.${suffix}`)
        .map((event) => event.attributes),
    telemetry: {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (_operation, _attributes, fn) => await fn(),
      event: (name, attributes) => {
        if (name.startsWith('session.restore.')) {
          events.push({ name, attributes: { ...attributes } });
        }
      },
      injectPromptContext: (request) => request,
    },
  };
}

export function recordNewSessionEvents(): {
  telemetry: BridgeTelemetry;
  named: (suffix: string) => Array<Record<string, unknown>>;
} {
  const events: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  return {
    named: (suffix) =>
      events
        .filter((event) => event.name === `session.new.${suffix}`)
        .map((event) => event.attributes),
    telemetry: {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (_operation, _attributes, fn) => await fn(),
      event: (name, attributes) => {
        if (name.startsWith('session.new.')) {
          events.push({ name, attributes: { ...attributes } });
        }
      },
      injectPromptContext: (request) => request,
    },
  };
}

export async function advanceRestoreDeadline(timeoutMs: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(timeoutMs);
}

export async function sendActiveWorkSnapshot(
  handle: { agentConnection: { extNotification: ExtNotificationFn } },
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ category: string; id: string }>;
    hasRunningBackgroundTasks?: boolean;
    finishedBackgroundTurnId?: string;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq,
      sessions,
    },
  );
}

export type ExtNotificationFn = (
  method: string,
  params: Record<string, unknown>,
) => Promise<void>;

/** A cooperative child: conditional closes succeed, everything else no-ops. */
export const activeWorkCloseImpl = async (method: string) =>
  method === SERVE_CONTROL_EXT_METHODS.sessionClose
    ? { closed: true, holds: [] }
    : {};

export function activeWorkInitializeResponse(
  overrides: Record<string, unknown> = {},
): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        ...overrides,
      },
    },
  };
}

export function channelLivenessInitializeResponse(): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'channel-liveness-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [CHANNEL_LIVENESS_META_KEY]: { v: CHANNEL_LIVENESS_VERSION },
    },
  };
}

export function agentHold(id: string) {
  return { category: 'agent' as const, id };
}

export function shellHold() {
  return { category: 'shell' as const, id: 'background-shells' };
}

/**
 * The grade `/health?deep=1` would report for a single-runtime daemon. The
 * bridge exposes counts rather than a grade (an empty runtime must not vouch
 * for another one's unreported sessions), so tests grade through the same
 * function the route uses instead of reimplementing the collapse.
 */
export function reportingGrade(bridge: {
  activeWorkCoverage: {
    total: number;
    covered: number;
    onNegotiatedChannel: number;
  };
}): 'full' | 'partial' | 'none' {
  return gradeActiveWorkCoverage(bridge.activeWorkCoverage);
}

export function hangingPromptFactory(): {
  factory: ChannelFactory;
  release: () => void;
} {
  let release: (() => void) | undefined;
  const factory: ChannelFactory = async () =>
    makeChannel({
      promptImpl: async () => {
        await new Promise<void>((res) => {
          release = res;
        });
        return { stopReason: 'end_turn' };
      },
    }).channel;
  return { factory, release: () => release?.() };
}
