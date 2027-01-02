/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendPromptLedgerAutoContinueAttempt,
  appendPromptLedgerAwaitingUserInput,
  appendPromptLedgerRecord,
  appendPromptLedgerRecoveryDismissed,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { HostMemorySnapshot } from '../host-memory-monitor.js';
import type { LoadAdmissionSnapshot } from '../load-admission.js';
import { RestartRecoveryCache } from '../restart-recovery-cache.js';
import {
  MAX_UNPLANNED_AUTO_CONTINUATIONS,
  readRestartRecoveryDetails,
} from '../restart-recovery-scan.js';
import { RecoveryContinuePermanentFailureCache } from '../routes/session-restart-recovery-continue.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createRestartRecoveryAutoContinueController,
  type RestartRecoveryAutoContinueDeps,
} from './auto-continue.js';
import type { RestartRecoveryAutoContinueConfig } from './settings.js';

const NOW = 1_760_000_000_000;
const SESSION_1 = '11111111-1111-4111-8111-111111111111';
const SESSION_2 = '22222222-2222-4222-8222-222222222222';
const SESSION_3 = '33333333-3333-4333-8333-333333333333';
const SESSION_4 = '44444444-4444-4444-8444-444444444444';
const SESSION_5 = '55555555-5555-4555-8555-555555555555';
const SESSION_6 = '66666666-6666-4666-8666-666666666666';

