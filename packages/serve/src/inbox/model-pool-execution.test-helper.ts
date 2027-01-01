/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcpSessionBridge,
  TurnModelOverride,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type {
  InboxAgentModelPool,
  InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { vi } from 'vitest';
import type { ModelRouteHealthTracker } from '../model-route-health.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxModelRoute } from './conversation-model.js';
import { createInboxActionExecutor } from './executor.js';
import * as fx from './inbox-fixtures.test-helper.js';
import type { InboxKnowledgePreferenceList } from './model-pool-runtime.js';
import { createInboxRuntimeExecutorDeps } from './runtime-adapter.js';

type SendPromptContext = NonNullable<
  Parameters<AcpSessionBridge['sendPrompt']>[3]
>;

const { mkRt, mkSum } = fx;

export const tempDirs: string[] = [];
export function cleanupModelPoolTempDirs() {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
}

export function makeModelPoolTempDir(prefix = 'inbox-m9-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function mkRoute(
  id: string,
  model: string,
  registryRouteKey: string,
  endpoint = `https://${model}.example/v1/chat/completions`,
): InboxModelRoute {
  return {
    id,
    label: model,
    model,
    protocol: 'openai',
    registryRouteKey,
    endpoint,
    apiKey: 'secret-api-key-never-logged',
  };
}

export const flashARoute = mkRoute(
  'qwen-route:v1:flash-a',
  'flash-a',
  'openai|flash-a|https://flash-a.example/v1',
);
export const flashBRoute = mkRoute(
  'qwen-route:v1:flash-b',
  'flash-b',
  'openai|flash-b|https://flash-b.example/v1',
);
export const highRoute = mkRoute(
  'qwen-route:v1:high-a',
  'high-a',
  'openai|high-a|https://high-a.example/v1',
);
export const httpRoute = mkRoute(
  'inbox-http:local-1',
  'local-1',
  'openai|local-1|http://127.0.0.1:9999/v1',
);

export const flashMaintenancePool: InboxAgentModelPool = {
  id: 'pool-flash-maint',
  name: 'Flash Maintenance',
  purpose: 'maintenance',
  costTier: 'flash',
  members: [
    {
      modelServiceId: flashARoute.id,
      reasoningEffort: 'medium',
      enabled: true,
    },
    { modelServiceId: flashARoute.id, reasoningEffort: 'low', enabled: true },
    { modelServiceId: flashBRoute.id, reasoningEffort: 'low', enabled: true },
  ],
};

export const highMaintenancePool: InboxAgentModelPool = {
  id: 'pool-high-maint',
  name: 'High Maintenance',
  purpose: 'maintenance',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'high', enabled: true },
  ],
};

export const prCreationPool: InboxAgentModelPool = {
  id: 'pool-pr-create',
  name: 'PR Creation High',
  purpose: 'pr_creation',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'xhigh', enabled: true },
  ],
};

export const flashPoolB: InboxAgentModelPool = {
  id: 'pool-flash-maint-b',
  name: 'Flash Maintenance B',
  purpose: 'maintenance',
  costTier: 'flash',
  members: [
    { modelServiceId: flashBRoute.id, reasoningEffort: 'low', enabled: true },
  ],
};

export const highPoolB: InboxAgentModelPool = {
  id: 'pool-high-maint-b',
  name: 'High Maintenance B',
  purpose: 'maintenance',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'high', enabled: true },
  ],
};

