/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookEventName, HookType } from '../hooks/types.js';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import {
  ManagedHookActivationController,
  managedHookRestoreActivationId,
  type ManagedHookModelScope,
} from './managed-hook-activation.js';
import { createManagedHarnessHandle } from './managed-harness-factory.js';
import { TurnBudget } from '../core/turn-budget.js';
import { uiTelemetryService, type UiEvent } from '../telemetry/uiTelemetry.js';
import { ApiResponseEvent, type ApiErrorEvent } from '../telemetry/types.js';
import { EVENT_API_ERROR, EVENT_API_RESPONSE } from '../telemetry/constants.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  enableManagedSessionDiagnostics,
  getManagedSessionDiagnostics,
  readManagedTurnUsage,
} from './managed-session-diagnostics.js';
import { captureManagedContext } from './managed-context-snapshot.js';
import {
  startModelInvocationObservation,
  withModelObservationSource,
} from '../telemetry/model-observation.js';

const operation = {
  operationId: 'operation-1',
  occurrenceId: 'occurrence-1',
  originTurnId: null,
};
const evaluation = {
  ...operation,
  eventName: HookEventName.SessionEnd,
  model: 'model-1',
};
const result = {
  hookConfig: { type: HookType.Prompt as const, prompt: 'allow?' },
  eventName: HookEventName.SessionEnd,
  success: true,
  outcome: 'success' as const,
  duration: 2,
};
const sessions: ManagedSession[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
  );
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-model-'));
  dirs.push(root);
  const options = {
    runtimeBaseDir: root,
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionKey: {
      tenantId: 't1',
      workspaceId: 'w1',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    },
    cwd: root,
    version: 'test',
    workerId: 'worker-1',
    activationLeaseDurationMs: 60_000,
  };
  const resources = LocalManagedSessionResourceStore.create(options);
  const ref = await resources.publish('managed-test', Buffer.from('{}'));
  const session = await openManagedSession({
    ...options,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  sessions.push(session);
  uiTelemetryService.resetSession(options.sessionId);
  return {
    session,
    options,
    controller: new ManagedHookActivationController(session),
  };
}

describe('Managed Hook model activation', () => {
  it('bounds the final context after inserting its attempt id and observed usage', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `arun_${'a'.repeat(64)}:input`;
    const model = 'm'.repeat(512);
    let snapshot: ReturnType<typeof captureManagedContext> | undefined;
    for (let length = 1; length <= 128; length++) {
      const candidate = captureManagedContext({
        prepared: {
          request: {
            model,
            contents: [],
            config: {
              tools: [
                {
                  functionDeclarations: Array.from({ length: 32 }, () => ({
                    name: '"'.repeat(length),
                  })),
                },
              ],
            },
          },
          history: [],
          completedToolCallIds: [],
          routeSelector: 'main',
          providerPin: 'a'.repeat(64),
          promptTokensForClamp: 0,
        },
        turnId,
        contextWindowSize: 100_000,
        mcpToolNames: new Set(),
        origins: [],
      });
      if (
        Buffer.byteLength(
          JSON.stringify({
            ...candidate,
            attemptId: `${turnId}:main:${randomUUID()}`,
            inputTokens: 100_000,
            cachedTokens: 9_999,
          }),
        ) > 8192
      ) {
        snapshot = candidate;
        break;
      }
    }
    expect(snapshot).toBeDefined();
    expect(
      Buffer.byteLength(JSON.stringify({ ...snapshot, attemptId: 'pending' })),
    ).toBeLessThanOrEqual(8192);
    await controller.runTurn(turnId, async (scope) => {
      const complete = await scope.beginMainAttempt(model, undefined, snapshot);
      const observation = startModelInvocationObservation({
        sessionId: options.sessionId,
        executionId: randomUUID(),
        model,
        startedAt: Date.now(),
        retryAttempt: 1,
      });
      observation!.update({
        promptTokenCount: 100_000,
        cachedContentTokenCount: 9_999,
      });
      observation!.finish('success');
      await complete(true, []);
    });
    const event = session.authority.lastEventOfKind('model.attempt')!;
    const body = JSON.parse(
      (
        await session.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(event.payload['state']).toBe('output_committed');
    expect(event.eventId).toMatch(/^arun_a{51}:sha256:[0-9a-f]{64}$/);
    expect(body.context.attemptId).toBe(event.payload['attemptId']);
    expect(body.context.inputTokens).toBe(100_000);
    expect(body.context.cachedTokens).toBe(9_999);
    expect(body.context.breakdown).toEqual(snapshot!.breakdown);
    expect(body.context.detailsTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body.context))).toBeLessThanOrEqual(
      8192,
    );
  });

  it('omits the prepared context from an abandoned main terminal', async () => {
    const { session, controller } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `wake-recovery:${'a'.repeat(64)}`;
    await controller.runTurn(turnId, async (scope) => {
      const complete = await scope.beginMainAttempt('main', undefined, {
        version: 1,
        turnId,
        model: 'main',
        providerPin: 'a'.repeat(64),
        observedAt: 1,
        inputTokens: null,
        cachedTokens: null,
        contextWindowSize: 100_000,
        breakdown: {
          systemPrompt: 10,
          builtinTools: 0,
          mcpTools: 0,
          instructionFiles: 0,
          memoryFiles: 0,
          skills: 0,
          startupContext: 0,
          messages: 2,
        },
        thresholds: null,
        details: [],
        attributionComplete: true,
        detailsTruncated: false,
      });
      await complete(false, []);
    });
    const event = session.authority.lastEventOfKind('model.attempt')!;
    expect(event.payload['state']).toBe('abandoned');
    expect(event.eventId).toMatch(/^wake-recovery:a{42}:sha256:[0-9a-f]{64}$/);
    const body = JSON.parse(
      (
        await session.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(body.version).toBe(2);
    expect(body.context).toBeNull();
  });

  it('persists nested Hook and compression calls once and restores bounded budget counters', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const invoke = (model: string) => {
      const observation = startModelInvocationObservation({
        sessionId: options.sessionId,
        executionId: randomUUID(),
        model,
        startedAt: Date.now(),
        retryAttempt: 1,
      });
      observation!.update({
        promptTokenCount: 10,
        candidatesTokenCount: 3,
        totalTokenCount: 13,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
      });
      observation!.finish('success');
      uiTelemetryService.addEvent(
        {
          ...new ApiResponseEvent('r', model, 1, 'turn-1', undefined, {
            candidatesTokenCount: 3,
          }),
          'event.name': EVENT_API_RESPONSE,
        } as UiEvent,
        options.sessionId,
      );
    };
    await controller.runTurn('turn-1', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'hello +5k');
      const complete = await scope.beginMainAttempt('main');
      withModelObservationSource('compression', () => invoke('compression'));
      invoke('main');
      await scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async () => {
          invoke('hook');
          return {
            ...result,
            success: false,
            outcome: 'non_blocking_error' as const,
          };
        },
      );
      await complete(true, []);
      await complete(true, []);
    });
    const attempts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (event) => event.kind === 'model.attempt' && event.payload['usageRef'],
      );
    expect(attempts).toHaveLength(2);
    const saved = JSON.parse(
      (
        await session.resources.read(
          attempts.at(-1)!.payload['usageRef'] as never,
        )
      ).toString(),
    );
    expect(saved.version).toBe(2);
    expect(saved.statistics.snapshotRevision).toBe(2);
    expect(saved.statistics.totals.requests.success).toBe(3);
    expect(saved.statistics.sources.hook.requests.success).toBe(1);
    expect(saved.statistics.sources.compression.requests.success).toBe(1);
    expect(saved.statistics.rawOutputTokensTotal).toBe(9);
    expect(saved.budget).not.toHaveProperty('directiveText');
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    uiTelemetryService.resetSession(options.sessionId);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await enableManagedSessionDiagnostics(restored);
    expect(uiTelemetryService.getTotalOutputTokens(options.sessionId)).toBe(9);
    await new ManagedHookActivationController(restored).runTurn(
      'turn-2',
      async (scope) => {
        await scope.bindBudget(new TurnBudget(), 'next');
        const complete = await scope.beginMainAttempt('main');
        invoke('main');
        await complete(true, []);
      },
    );
    const latest = restored.authority.lastEventOfKind('model.attempt')!;
    const continued = JSON.parse(
      (
        await restored.resources.read(latest.payload['usageRef'] as never)
      ).toString(),
    );
    expect(continued.statistics.totals.requests.total).toBe(4);
    expect(continued.statistics.rawOutputTokensTotal).toBe(12);
  });

  it.each([false, true])(
    'preserves fractional raw budgets across five turns and a reload (cold=%s)',
    async (cold) => {
      const initial = await fixture();
      const { options } = initial;
      let session = initial.session;
      let controller = initial.controller;
      await enableManagedSessionDiagnostics(session);
      await createManagedHarnessHandle(session).ensureRunnable();
      let total = 0;
      for (const [index, output] of [8, 9, 10, 11.25, 12].entries()) {
        if (index === 4) {
          await session.close();
          sessions.splice(sessions.indexOf(session), 1);
          if (cold) uiTelemetryService.resetSession(options.sessionId);
          session = await openManagedSession(options);
          sessions.push(session);
          await enableManagedSessionDiagnostics(session);
          await enableManagedSessionDiagnostics(session);
          controller = new ManagedHookActivationController(session);
          expect(
            uiTelemetryService.getTotalOutputTokens(options.sessionId),
          ).toBe(38.25);
        }
        const turnId = `fractional-${index + 1}`;
        await controller.runTurn(turnId, async (scope) => {
          const budget = new TurnBudget();
          await scope.bindBudget(budget, 'continue +5k');
          expect(
            budget.current(options.sessionId)?.outputTokensAtTurnStart,
          ).toBe(total);
          const complete = await scope.beginMainAttempt('main');
          const usage = {
            promptTokenCount: index === 3 ? 15.5 : 12 + index,
            candidatesTokenCount: output,
            totalTokenCount: index === 3 ? 26.75 : 20 + index * 2,
            cachedContentTokenCount: index === 3 ? 1.25 : 0,
            thoughtsTokenCount: index === 3 ? 3.5 : 3,
          };
          const observation = startModelInvocationObservation({
            sessionId: options.sessionId,
            executionId: randomUUID(),
            model: 'main',
            startedAt: Date.now(),
            retryAttempt: 1,
          })!;
          observation.update(usage);
          observation.finish('success');
          uiTelemetryService.addEvent(
            {
              ...new ApiResponseEvent('r', 'main', 1, turnId, undefined, usage),
              'event.name': EVENT_API_RESPONSE,
            } as UiEvent,
            options.sessionId,
          );
          await complete(true, []);
        });
        const terminal = session.authority.lastEventOfKind('model.attempt')!;
        const saved = JSON.parse(
          (
            await session.resources.read(terminal.payload['usageRef'] as never)
          ).toString(),
        );
        expect(saved.budget.outputTokensAtTurnStart).toBe(total);
        total += output;
        expect(saved.statistics.rawOutputTokensTotal).toBe(total);
        expect(saved.statistics.totals.requests.success).toBe(index + 1);
        expect(saved.statistics.totals.usageKnown.candidates).toBe(
          index + 1 - (index >= 3 ? 1 : 0),
        );
        if (index >= 3)
          expect(saved.statistics.coverage.gaps).toContain('missing_usage');
      }
      expect(total).toBe(50.25);
    },
  );

  it('totals the committed main rounds of a Turn once, also after a takeover', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const observe = (usage?: {
      promptTokenCount: number;
      candidatesTokenCount: number;
      cachedContentTokenCount?: number;
    }) => {
      const observation = startModelInvocationObservation({
        sessionId: options.sessionId,
        executionId: randomUUID(),
        model: 'main',
        startedAt: Date.now(),
        retryAttempt: 1,
      })!;
      if (usage) observation.update(usage);
      observation.finish('success');
    };
    const begin = (scope: ManagedHookModelScope, turnId: string) =>
      scope.beginMainAttempt(
        'main',
        undefined,
        captureManagedContext({
          prepared: {
            request: { model: 'main', contents: [], config: {} },
            history: [],
            completedToolCallIds: [],
            routeSelector: 'main',
            providerPin: 'a'.repeat(64),
            promptTokensForClamp: 0,
          },
          turnId,
          contextWindowSize: 100_000,
          mcpToolNames: new Set(),
          origins: [],
        }),
      );
    const settle = async (target: ManagedSession, turnId: string) => {
      await target.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: options.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: options.cwd,
        version: 'test',
        systemPayload: {
          promptId: turnId,
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.now(),
        },
      });
      const settled = target.authority.lastEventOfKind('turn.settled')!;
      expect(settled.payload['turnId']).toBe(turnId);
      return readManagedTurnUsage(
        target.resources,
        settled.payload['resultRef'] as never,
      );
    };

    await controller.runTurn('unreported', async (scope) => {
      const complete = await begin(scope, 'unreported');
      observe();
      await complete(true, []);
    });
    expect(await settle(session, 'unreported')).toBeUndefined();

    await controller.runTurn('turn-1', async (scope) => {
      const first = await begin(scope, 'turn-1');
      observe({
        promptTokenCount: 100,
        candidatesTokenCount: 10,
        cachedContentTokenCount: 40,
      });
      withModelObservationSource('compression', () =>
        observe({ promptTokenCount: 1000, candidatesTokenCount: 1000 }),
      );
      await first(true, []);
      await first(true, []);
      await scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async () => result,
      );
      const abandoned = await begin(scope, 'turn-1');
      observe({ promptTokenCount: 5000, candidatesTokenCount: 5000 });
      await abandoned(false, []);
      const second = await begin(scope, 'turn-1');
      observe({
        promptTokenCount: 200,
        candidatesTokenCount: 20,
        cachedContentTokenCount: 100,
      });
      await second(true, []);
      const cachedOnly = await begin(scope, 'turn-1');
      observe({
        promptTokenCount: 0,
        candidatesTokenCount: 5,
        cachedContentTokenCount: 50,
      });
      await cachedOnly(true, []);
    });
    const usage = {
      inputTokens: 350,
      outputTokens: 35,
      cachedReadTokens: 190,
    };
    expect(
      getManagedSessionDiagnostics(session.authority)!.turnUsage('turn-1'),
    ).toEqual(usage);

    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    expect(await settle(restored, 'turn-1')).toEqual(usage);
  });

  it('preserves an unclosed attempt gap after later successful invocations', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    await controller.runTurn('crashed', async (scope) => {
      await scope.beginMainAttempt('main');
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await new ManagedHookActivationController(restored).runTurn(
      'next',
      async (scope) => {
        const complete = await scope.beginMainAttempt('main');
        const observation = startModelInvocationObservation({
          sessionId: options.sessionId,
          executionId: randomUUID(),
          model: 'main',
          startedAt: Date.now(),
          retryAttempt: 1,
        });
        observation!.finish('success');
        await complete(true, []);
      },
    );
    const latest = restored.authority.lastEventOfKind('model.attempt')!;
    const saved = JSON.parse(
      (
        await restored.resources.read(latest.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved.statistics.coverage.gaps).toContain('unclosed_model_attempt');
    expect(saved.statistics.totals.requests.success).toBe(1);
  });

  it('settles an interrupted cold-restored turn without carrying the prior turn budget', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    await controller.runTurn('warmup', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'warm up +5k');
      const complete = await scope.beginMainAttempt('main');
      await complete(true, []);
    });
    await controller.runTurn('interrupted', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'next +2k');
      await scope.beginMainAttempt('main');
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await restored.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: options.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'turn_result',
      cwd: options.cwd,
      version: 'test',
      systemPayload: {
        promptId: 'interrupted',
        state: 'cancelled',
        stopReason: 'interrupted',
        endedAt: Date.now(),
      },
    });
    const terminal = restored.authority.lastEventOfKind('turn.settled')!;
    expect(terminal.payload['turnId']).toBe('interrupted');
    const saved = JSON.parse(
      (
        await restored.resources.read(terminal.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved.budget).toBeNull();
    expect(saved.statistics.coverage.gaps).toContain('unclosed_model_attempt');
  });

  it('commits complete final Parts with its output marker after renewal and refuses changed replay', async () => {
    const { session, controller, options } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `wake-recovery:${'b'.repeat(64)}`;
    const recoveryRef = await session.resources.publish(
      'hosted-model-request',
      Buffer.from('{}'),
    );
    const record = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: options.sessionId,
      timestamp: new Date().toISOString(),
      type: 'assistant' as const,
      cwd: options.cwd,
      version: 'test',
      daemonPromptId: turnId,
      model: 'main',
      message: {
        role: 'model' as const,
        parts: [
          {
            text: 'private thought',
            thought: true,
            thoughtSignature: 'original-signature',
          },
          { text: '原始输出'.repeat(20_000) },
          { inlineData: { mimeType: 'image/png', data: 'AQID' } },
        ],
      },
    };
    await controller.runTurn(turnId, async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'original');
      const complete = await scope.beginMainAttempt('main', recoveryRef);
      await Promise.all([
        session.authority.renewActivation({ leaseDurationMs: 60_000 }),
        complete(true, [{ candidatesTokenCount: 30 }], record),
      ]);
      const after = session.authority.committedSequence;
      await complete(true, [{ candidatesTokenCount: 30 }], record);
      expect(session.authority.committedSequence).toBe(after);
      await expect(
        complete(true, [{ candidatesTokenCount: 31 }], record),
      ).rejects.toThrow('replay differs');
      await expect(
        complete(true, [{ candidatesTokenCount: 30 }], {
          ...record,
          message: {
            ...record.message,
            parts: [{ text: 'changed thought', thought: true }],
          },
        }),
      ).rejects.toThrow('replay differs');
      await expect(complete(false, [], record)).rejects.toThrow(
        'Only successful',
      );
    });
    expect(await session.sink.project()).toEqual([record]);
    const rows = (await fs.readFile(options.transcriptPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const output = session.authority.lastEventOfKind('model.attempt')!;
    expect(output.eventId).toMatch(/^wake-recovery:b{42}:sha256:[0-9a-f]{64}$/);
    const markerIndex = rows.findIndex(
      (row) => row.managedSession?.commandId === output.eventId,
    );
    const marker = rows[markerIndex].managedSession;
    const attempt = rows[markerIndex - 2].managedSession;
    const message = rows[markerIndex - 1].managedSession;
    expect(marker.eventCount).toBe(2);
    expect(attempt.kind).toBe('model.attempt');
    expect(attempt.payload.recoveryRef).toEqual(recoveryRef);
    expect(message.kind).toBe('message.committed');
    expect(message.sequence).toBe(attempt.sequence + 1);
    expect(message.payload.modelAttemptId).toBe(attempt.payload.attemptId);
    expect(message.payload.contentRef.kind).toBe('managed-message-chunks');
    expect(rows[markerIndex - 3].managedSession.operation).toBe(
      'renewActivation',
    );
  });

  it('shares the original turn budget and all model usage with lifecycle Hooks after cold restore', async () => {
    const { session, controller, options } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const charge = (model: string, tokens: number) =>
      uiTelemetryService.addEvent(
        {
          ...new ApiResponseEvent('r1', model, 1, 'turn-1', undefined, {
            candidatesTokenCount: tokens,
            totalTokenCount: tokens,
          }),
          'event.name': EVENT_API_RESPONSE,
        } as UiEvent,
        options.sessionId,
      );
    charge('main', 100);
    const budget = new TurnBudget();
    await controller.runTurn('turn-1', async (scope) => {
      await scope.bindBudget(budget, 'finish this +5k');
      await scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async (usage) => {
          charge('hook', 20);
          usage({ model: 'hook', usage: { candidatesTokenCount: 20 } });
          return result;
        },
      );
      const complete = await scope.beginMainAttempt('main');
      expect(
        session.authority.lastEventOfKind('model.attempt')?.payload,
      ).toMatchObject({ attemptId: complete.attemptId, state: 'started' });
      charge('main', 30);
      await complete(true, [{ candidatesTokenCount: 30 }]);
      const replacement = new TurnBudget();
      await scope.bindBudget(replacement, 'rewritten prompt +10k');
      expect(replacement.current(options.sessionId)).toEqual(
        budget.current(options.sessionId),
      );
    });
    expect(budget.current(options.sessionId)).toMatchObject({
      budget: 5_000,
      outputTokensAtTurnStart: 100,
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    uiTelemetryService.resetSession(options.sessionId);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    const lifecycleBudget = new TurnBudget();
    await new ManagedHookActivationController(restored).runHookOperation(
      { ...operation, operationId: 'lifecycle' },
      async (scope) => {
        await scope.bindBudget(lifecycleBudget);
        expect(lifecycleBudget.current(options.sessionId)).toEqual(
          budget.current(options.sessionId),
        );
        expect(uiTelemetryService.getTotalOutputTokens(options.sessionId)).toBe(
          150,
        );
        await expect(scope.beginMainAttempt('main')).rejects.toThrow(
          'cannot run the main model loop',
        );
        await scope.evaluate(
          { ...evaluation, operationId: 'lifecycle' },
          async (usage) => {
            charge('hook', 10);
            usage({ model: 'hook', usage: { candidatesTokenCount: 10 } });
            return result;
          },
        );
      },
    );
    expect(
      uiTelemetryService.getTotalOutputTokens(options.sessionId) -
        lifecycleBudget.current(options.sessionId)!.outputTokensAtTurnStart,
    ).toBe(60);
    const event = restored.authority.lastEventOfKind('model.attempt')!;
    const saved = JSON.parse(
      (
        await restored.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved).toMatchObject({
      operationId: 'lifecycle',
      originTurnId: null,
      budget: { budget: 5_000 },
      attempts: [{ model: 'hook', usage: { candidatesTokenCount: 10 } }],
    });
  });

  it('owns a new epoch, preserves its subject on renewal and survives cold restore without a turn', async () => {
    const { session, controller, options } = await fixture();
    const initialEpoch = session.activation.epoch;
    const replaced = session.activation.activationId;
    let expired: ManagedHookModelScope | undefined;
    await controller.runHookOperation(operation, async (scope) => {
      expired = scope;
      expect(session.activation.epoch).toBe(initialEpoch + 1);
      expect(session.authority.currentActivationSubject).toEqual({
        type: 'hook_operation',
        operationId: operation.operationId,
        occurrenceId: operation.occurrenceId,
      });
      await session.authority.renewActivation({ leaseDurationMs: 60_000 });
      expect(session.authority.currentActivationSubject?.type).toBe(
        'hook_operation',
      );
      await expect(
        scope.evaluate(evaluation, async (usage) => {
          usage({ totalTokenCount: 7 });
          return result;
        }),
      ).resolves.toEqual(result);
    });
    expect(session.activation.epoch).toBe(initialEpoch + 2);
    expect(session.activation.activationId).toBe(
      managedHookRestoreActivationId(replaced),
    );
    expect(() => expired!.evaluate(evaluation, async () => result)).toThrow(
      'active Session model slot',
    );
    const events = session.authority.eventsInSequenceRange(
      1,
      session.authority.committedSequence,
    );
    const attempts = events.filter((event) => event.kind === 'model.attempt');
    expect(attempts.map((event) => event.payload['state'])).toEqual([
      'started',
      'output_committed',
    ]);
    expect(
      events.some(
        (event) =>
          event.kind === 'turn.settled' ||
          event.kind === 'checkpoint.committed',
      ),
    ).toBe(false);
    const usage = JSON.parse(
      (
        await session.resources.read(attempts[1].payload['usageRef'] as never)
      ).toString(),
    );
    expect(usage).toMatchObject({
      ...evaluation,
      attempts: [{ totalTokenCount: 7 }],
    });
    expect(await session.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    expect(await restored.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
  });

  it('keeps new failure latency out of the closed legacy usage payload', async () => {
    const { session, controller, options } = await fixture();
    uiTelemetryService.addEvent(
      {
        'event.name': EVENT_API_ERROR,
        model: evaluation.model,
        duration_ms: 75,
        error_message: 'mock_failed',
      } as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR },
      options.sessionId,
    );

    await controller.runHookOperation(operation, async (scope) => {
      await scope.evaluate(evaluation, async (usage) => {
        usage({ totalTokenCount: 7 });
        return result;
      });
    });

    const attempts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'model.attempt');
    const usage = JSON.parse(
      (
        await session.resources.read(
          attempts.at(-1)!.payload['usageRef'] as never,
        )
      ).toString(),
    );
    expect(usage.models[evaluation.model].api).toEqual({
      totalRequests: 1,
      totalErrors: 1,
      totalLatencyMs: 75,
    });
    expect(usage.models[evaluation.model].bySource.main.api).toEqual({
      totalRequests: 1,
      totalErrors: 1,
      totalLatencyMs: 75,
    });
  });

  it('shares the Session slot with turns and other controller instances', async () => {
    const { session, controller } = await fixture();
    const other = new ManagedHookActivationController(session);
    await controller.runTurn('turn-1', async () => {
      await expect(
        other.runHookOperation(operation, async () => undefined),
      ).rejects.toThrow('slot is busy');
      await expect(
        other.runTurn('turn-2', async () => undefined),
      ).rejects.toThrow('slot is busy');
    });
    await other.runHookOperation(operation, async () => undefined);
  });

  it('restores a turn activation when installing a Hook activation fails', async () => {
    const { session, controller } = await fixture();
    const replaced = session.activation.activationId;
    const failure = new Error('install resource failed');
    vi.spyOn(session.authority, 'installActivation').mockRejectedValueOnce(
      failure,
    );
    const evaluate = vi.fn();

    await expect(controller.runHookOperation(operation, evaluate)).rejects.toBe(
      failure,
    );

    expect(evaluate).not.toHaveBeenCalled();
    expect(session.authority.currentActivation).toMatchObject({
      ...session.activation,
      phase: 'active',
    });
    expect(session.authority.currentActivationSubject?.type).not.toBe(
      'hook_operation',
    );
    expect(session.activation.activationId).toBe(
      managedHookRestoreActivationId(replaced),
    );
    await expect(
      controller.runTurn('next-turn', async () => 'accepted'),
    ).resolves.toBe('accepted');
    await expect(
      controller.runHookOperation(operation, async () => 'retry'),
    ).resolves.toBe('retry');
  });

  it('derives a stable restore activation ID', () => {
    // A later build must still recognize the restores an earlier one recorded.
    const id = managedHookRestoreActivationId(
      '00000000-0000-4000-8000-000000000000',
    );
    expect(id).toBe('f31ba97f-91c5-5815-83c9-3da5e9cec2bc');
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('serializes prompt Hooks inside a turn and preserves the checkpoint', async () => {
    const { session, controller } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const checkpoint = session.authority.latestCheckpoint;
    const activation = session.activation;
    let finish!: () => void;
    const firstFinished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const second = vi.fn(async () => result);
    await controller.runTurn('turn-1', async (scope) => {
      const first = scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async () => {
          await firstFinished;
          return result;
        },
      );
      const next = scope.evaluate(
        { ...evaluation, operationId: 'operation-2', originTurnId: 'turn-1' },
        second,
      );
      expect(second).not.toHaveBeenCalled();
      finish();
      await Promise.all([first, next]);
    });
    expect(second).toHaveBeenCalledOnce();
    expect(session.activation).toEqual(activation);
    expect(session.authority.latestCheckpoint).toEqual(checkpoint);
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'model.attempt')
        .map((event) => event.payload['state']),
    ).toEqual(['started', 'output_committed', 'started', 'output_committed']);
  });

  it.each([
    'await_runtime',
    'await_action',
    'results_ready',
    'model_output_committed',
  ])('does not bypass %s recovery', async (phase) => {
    const { session, controller } = await fixture();
    const evaluate = vi.fn();
    const epoch = session.activation.epoch;
    vi.spyOn(session.authority, 'harnessRunAuthorization').mockResolvedValue({
      status: 'runnable',
      checkpoint: { continuation: { phase } },
    } as never);
    await expect(
      controller.runHookOperation(operation, evaluate),
    ).rejects.toThrow('pending Harness recovery');
    expect(evaluate).not.toHaveBeenCalled();
    expect(session.activation.epoch).toBe(epoch);
  });

  it('records failed evaluation as abandoned and refuses replay or cross-origin evaluation', async () => {
    const { session, controller } = await fixture();
    await controller.runHookOperation(operation, async (scope) => {
      await expect(
        scope.evaluate(
          { ...evaluation, originTurnId: 'other-turn' },
          async () => result,
        ),
      ).rejects.toThrow('does not belong');
      await expect(
        scope.evaluate(evaluation, async () => {
          throw new Error('provider failed');
        }),
      ).rejects.toThrow('provider failed');
      const range = vi.spyOn(session.authority, 'eventsInSequenceRange');
      await expect(
        scope.evaluate(evaluation, async () => result),
      ).rejects.toThrow('already exists');
      expect(range).not.toHaveBeenCalled();
    });
    expect(
      session.authority.lastEventOfKind('model.attempt')?.payload['state'],
    ).toBe('abandoned');
    expect(await session.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
  });

  it('keeps prompt-hook started unbatched and batches output_committed inside a turn only', async () => {
    const { session, controller } = await fixture();
    const appendSpy = vi.spyOn(session.authority, 'appendExecutionEvent');

    await controller.runTurn('turn-1', async (scope) => {
      await scope.evaluate(
        { ...evaluation, operationId: 'turn-hook', originTurnId: 'turn-1' },
        async () => result,
      );
    });
    expect(
      appendSpy.mock.calls.map(([cmd, , , opts]) => ({
        commandId: cmd.commandId,
        batchWithNext: opts?.batchWithNext ?? false,
      })),
    ).toEqual([
      { commandId: 'turn-hook:model:started', batchWithNext: false },
      { commandId: 'turn-hook:model:output_committed', batchWithNext: true },
    ]);

    const standalone = await fixture();
    const standaloneSpy = vi.spyOn(
      standalone.session.authority,
      'appendExecutionEvent',
    );
    await standalone.controller.runHookOperation(
      { ...operation, operationId: 'op-hook' },
      async (scope) => {
        await scope.evaluate(
          { ...evaluation, operationId: 'op-hook' },
          async () => result,
        );
      },
    );
    expect(
      standaloneSpy.mock.calls.map(([cmd, , , opts]) => ({
        commandId: cmd.commandId,
        batchWithNext: opts?.batchWithNext ?? false,
      })),
    ).toEqual([
      { commandId: 'op-hook:model:started', batchWithNext: false },
      { commandId: 'op-hook:model:output_committed', batchWithNext: false },
    ]);
  });
});