const tempDirs: string[] = [];
const cachesToClose: RestartRecoveryCache[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (cachesToClose.length) {
    cachesToClose.pop()!.close();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeUserRecord(
  promptId: string | undefined,
  atMs: number,
  text = 'continue the task',
): ChatRecord {
  return {
    uuid: `u-${promptId ?? 'cli'}-${atMs}`,
    parentUuid: null,
    sessionId: SESSION_1,
    timestamp: new Date(atMs).toISOString(),
    type: 'user',
    cwd: '/ws',
    version: '0.30.9',
    ...(promptId !== undefined ? { daemonPromptId: promptId } : {}),
    message: { role: 'user', parts: [{ text }] },
  };
}

function makeAssistantRecord(
  atMs: number,
  parts: Array<Record<string, unknown>>,
  daemonPromptId?: string,
): ChatRecord {
  return {
    uuid: `a-${atMs}`,
    parentUuid: null,
    sessionId: SESSION_1,
    timestamp: new Date(atMs).toISOString(),
    type: 'assistant',
    cwd: '/ws',
    version: '0.30.9',
    ...(daemonPromptId !== undefined ? { daemonPromptId } : {}),
    message: { role: 'model', parts: parts as never },
  };
}

function makeTurnResultCancelledRecord(
  promptId: string,
  atMs: number,
): ChatRecord {
  return {
    uuid: `sys-cancel-${atMs}`,
    parentUuid: null,
    sessionId: SESSION_1,
    timestamp: new Date(atMs).toISOString(),
    type: 'system',
    subtype: 'turn_result',
    cwd: '/ws',
    version: '0.30.9',
    systemPayload: {
      promptId,
      state: 'cancelled',
      cancelReason: 'user',
      cancelledAt: atMs,
      endedAt: atMs,
    },
  };
}

interface HarnessSessionSpec {
  records?: ChatRecord[];
  loadError?: unknown;
  archived?: boolean;
  missingActive?: boolean;
  loaded?: boolean;
  sourceTypes?: string[];
  sourceUnknown?: boolean;
  liveRecovery?: {
    kind:
      | 'clean'
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history';
    canContinue: boolean;
    requiresUserConfirmation?: boolean;
    cancellationConfirmationId?: string;
  };
}

function createHarness(options?: {
  config?: Partial<RestartRecoveryAutoContinueConfig>;
  trusted?: boolean;
  loadAdmission?: () => LoadAdmissionSnapshot | undefined;
  hostMemory?: () => HostMemorySnapshot | undefined;
  continueImpl?: (
    sessionId: string,
    opts: {
      promptId?: string;
      assertCanContinue?: () => void;
      assertCanDispatch?: () => void;
    },
  ) => Promise<{ accepted: boolean; reason?: string; promptId?: string }>;
  restoreImpl?: (params: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    historyPageSize: number | undefined;
    isCancelled: () => boolean;
  }) => Promise<{ sessionId: string; clientId?: string; sourceType?: string }>;
}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'rr-auto-continue-'));
  tempDirs.push(root);
  const workspaceCwd = path.join(root, 'workspace');
  const activeDir = path.join(root, 'chats');
  const archivedDir = path.join(activeDir, 'archive');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });

  const sessions = new Map<string, HarnessSessionSpec>();
  const logs: Array<{
    level: 'info' | 'warn' | 'error';
    msg: string;
    meta?: unknown;
  }> = [];
  const daemonLog = {
    info: (msg: string, meta?: unknown) =>
      logs.push({ level: 'info', msg, meta }),
    warn: (msg: string, meta?: unknown) =>
      logs.push({ level: 'warn', msg, meta }),
    error: (msg: string, _err?: unknown, meta?: unknown) =>
      logs.push({ level: 'error', msg, meta }),
  } as unknown as DaemonLogger;

  const continuedCalls: Array<{ sessionId: string; promptId?: string }> = [];
  const closedCalls: string[] = [];
  const restoredCalls: string[] = [];

  const getLedgerPath = (sessionId: string) =>
    path.join(activeDir, `${sessionId}.ledger.jsonl`);

  const writeTranscriptFile = (sessionId: string) => {
    const filePath = path.join(activeDir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, '{"v":1}\n');
    }
    return filePath;
  };

  const seedSession = (
    sessionId: string,
    ledgerRecords: PromptLedgerRecord[],
    spec: HarnessSessionSpec = {},
  ) => {
    writeTranscriptFile(sessionId);
    const ledgerPath = getLedgerPath(sessionId);
    for (const record of ledgerRecords) {
      appendPromptLedgerRecord(ledgerPath, record);
    }
    sessions.set(sessionId, {
      records: [
        makeUserRecord(ledgerRecords[0]?.promptId ?? 'p1', NOW - 5_000),
      ],
      liveRecovery: {
        kind: 'interrupted_prompt',
        canContinue: true,
        requiresUserConfirmation: false,
      },
      ...spec,
    });
    return ledgerPath;
  };

  const sessionService = {
    getChatsDirForArchiveState: (state: 'active' | 'archived') =>
      state === 'archived' ? archivedDir : activeDir,
    getPromptLedgerPath: getLedgerPath,
    listPromptLedgerSessionIds: async () =>
      fs
        .readdirSync(activeDir)
        .filter((name) => name.endsWith('.ledger.jsonl'))
        .map((name) => name.slice(0, -'.ledger.jsonl'.length)),
    getSessionListItem: async (
      sessionId: string,
      state: 'active' | 'archived',
    ) => {
      const spec = sessions.get(sessionId);
      if (!spec) return undefined;
      if (state === 'archived') {
        return spec.archived ? { sessionId } : undefined;
      }
      return spec.missingActive ? undefined : { sessionId };
    },
    loadSession: async (sessionId: string) => {
      const spec = sessions.get(sessionId);
      if (!spec) return undefined;
      if (spec.loadError !== undefined) throw spec.loadError;
      return {
        conversation: {
          sessionId,
          projectHash: 'hash',
          startTime: new Date(NOW - 10_000).toISOString(),
          lastUpdated: new Date(NOW).toISOString(),
          messages: spec.records ?? [],
        },
        filePath: path.join(activeDir, `${sessionId}.jsonl`),
      };
    },
  } as unknown as SessionService;

  const makeRuntime = (trusted: boolean): WorkspaceRuntime => {
    const bridge = {
      getSessionContextStatus: vi.fn(async (sessionId: string) => ({
        recovery: sessions.get(sessionId)?.liveRecovery ?? {
          kind: 'interrupted_prompt',
          canContinue: true,
          requiresUserConfirmation: false,
        },
      })),
      getSessionSummary: vi.fn((sessionId: string) => ({
        sessionId,
        workspaceCwd,
        createdAt: new Date(NOW).toISOString(),
        clientCount: 0,
        hasActivePrompt: false,
        pendingPromptCount: 0,
      })),
      continueSession: vi.fn(
        async (
          sessionId: string,
          opts: {
            promptId?: string;
            assertCanContinue?: () => void;
            assertCanDispatch?: () => void;
          },
        ) => {
          opts.assertCanContinue?.();
          continuedCalls.push({ sessionId, promptId: opts.promptId });
          if (options?.continueImpl) {
            return options.continueImpl(sessionId, opts);
          }
          // Default simulates bridge persisting the new in_flight prompt record.
          const newPromptId = opts.promptId ?? `cont-${continuedCalls.length}`;
          appendPromptLedgerRecord(getLedgerPath(sessionId), {
            v: 1,
            promptId: newPromptId,
            state: 'in_flight',
            at: NOW + continuedCalls.length * 100,
          });
          return {
            accepted: true,
            promptId: newPromptId,
            interruption: 'interrupted_prompt',
          };
        },
      ),
      detachClient: vi.fn(async () => {}),
      closeSession: vi.fn(async (sessionId: string) => {
        closedCalls.push(sessionId);
      }),
    };
    return {
      workspaceId: 'ws-1',
      workspaceCwd,
      primary: true,
      trusted,
      bridge,
      routeFileSystemFactory: { sshWorkspace: false },
    } as unknown as WorkspaceRuntime;
  };

  const runtime = makeRuntime(options?.trusted ?? true);
  const workspaceRegistry = createWorkspaceRegistry([runtime]);
  const restartRecoveryCache = new RestartRecoveryCache({
    watchDirectory: null,
    now: () => NOW,
  });
  cachesToClose.push(restartRecoveryCache);
  const failureCache = new RecoveryContinuePermanentFailureCache();

  const resolvedConfig: RestartRecoveryAutoContinueConfig = {
    autoContinue: true,
    maxConcurrency: 3,
    cooldownMs: 0,
    ...options?.config,
  };

  const deps: RestartRecoveryAutoContinueDeps = {
    workspaceRegistry,
    restartRecoveryCache,
    archiveCoordinator: {
      runSharedMany: async (_ids, fn) => fn(),
    },
    failureCache,
    createSessionService: () => sessionService,
    inspectSession: async (_rt, _svc, sessionId) => {
      const spec = sessions.get(sessionId);
      return {
        sourceTypes: spec?.sourceTypes ?? [],
        loaded: spec?.loaded ?? false,
        sourceUnknown: spec?.sourceUnknown ?? false,
      };
    },
    restoreSession: async (params) => {
      if (options?.restoreImpl) {
        return { kind: 'restored', session: await options.restoreImpl(params) };
      }
      restoredCalls.push(params.sessionId);
      return {
        kind: 'restored',
        session: {
          sessionId: params.sessionId,
          clientId: `restore-${params.sessionId}`,
        },
      };
    },
    getLoadAdmissionSnapshot: options?.loadAdmission,
    getHostMemorySnapshot: options?.hostMemory,
    daemonLog,
    resolveConfig: () => resolvedConfig,
    now: () => NOW,
    minLoadRetryMs: 25,
    maxLoadDeferRetries: 2,
  };

  const controller = createRestartRecoveryAutoContinueController(deps);

  return {
    workspaceCwd,
    runtime,
    makeRuntime,
    workspaceRegistry,
    restartRecoveryCache,
    failureCache,
    sessionService,
    controller,
    seedSession,
    getLedgerPath,
    sessions,
    logs,
    continuedCalls,
    closedCalls,
    restoredCalls,
    resolvedConfig,
  };
}