export function setupRuntimeHarness(opts: {
  settings?: InboxAgentSettings;
  readInboxAgentSettings?: () => InboxAgentSettings | undefined;
  routes?: () => readonly InboxModelRoute[];
  healthTracker?: ModelRouteHealthTracker;
  preferences?: InboxKnowledgePreferenceList;
  readConfirmedPreferences?: () => InboxKnowledgePreferenceList;
  stopReason?: 'end_turn' | 'cancelled';
  eventStream?: boolean;
  onSendPrompt: (
    override: TurnModelOverride | undefined,
    emit: (event: BridgeEvent) => void,
  ) => Promise<void>;
}) {
  const dir = makeModelPoolTempDir('inbox-m9-exec-');
  const sessionId = randomUUID();
  const auditFilePath = join(dir, 'audit.json');
  const eventsBuffer: BridgeEvent[] = [];
  let nextId = 1;
  const waiters = new Set<() => void>();
  const emit = (event: Omit<BridgeEvent, 'id'> | BridgeEvent) => {
    const full: BridgeEvent = { ...event, id: nextId++ };
    eventsBuffer.push(full);
    for (const wake of waiters) wake();
  };

  const overrides: Array<TurnModelOverride | undefined> = [];
  const setSessionModelSpy = vi.fn();

  const sessionSummary = mkSum({ sessionId, workspaceCwd: dir });
  const sendPrompt = vi.fn(
    (
      _sessionId: string,
      _prompt: unknown,
      _signal: AbortSignal | undefined,
      context?: SendPromptContext,
    ) => {
      context?.onPromptAdmitted?.();
      overrides.push(context?.turnModelOverride);
      const promptId = context?.promptId ?? 'p1';
      return opts
        .onSendPrompt(context?.turnModelOverride, (event) => {
          if (event.type === 'turn_error') {
            sessionSummary.hasTurnError = true;
          }
          emit({
            ...event,
            data:
              event.type === 'turn_error' || event.type === 'turn_complete'
                ? { promptId, ...(event.data as object) }
                : event.data,
          });
        })
        .then(() => {
          sessionSummary.hasTurnError = false;
          return {
            stopReason: opts.stopReason ?? ('end_turn' as const),
          };
        });
    },
  );
  const rt = mkRt({
    workspaceId: 'ws-1',
    workspaceCwd: dir,
    primary: true,
    sessions: [sessionSummary],
    bridge: {
      setSessionModel: setSessionModelSpy,
      ...(opts.eventStream === false
        ? {}
        : {
            getSessionLastEventId: () => eventsBuffer.length,
            async *subscribeEvents(
              _sessionId: string,
              subOpts?: { lastEventId?: number; signal?: AbortSignal },
            ) {
              let cursor = subOpts?.lastEventId ?? 0;
              while (!subOpts?.signal?.aborted) {
                while (cursor < eventsBuffer.length) {
                  yield eventsBuffer[cursor++]!;
                }
                await new Promise<void>((resolve) => {
                  const onAbort = () => {
                    waiters.delete(wake);
                    resolve();
                  };
                  const wake = () => {
                    subOpts?.signal?.removeEventListener('abort', onAbort);
                    waiters.delete(wake);
                    resolve();
                  };
                  waiters.add(wake);
                  subOpts?.signal?.addEventListener('abort', onAbort, {
                    once: true,
                  });
                });
              }
            },
          }),
      sendPrompt,
    },
  });

  const registry = {
    primary: rt,
    getByWorkspaceId: (id: string) => (id === 'ws-1' ? rt : undefined),
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (sid: string) =>
      sid === sessionId
        ? { kind: 'found' as const, runtime: rt }
        : { kind: 'not_found' as const },
  } as unknown as WorkspaceRegistry;

  const deps = createInboxRuntimeExecutorDeps({
    workspaceRegistry: registry,
    archiveCoordinator: new SessionArchiveCoordinator(),
    events: () => [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-1',
        sessionId,
        summary: 'PR #10 CI failing',
        occurredAt: 1,
      },
    ],
    auditFilePath,
    collectPrWatches: async () => new Map(),
    modelRouteHealthTracker: opts.healthTracker,
    readInboxAgentSettings:
      opts.readInboxAgentSettings ?? (() => opts.settings),
    listModelRoutes:
      opts.routes ?? (() => [flashARoute, flashBRoute, highRoute]),
    readConfirmedPreferences:
      opts.readConfirmedPreferences ?? (() => opts.preferences ?? []),
  });

  const executor = createInboxActionExecutor(deps);
  const action = {
    actionId: 'act-1',
    kind: 'dispatch_playbook' as const,
    workspaceId: 'ws-1',
    sessionId,
    eventId: 'ev-1',
    eventVersion: 'v1',
    playbookId: 'investigate_pr_ci',
    title: 'Investigate CI failure',
    reason: 'CI failing',
    promptText: 'Check failing CI on PR #10',
    issuedAt: Date.now(),
  };
  executor.registerCandidates([action]);

  return {
    executor,
    action,
    overrides,
    setSessionModelSpy,
    auditFilePath,
    sessionSummary,
  };
}