describe('RestartRecoveryAutoContinueController', () => {
  it('stays disabled by default when autoContinue is false', async () => {
    const h = createHarness({ config: { autoContinue: false } });
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 1_000 },
    ]);

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.skippedWorkspaceReason).toBe('disabled');
    expect(h.continuedCalls).toHaveLength(0);
    expect(h.restoredCalls).toHaveLength(0);
  });

  it('fails closed and logs a warning when settings fail to decode', async () => {
    const h = createHarness({
      config: {
        autoContinue: false,
        failClosedReason: 'settings_decode_error',
        errorMessages: ['settings.json: Unexpected token'],
      },
    });
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 1_000 },
    ]);

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.skippedWorkspaceReason).toBe('settings_decode_error');
    expect(h.continuedCalls).toHaveLength(0);
    expect(
      h.logs.some((l) => l.level === 'warn' && l.msg.includes('fail-closed')),
    ).toBe(true);
  });

  it('auto-continues up to 3 unplanned crashes and trips the circuit breaker on the 4th', async () => {
    const h = createHarness();
    const ledgerPath = h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 4_000 },
    ]);

    for (
      let attempt = 1;
      attempt <= MAX_UNPLANNED_AUTO_CONTINUATIONS;
      attempt += 1
    ) {
      const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
      expect(summary.outcomes).toHaveLength(1);
      expect(summary.outcomes[0]).toMatchObject({
        sessionId: SESSION_1,
        action: 'continued',
        reason: 'unplanned_crash',
        attempt,
      });
    }
    expect(h.continuedCalls).toHaveLength(3);

    // 4th unplanned crash (the 3rd auto-continued prompt is still in_flight): trips circuit breaker.
    const fourth = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(fourth.outcomes).toHaveLength(1);
    expect(fourth.outcomes[0]).toMatchObject({
      sessionId: SESSION_1,
      action: 'circuit_broken',
      reason: 'crash_loop_limit_reached',
      unplannedRecoveryCount: 3,
    });
    expect(h.continuedCalls).toHaveLength(3);

    // RestartRecoveryCache surfaces the circuit-broken item for RestartRecoveryPanel.
    const items = await h.restartRecoveryCache.scan({
      sessionService: h.sessionService,
      sinceMs: NOW - 60_000,
    });
    expect(items).toEqual([
      expect.objectContaining({
        sessionId: SESSION_1,
        interruption: 'in_flight',
        autoContinueCircuitBroken: true,
        unplannedRecoveryCount: 3,
      }),
    ]);

    const details = await readRestartRecoveryDetails(ledgerPath);
    expect(details.autoContinueCircuitBroken).toBe(true);
    expect(details.unplannedRecoveryCount).toBe(3);
  });

  it('counts a flushed channel_closed queued-prompt batch as one crash at attempt 1', async () => {
    const h = createHarness();
    const records: PromptLedgerRecord[] = [];
    for (let i = 1; i <= 4; i += 1) {
      records.push({
        v: 1,
        promptId: `q${i}`,
        state: 'in_flight',
        at: NOW - 9_000 + i * 100,
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      records.push({
        v: 1,
        promptId: `q${i}`,
        terminal: 'error',
        code: 'channel_closed',
        at: NOW - 5_000 + i * 100,
      });
    }
    const ledgerPath = h.seedSession(SESSION_1, records, {
      records: [makeUserRecord('q4', NOW - 4_500)],
    });

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.outcomes).toHaveLength(1);
    expect(summary.outcomes[0]).toMatchObject({
      action: 'continued',
      reason: 'unplanned_crash',
      attempt: 1,
    });
    expect(h.continuedCalls).toHaveLength(1);
    const details = await readRestartRecoveryDetails(ledgerPath);
    expect(details.unplannedRecoveryCount).toBe(1);
    expect(details.autoContinueCircuitBroken).toBe(false);
  });

  it('skips when awaiting user input appears between restore and write-ahead', async () => {
    const h = createHarness();
    const ledgerPath = h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 4_000 },
    ]);
    vi.mocked(h.runtime.bridge.getSessionContextStatus).mockImplementation(
      async () => {
        appendPromptLedgerAwaitingUserInput(ledgerPath, {
          promptId: 'p1',
          pending: true,
          at: NOW - 500,
        });
        return {
          recovery: {
            kind: 'interrupted_prompt',
            canContinue: true,
            requiresUserConfirmation: false,
          },
        } as never;
      },
    );

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.outcomes[0]).toMatchObject({
      action: 'skipped',
      reason: 'awaiting_user_input',
    });
    expect(h.continuedCalls).toHaveLength(0);
    const details = await readRestartRecoveryDetails(ledgerPath);
    expect(details.awaitingUserInput).toBe(true);
    expect(details.autoContinueAlreadyAttempted).toBe(false);
  });

  it('resets crash-loop counter on planned daemon_shutdown and dismissal', async () => {
    const h = createHarness();
    const ledgerPath = h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 10_000 },
    ]);
    for (let i = 1; i <= 3; i += 1) {
      appendPromptLedgerAutoContinueAttempt(ledgerPath, {
        promptId: `p${i}`,
        cause: 'in_flight',
        attempt: i,
        at: NOW - 10_000 + i * 1_000 - 500,
      });
      appendPromptLedgerRecord(ledgerPath, {
        v: 1,
        promptId: `p${i + 1}`,
        state: 'in_flight',
        at: NOW - 10_000 + i * 1_000,
      });
    }
    appendPromptLedgerRecord(ledgerPath, {
      v: 1,
      promptId: 'p4',
      terminal: 'error',
      code: 'daemon_shutdown',
      at: NOW - 6_000,
    });

    const plannedRun = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(plannedRun.outcomes[0]).toMatchObject({
      action: 'continued',
      reason: 'planned_restart',
      attempt: 0,
      unplannedRecoveryCount: 0,
    });

    const dismissedLedger = h.seedSession(SESSION_2, [
      { v: 1, promptId: 'd1', state: 'in_flight', at: NOW - 9_000 },
    ]);
    appendPromptLedgerAutoContinueAttempt(dismissedLedger, {
      promptId: 'd1',
      cause: 'in_flight',
      attempt: 1,
      at: NOW - 8_500,
    });
    appendPromptLedgerRecoveryDismissed(dismissedLedger, NOW - 8_000);
    appendPromptLedgerRecord(dismissedLedger, {
      v: 1,
      promptId: 'd2',
      state: 'in_flight',
      at: NOW - 7_000,
    });
    const afterDismiss = await readRestartRecoveryDetails(dismissedLedger);
    expect(afterDismiss.unplannedRecoveryCount).toBe(0);
    expect(afterDismiss.autoContinueCircuitBroken).toBe(false);
  });

  it('skips archived, already-live, hidden-source, and non-restart-interrupted sessions without cold restore', async () => {
    const h = createHarness();
    h.seedSession(
      SESSION_1,
      [{ v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 1_000 }],
      { archived: true },
    );
    h.seedSession(
      SESSION_2,
      [{ v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 1_000 }],
      { loaded: true },
    );
    h.seedSession(
      SESSION_3,
      [{ v: 1, promptId: 'p3', state: 'in_flight', at: NOW - 1_000 }],
      { sourceTypes: ['agent'] },
    );
    h.seedSession(SESSION_4, [
      { v: 1, promptId: 'p4', state: 'in_flight', at: NOW - 2_000 },
      {
        v: 1,
        promptId: 'p4',
        terminal: 'error',
        code: 'trust_reconfigured',
        at: NOW - 1_000,
      },
    ]);

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    const byId = new Map(summary.outcomes.map((o) => [o.sessionId, o]));
    expect(byId.get(SESSION_1)).toMatchObject({
      action: 'skipped',
      reason: 'session_archived',
    });
    expect(byId.get(SESSION_2)).toMatchObject({
      action: 'skipped',
      reason: 'session_already_active',
    });
    expect(byId.get(SESSION_3)).toMatchObject({
      action: 'skipped',
      reason: 'ineligible_source',
    });
    expect(byId.get(SESSION_4)).toMatchObject({
      action: 'skipped',
      reason: 'ineligible_interruption',
    });
    expect(h.restoredCalls).toHaveLength(0);
    expect(h.continuedCalls).toHaveLength(0);
  });

  it('skips sessions with newer user messages, user Stop/Cancel, pending permission/elicitation, permanent transcript failures, or tool-turn confirmation', async () => {
    const h = createHarness();

    // 1) Newer user message appended after interrupted prompt.
    h.seedSession(
      SESSION_1,
      [{ v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 5_000 }],
      {
        records: [
          makeUserRecord('p1', NOW - 5_000, 'old task'),
          makeUserRecord('p-newer', NOW - 2_000, 'actually do something else'),
        ],
      },
    );

    // 2) User Stop/Cancel in transcript.
    h.seedSession(
      SESSION_2,
      [{ v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 5_000 }],
      {
        records: [
          makeUserRecord('p2', NOW - 5_000, 'stopped task'),
          makeTurnResultCancelledRecord('p2', NOW - 4_000),
        ],
      },
    );

    // 3) Pending permission in ledger (SIGKILL while awaiting approval).
    const permLedger = h.seedSession(SESSION_3, [
      { v: 1, promptId: 'p3', state: 'in_flight', at: NOW - 5_000 },
    ]);
    appendPromptLedgerAwaitingUserInput(permLedger, {
      promptId: 'p3',
      pending: true,
      at: NOW - 4_500,
    });

    // 4) Pending ask_user_question elicitation in transcript tail.
    h.seedSession(
      SESSION_4,
      [{ v: 1, promptId: 'p4', state: 'in_flight', at: NOW - 5_000 }],
      {
        records: [
          makeUserRecord('p4', NOW - 5_000, 'choose approach'),
          makeAssistantRecord(NOW - 4_500, [
            {
              functionCall: {
                id: 'call-ask-1',
                name: 'ask_user_question',
                args: {
                  questions: [
                    {
                      question: 'Which option?',
                      header: 'Option',
                      options: [
                        { label: 'A', description: 'First' },
                        { label: 'B', description: 'Second' },
                      ],
                    },
                  ],
                },
              },
            },
          ]),
        ],
      },
    );

    // 5) Permanent transcript failure (SessionTranscriptTooLargeError).
    h.seedSession(
      SESSION_5,
      [{ v: 1, promptId: 'p5', state: 'in_flight', at: NOW - 5_000 }],
      {
        loadError: new SessionTranscriptTooLargeError(
          SESSION_5,
          100_000_000,
          50_000_000,
        ),
      },
    );

    // 6) Unconfirmed dangling tool call (interrupted_turn).
    h.seedSession(
      SESSION_6,
      [{ v: 1, promptId: 'p6', state: 'in_flight', at: NOW - 5_000 }],
      {
        records: [
          makeUserRecord('p6', NOW - 5_000, 'edit files'),
          makeAssistantRecord(NOW - 4_500, [
            {
              functionCall: {
                id: 'call-sh-1',
                name: 'run_shell_command',
                args: { command: 'rm -rf tmp' },
              },
            },
          ]),
        ],
      },
    );

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    const byId = new Map(summary.outcomes.map((o) => [o.sessionId, o]));
    expect(byId.get(SESSION_1)).toMatchObject({
      action: 'skipped',
      reason: 'newer_user_message',
    });
    expect(byId.get(SESSION_2)).toMatchObject({
      action: 'skipped',
      reason: 'user_cancelled',
    });
    expect(byId.get(SESSION_3)).toMatchObject({
      action: 'skipped',
      reason: 'awaiting_user_input',
    });
    expect(byId.get(SESSION_4)).toMatchObject({
      action: 'skipped',
      reason: 'awaiting_user_input',
    });
    expect(byId.get(SESSION_5)).toMatchObject({
      action: 'skipped',
      reason: 'permanent_transcript_failure',
    });
    expect(byId.get(SESSION_6)).toMatchObject({
      action: 'skipped',
      reason: 'tool_turn_confirmation_required',
    });
    expect(h.restoredCalls).toHaveLength(0);
    expect(h.continuedCalls).toHaveLength(0);
    expect(h.failureCache.size).toBe(1);
  });

  it('skips terminal awaitingUserInput=true on daemon_shutdown, but allows continuation when an earlier permission resolved before crash', async () => {
    const h = createHarness();
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 3_000 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'error',
        code: 'daemon_shutdown',
        awaitingUserInput: true,
        at: NOW - 2_000,
      },
    ]);

    const resolvedPermLedger = h.seedSession(SESSION_2, [
      { v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 3_000 },
    ]);
    appendPromptLedgerAwaitingUserInput(resolvedPermLedger, {
      promptId: 'p2',
      pending: true,
      at: NOW - 2_800,
    });
    appendPromptLedgerAwaitingUserInput(resolvedPermLedger, {
      promptId: 'p2',
      pending: false,
      at: NOW - 2_500,
    });

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    const byId = new Map(summary.outcomes.map((o) => [o.sessionId, o]));
    expect(byId.get(SESSION_1)).toMatchObject({
      action: 'skipped',
      reason: 'awaiting_user_input',
    });
    expect(byId.get(SESSION_2)).toMatchObject({
      action: 'continued',
      reason: 'unplanned_crash',
    });
  });

  it('skips untrusted workspaces and runs asynchronously after a trusted replacement runtime activates', async () => {
    const h = createHarness({
      trusted: false,
      config: { autoContinue: true, cooldownMs: 30 },
    });
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 1_000 },
    ]);

    h.controller.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.continuedCalls).toHaveLength(0);

    const entry = h.workspaceRegistry.getEntryByWorkspaceCwd(h.workspaceCwd)!;
    expect(h.workspaceRegistry.beginReplacement(entry, 'trusted-rev')).toBe(
      true,
    );
    h.workspaceRegistry.activateReplacement(
      entry,
      h.makeRuntime(true),
      'trusted-rev',
    );
    // Not yet executed synchronously (non-blocking startup / activation).
    expect(h.continuedCalls).toHaveLength(0);

    await vi.waitFor(() => expect(h.continuedCalls).toHaveLength(1), {
      timeout: 2_000,
    });
    expect(h.continuedCalls[0]?.sessionId).toBe(SESSION_1);
    h.controller.stop();
  });

  it('bounds concurrent continuations to maxConcurrency', async () => {
    let active = 0;
    let peak = 0;
    const h = createHarness({
      config: { autoContinue: true, maxConcurrency: 2, cooldownMs: 0 },
      restoreImpl: async ({ sessionId }) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return { sessionId, clientId: `c-${sessionId}` };
      },
    });
    for (const id of [
      SESSION_1,
      SESSION_2,
      SESSION_3,
      SESSION_4,
      SESSION_5,
      SESSION_6,
    ]) {
      h.seedSession(id, [
        { v: 1, promptId: `p-${id}`, state: 'in_flight', at: NOW - 1_000 },
      ]);
    }

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.outcomes).toHaveLength(6);
    expect(summary.outcomes.every((o) => o.action === 'continued')).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
  });

  it('enforces write-ahead idempotency so the same interrupted prompt is never auto-continued twice', async () => {
    const h = createHarness({
      // Simulate continueSession accepting without appending a new in_flight record
      // (or a crash right after write-ahead attempt mark before new in_flight persists).
      continueImpl: async (_sessionId, opts) => ({
        accepted: true,
        promptId: opts.promptId,
      }),
    });
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p-idempotent', state: 'in_flight', at: NOW - 1_000 },
    ]);

    const first = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(first.outcomes[0]).toMatchObject({ action: 'continued' });
    expect(h.continuedCalls).toHaveLength(1);

    // Same controller instance second run: idempotently skipped.
    const second = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(second.outcomes[0]).toMatchObject({
      action: 'skipped',
      reason: 'already_attempted',
    });
    expect(h.continuedCalls).toHaveLength(1);

    // Brand-new controller instance (simulating daemon restart): ledger write-ahead mark still blocks duplicate dispatch!
    const restarted = createRestartRecoveryAutoContinueController({
      workspaceRegistry: h.workspaceRegistry,
      restartRecoveryCache: h.restartRecoveryCache,
      archiveCoordinator: { runSharedMany: async (_ids, fn) => fn() },
      failureCache: h.failureCache,
      createSessionService: () => h.sessionService,
      inspectSession: async () => ({
        sourceTypes: [],
        loaded: false,
        sourceUnknown: false,
      }),
      restoreSession: async ({ sessionId }) => ({
        kind: 'restored',
        session: { sessionId },
      }),
      resolveConfig: () => h.resolvedConfig,
      now: () => NOW,
    });
    const third = await restarted.runWorkspaceNow(h.workspaceCwd);
    expect(third.outcomes[0]).toMatchObject({
      action: 'skipped',
      reason: 'already_attempted',
    });
    expect(h.continuedCalls).toHaveLength(1);
  });

  it('defers auto-continuation under host load or memory pressure without consuming crash budget, and resumes when pressure clears', async () => {
    let overloaded = true;
    let memoryLevel: HostMemorySnapshot['level'] = 'ok';
    const h = createHarness({
      loadAdmission: () => ({
        enabled: true,
        overloaded,
        reason: overloaded ? 'cpu_load' : null,
        loadRatio: overloaded ? 3.5 : 0.4,
        eventLoopLagP99Ms: 10,
        sampledAtMs: NOW,
      }),
      hostMemory: () =>
        ({
          level: memoryLevel,
          usedRatio: memoryLevel === 'ok' ? 0.5 : 0.9,
        }) as unknown as HostMemorySnapshot,
    });
    const ledgerPath = h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p-pressure', state: 'in_flight', at: NOW - 1_000 },
    ]);

    const deferredLoad = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(deferredLoad.skippedWorkspaceReason).toBe('host_overloaded');
    expect(h.continuedCalls).toHaveLength(0);

    overloaded = false;
    memoryLevel = 'warning';
    const deferredMem = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(deferredMem.skippedWorkspaceReason).toBe('memory_pressure');
    expect(h.continuedCalls).toHaveLength(0);

    // Neither deferral consumed crash budget or wrote an attempt marker.
    const detailsBeforeClear = await readRestartRecoveryDetails(ledgerPath);
    expect(detailsBeforeClear.unplannedRecoveryCount).toBe(0);
    expect(detailsBeforeClear.autoContinueAlreadyAttempted).toBe(false);

    memoryLevel = 'ok';
    const resumed = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(resumed.outcomes[0]).toMatchObject({
      action: 'continued',
      attempt: 1,
    });
    expect(h.continuedCalls).toHaveLength(1);
    h.controller.stop();
  });

  it('skips CLI-appended newer user messages without daemonPromptId, live cancellation confirmations, and sessions taken over by another client mid-restore without polluting the ledger', async () => {
    const h = createHarness();

    // 1) CLI-appended user message (no daemonPromptId) strictly after daemon_shutdown.
    h.seedSession(
      SESSION_1,
      [
        { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 10_000 },
        {
          v: 1,
          promptId: 'p1',
          terminal: 'error',
          code: 'daemon_shutdown',
          at: NOW - 5_000,
        },
      ],
      {
        records: [
          makeUserRecord('p1', NOW - 10_000, 'original task'),
          makeUserRecord(undefined, NOW - 2_000, 'cli follow-up'),
        ],
      },
    );

    // 2) Live recovery reports cancellationConfirmationId (user Stop/Cancel).
    h.seedSession(
      SESSION_2,
      [{ v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 5_000 }],
      {
        liveRecovery: {
          kind: 'interrupted_prompt',
          canContinue: true,
          cancellationConfirmationId: 'cancel-confirm-1',
        },
      },
    );

    // 3) Another client attached during restore race (clientCount=2 > restoreAttachment=1).
    const racedLedger = h.seedSession(SESSION_3, [
      { v: 1, promptId: 'p3', state: 'in_flight', at: NOW - 5_000 },
    ]);
    vi.mocked(h.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId: string) =>
        ({
          sessionId,
          workspaceCwd: h.workspaceCwd,
          createdAt: new Date(NOW).toISOString(),
          clientCount: sessionId === SESSION_3 ? 2 : 0,
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }) as never,
    );

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    const byId = new Map(summary.outcomes.map((o) => [o.sessionId, o]));
    expect(byId.get(SESSION_1)).toMatchObject({
      action: 'skipped',
      reason: 'newer_user_message',
    });
    expect(byId.get(SESSION_2)).toMatchObject({
      action: 'skipped',
      reason: 'cancellation_confirmation_required',
    });
    expect(byId.get(SESSION_3)).toMatchObject({
      action: 'skipped',
      reason: 'session_already_active',
    });
    expect(h.continuedCalls).toHaveLength(0);
    // Raced live takeover must NOT have written an auto_continue_attempt record.
    expect(
      (await readRestartRecoveryDetails(racedLedger))
        .autoContinueAlreadyAttempted,
    ).toBe(false);
    // Live-taken-over session (clientCount=2) must NOT be closed by cleanup.
    expect(h.closedCalls).not.toContain(SESSION_3);
    // Idle skipped session (SESSION_2, clientCount=0) IS cleaned up.
    expect(h.closedCalls).toContain(SESSION_2);
  });

  it('does not reject its own newly admitted prompt during assertCanDispatch', async () => {
    let pendingPromptCount = 0;
    const h = createHarness({
      continueImpl: async (_sessionId, opts) => {
        opts.assertCanContinue?.();
        // Real bridge sendPrompt increments pendingPromptCount before
        // invoking assertCanDispatch during prompt admission.
        pendingPromptCount = 1;
        opts.assertCanDispatch?.();
        return { accepted: true, promptId: opts.promptId };
      },
    });
    vi.mocked(h.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId: string) =>
        ({
          sessionId,
          workspaceCwd: h.workspaceCwd,
          createdAt: new Date(NOW).toISOString(),
          clientCount: 1,
          hasActivePrompt: false,
          pendingPromptCount,
        }) as never,
    );
    h.seedSession(SESSION_1, [
      { v: 1, promptId: 'p-dispatch', state: 'in_flight', at: NOW - 1_000 },
    ]);

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.outcomes[0]).toMatchObject({
      action: 'continued',
      reason: 'unplanned_crash',
      attempt: 1,
    });
    expect(h.continuedCalls).toHaveLength(1);
  });

  it('rejects a client that attaches between assertCanContinue and assertCanDispatch', async () => {
    let clientCount = 1;
    const h = createHarness({
      continueImpl: async (_sessionId, opts) => {
        opts.assertCanContinue?.();
        clientCount = 2;
        opts.assertCanDispatch?.();
        return { accepted: true, promptId: opts.promptId };
      },
    });
    vi.mocked(h.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId: string) =>
        ({
          sessionId,
          workspaceCwd: h.workspaceCwd,
          createdAt: new Date(NOW).toISOString(),
          clientCount,
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }) as never,
    );
    h.seedSession(SESSION_1, [
      {
        v: 1,
        promptId: 'p-dispatch-race',
        state: 'in_flight',
        at: NOW - 1_000,
      },
    ]);

    const summary = await h.controller.runWorkspaceNow(h.workspaceCwd);
    expect(summary.outcomes[0]).toMatchObject({
      action: 'skipped',
      reason: 'session_already_active',
    });
    expect(h.closedCalls).not.toContain(SESSION_1);
  });
});
