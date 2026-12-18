/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookExecutionResult } from '../hooks/types.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  extractTurnBudgetDirectiveText,
  parseTurnBudgetDirective,
  type TurnBudget,
  type TurnBudgetSnapshot,
} from '../core/turn-budget.js';
import {
  uiTelemetryService,
  type SessionMetrics,
} from '../telemetry/uiTelemetry.js';
import { managedCommandId } from './managed-command-id.js';
import type { ManagedSession } from './managed-session-assembly.js';
import { ManagedSessionConflictError } from './managed-session-authority.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { publishManagedMessageBody } from './managed-message-chunks.js';
import { getManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import { getManagedExecutionDiagnostics } from './managed-execution-diagnostics.js';
import {
  MANAGED_MODEL_STATISTICS_KINDS,
  type ManagedCommittedContext,
} from './managed-model-statistics.js';

export interface ManagedHookModelOperation {
  readonly operationId: string;
  readonly occurrenceId: string;
  readonly originTurnId: string | null;
}

/**
 * Names the activation a Hook operation restores when it finishes. The ID is
 * derived from the activation the operation replaced, which the log always
 * holds. A reader can therefore tell the restore from a load, which always
 * installs a random ID, even when the operation's own activation never
 * installed.
 */
export function managedHookRestoreActivationId(activationId: string): string {
  const bytes = createHash('sha1')
    .update('qwen-managed-hook-restore/1:')
    .update(activationId)
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type ManagedHookModelScope = Pick<
  LocalManagedHookModelScope,
  'evaluate' | 'bindBudget' | 'beginMainAttempt' | 'diagnosticsEnabled'
>;

export type ManagedMainModelAttempt = ((
  success: boolean,
  usage: unknown,
  finalChatRecord?: ChatRecord,
) => Promise<void>) & { readonly attemptId: string };

const sessionBudgets = new WeakMap<
  ManagedSession['authority'],
  { snapshot: TurnBudgetSnapshot | null }
>();

const MODEL_BUDGET_RESOURCE_KINDS = new Set([
  'managed-hook-model-route',
  'managed-hook-model-usage',
  'managed-hosted-model-route',
  'managed-hosted-model-usage',
]);

class LocalManagedHookModelScope {
  private open = true;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly session: ManagedSession,
    private readonly turnId: string | null,
    private readonly operation: ManagedHookModelOperation | null,
    private readonly isOwner: () => boolean,
  ) {}

  get diagnosticsEnabled(): boolean {
    return getManagedSessionDiagnostics(this.session.authority) !== undefined;
  }

  async bindBudget(budget: TurnBudget, prompt?: string): Promise<void> {
    this.assertOwner();
    const sessionId = this.session.authority.sessionHeader.sessionKey.sessionId;
    let shared = sessionBudgets.get(this.session.authority);
    if (!shared) {
      shared = { snapshot: null };
      const diagnostics = getManagedSessionDiagnostics(this.session.authority);
      shared.snapshot = diagnostics?.getBudget() ?? null;
      let restoredModels = diagnostics !== undefined;
      const events = this.session.authority.eventsInSequenceRange(
        1,
        this.session.authority.committedSequence,
      );
      for (const event of [...events].reverse()) {
        if (event.kind !== 'model.attempt') continue;
        for (const field of ['usageRef', 'routeRef']) {
          const ref = event.payload[field] as ManagedSessionDurableRef | null;
          if (!ref || !MODEL_BUDGET_RESOURCE_KINDS.has(ref.kind)) continue;
          const saved = JSON.parse(
            (await this.session.resources.read(ref)).toString(),
          ) as {
            budget?: TurnBudgetSnapshot | null;
            models?: SessionMetrics['models'];
          };
          shared.snapshot ??= saved.budget ?? null;
          if (!diagnostics && !restoredModels && saved.models) {
            uiTelemetryService.restoreSessionModelMetrics(
              sessionId,
              saved.models,
            );
            restoredModels = true;
          }
        }
        if (shared.snapshot && restoredModels) break;
      }
      sessionBudgets.set(this.session.authority, shared);
    }
    if (prompt !== undefined && shared.snapshot?.promptId !== this.turnId) {
      if (this.operation || !this.turnId)
        throw new ManagedSessionConflictError(
          'Only a turn can begin a model budget.',
        );
      const directive = parseTurnBudgetDirective(
        extractTurnBudgetDirectiveText(prompt),
      );
      shared.snapshot = {
        sessionId,
        promptId: this.turnId,
        budget: directive?.total ?? null,
        ...(directive ? { directiveText: directive.text } : {}),
        outputTokensAtTurnStart:
          uiTelemetryService.getTotalOutputTokens(sessionId),
      };
    }
    if (shared.snapshot) budget.beginTurn(shared.snapshot);
    getManagedSessionDiagnostics(this.session.authority)?.setBudget(
      shared.snapshot,
    );
  }

  async beginMainAttempt(
    model: string,
    recoveryRef?: ManagedSessionDurableRef,
    context?: Omit<ManagedCommittedContext, 'attemptId'>,
  ): Promise<ManagedMainModelAttempt> {
    this.assertOwner();
    if (this.operation)
      throw new ManagedSessionConflictError(
        'A Hook operation cannot run the main model loop.',
      );
    const attemptId = `${this.turnId}:main:${randomUUID()}`;
    return Object.assign(
      await this.beginAttempt(
        attemptId,
        'hosted',
        {
          turnId: this.turnId,
          model,
        },
        recoveryRef,
        context ? { ...context, attemptId } : null,
      ),
      { attemptId },
    );
  }

  private async beginAttempt(
    attemptId: string,
    kind: 'hook' | 'hosted',
    route: object,
    recoveryRef?: ManagedSessionDurableRef,
    context: ManagedCommittedContext | null = null,
  ): Promise<
    (
      success: boolean,
      usage: unknown,
      finalChatRecord?: ChatRecord,
    ) => Promise<void>
  > {
    const authority = this.session.authority;
    const activation = this.session.activation;
    const budget = sessionBudgets.get(authority)?.snapshot ?? null;
    const diagnostics = getManagedSessionDiagnostics(authority);
    if (kind === 'hosted') {
      diagnostics?.setMainContext(context);
      diagnostics?.setActiveAttemptId(attemptId);
    }
    const routeRef = await this.session.resources.publish(
      `managed-${kind}-model-route`,
      Buffer.from(
        JSON.stringify({
          version: 1,
          ...route,
          budget: diagnostics ? diagnostics.getBudget() : budget,
        }),
      ),
    );
    const inputCheckpointRef = authority.latestCheckpoint?.stateRef ?? null;
    const commit = async (
      state: 'started' | 'output_committed' | 'abandoned',
      usageRef: ManagedSessionDurableRef | null,
    ) => {
      this.assertOwner();
      const commandId = managedCommandId(`${attemptId}:${state}`);
      await authority.appendExecutionEvent(
        {
          operation: 'hostedModelAttempt',
          commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest: routeRef.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          },
          payload: {
            attemptId,
            routeRef,
            inputCheckpointRef,
            state,
            usageRef,
            ...(recoveryRef ? { recoveryRef } : {}),
          },
        }),
        { class: 'harness', activation },
      );
    };
    await commit('started', null);
    let diagnosticsRef: ManagedSessionDurableRef | undefined;
    let finalOutput:
      | {
          recordBytes: Buffer;
          usageBytes: Buffer;
          usageRef: ManagedSessionDurableRef;
          contentRef: ManagedSessionDurableRef;
          executionDiagnosticsRef?: ManagedSessionDurableRef;
        }
      | undefined;
    const finish = async (
      success: boolean,
      usage: unknown,
      finalChatRecord?: ChatRecord,
    ) => {
      if (kind === 'hosted') diagnostics?.setActiveAttemptId(null);
      if (finalChatRecord && (!success || kind !== 'hosted'))
        throw new ManagedSessionConflictError(
          'Only successful main output can carry a final message.',
        );
      const usageKind = diagnostics
        ? kind === 'hosted'
          ? MANAGED_MODEL_STATISTICS_KINDS.main
          : MANAGED_MODEL_STATISTICS_KINDS.hook
        : `managed-${kind}-model-usage`;
      if (diagnostics)
        diagnosticsRef ??= await diagnostics.publish(
          usageKind,
          route,
          success ? context : null,
        );
      const legacyModels = diagnosticsRef
        ? undefined
        : structuredClone(
            uiTelemetryService.getMetricsForSession(
              authority.sessionHeader.sessionKey.sessionId,
            ).models,
          );
      if (legacyModels) {
        for (const model of Object.values(legacyModels)) {
          // Legacy managed consumers validate an exact three-key api object.
          delete model.api.totalErrorLatencyMs;
          for (const source of Object.values(model.bySource)) {
            delete source.api.totalErrorLatencyMs;
          }
        }
      }
      const usageBytes = diagnosticsRef
        ? await this.session.resources.read(diagnosticsRef)
        : Buffer.from(
            JSON.stringify({
              version: 1,
              ...route,
              attempts: usage,
              budget,
              models: legacyModels,
            }),
          );
      if (!finalChatRecord) {
        const usageRef =
          diagnosticsRef ??
          (await this.session.resources.publish(usageKind, usageBytes));
        await commit(success ? 'output_committed' : 'abandoned', usageRef);
        return;
      }
      this.assertOwner();
      const recordBytes = Buffer.from(JSON.stringify(finalChatRecord));
      if (
        finalOutput &&
        (!finalOutput.recordBytes.equals(recordBytes) ||
          !finalOutput.usageBytes.equals(usageBytes))
      )
        throw new ManagedSessionConflictError(
          'Final model output replay differs.',
        );
      finalOutput ??= {
        recordBytes,
        usageBytes,
        usageRef:
          diagnosticsRef ??
          (await this.session.resources.publish(usageKind, usageBytes)),
        contentRef: await publishManagedMessageBody(
          this.session.resources,
          recordBytes,
        ),
        executionDiagnosticsRef:
          await getManagedExecutionDiagnostics(authority)?.message(
            finalChatRecord,
          ),
      };
      const { usageRef, contentRef, executionDiagnosticsRef } = finalOutput;
      const contentDigest = createHash('sha256')
        .update(
          JSON.stringify([
            executionDiagnosticsRef
              ? 'managed-final-output/2'
              : 'managed-final-output/1',
            attemptId,
            ...[
              routeRef,
              inputCheckpointRef,
              usageRef,
              contentRef,
              ...(executionDiagnosticsRef ? [executionDiagnosticsRef] : []),
            ].map((ref) =>
              ref === null
                ? null
                : [
                    ref.resourceId,
                    ref.kind,
                    ref.schemaVersion,
                    ref.byteLength,
                    ref.digest,
                  ],
            ),
          ]),
        )
        .digest('hex');
      const commandId = managedCommandId(`${attemptId}:output_committed`);
      await authority.appendExecutionEvents(
        {
          operation: 'hostedModelAttempt',
          commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest,
        },
        (sequence) => {
          const subject = {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          };
          return [
            {
              v: 1,
              sequence,
              eventId: commandId,
              sessionKey: authority.sessionHeader.sessionKey,
              kind: 'model.attempt',
              occurredAt: Date.now(),
              subject,
              payload: {
                attemptId,
                routeRef,
                inputCheckpointRef,
                state: 'output_committed',
                usageRef,
                ...(recoveryRef ? { recoveryRef } : {}),
              },
            },
            {
              v: 1,
              sequence: sequence + 1,
              eventId: `message:${finalChatRecord.uuid}`,
              sessionKey: authority.sessionHeader.sessionKey,
              kind: 'message.committed',
              occurredAt: Date.parse(finalChatRecord.timestamp),
              subject,
              payload: {
                messageId: finalChatRecord.uuid,
                role: finalChatRecord.type,
                contentRef,
                ...(executionDiagnosticsRef
                  ? { diagnosticsRef: executionDiagnosticsRef }
                  : {}),
                parentMessageId: finalChatRecord.parentUuid,
                modelAttemptId: attemptId,
              },
            },
          ];
        },
        { class: 'harness', activation },
      );
    };
    return (success, usage, finalChatRecord) =>
      diagnostics
        ? diagnostics.serialCommit(() =>
            finish(success, usage, finalChatRecord),
          )
        : finish(success, usage, finalChatRecord);
  }

  evaluate(
    operation: ManagedHookModelOperation & {
      readonly eventName: string;
      readonly model: string;
    },
    evaluate: (
      recordUsage: (usage: unknown) => void,
    ) => Promise<HookExecutionResult>,
  ): Promise<HookExecutionResult> {
    this.assertOwner();
    const pending = this.queue.then(async () => {
      this.assertOwner();
      if (
        operation.originTurnId !== this.turnId ||
        (this.operation &&
          operation.occurrenceId !== this.operation.occurrenceId)
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook does not belong to this model activation.',
        );
      }
      const authority = this.session.authority;
      const attemptId = `${operation.operationId}:model`;
      if (
        authority
          .eventsInSequenceRange(1, authority.committedSequence)
          .some(
            (event) =>
              event.kind === 'model.attempt' &&
              event.payload['attemptId'] === attemptId,
          )
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook model attempt already exists; recovery cannot replay it.',
        );
      }
      const complete = await this.beginAttempt(attemptId, 'hook', operation);
      const usage: unknown[] = [];
      let result: HookExecutionResult | undefined;
      try {
        const run = () => evaluate((entry) => usage.push(entry));
        result = await (getManagedSessionDiagnostics(authority)?.run(
          'hook',
          run,
          { turnId: this.turnId ?? operation.originTurnId, attemptId },
        ) ?? run());
        return result;
      } finally {
        await complete(
          result?.success === true || result?.outcome === 'blocking',
          usage,
        );
      }
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async close(): Promise<void> {
    await this.queue;
    getManagedSessionDiagnostics(this.session.authority)?.setActiveAttemptId(
      null,
    );
    this.open = false;
  }

  private assertOwner(): void {
    if (!this.open || !this.isOwner()) {
      throw new ManagedSessionConflictError(
        'Prompt Hook requires the active Session model slot.',
      );
    }
  }
}

const modelOwners = new WeakMap<
  ManagedSession['authority'],
  LocalManagedHookModelScope
>();

export class ManagedHookActivationController {
  constructor(private readonly session: ManagedSession) {}

  runTurn<T>(
    turnId: string,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    return this.run(turnId, null, run);
  }

  runHookOperation<T>(
    operation: ManagedHookModelOperation,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    return this.run(operation.originTurnId, operation, run);
  }

  private async run<T>(
    turnId: string | null,
    operation: ManagedHookModelOperation | null,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    if (modelOwners.has(this.session.authority)) {
      throw new ManagedSessionConflictError('Session model slot is busy.');
    }
    const scope: LocalManagedHookModelScope = new LocalManagedHookModelScope(
      this.session,
      turnId,
      operation,
      () => modelOwners.get(this.session.authority) === scope,
    );
    modelOwners.set(this.session.authority, scope);
    let restoreActivationId: string | undefined;
    try {
      if (operation) {
        const authorization =
          await this.session.authority.harnessRunAuthorization();
        if (
          authorization.status === 'blocked' ||
          (authorization.status === 'runnable' &&
            authorization.checkpoint.continuation.phase !== 'before_model' &&
            authorization.checkpoint.continuation.phase !== 'turn_settled')
        ) {
          throw new ManagedSessionConflictError(
            'Prompt Hook cannot bypass pending Harness recovery.',
          );
        }
        // Hosted Hook release finds the restore by this ID: neither it nor
        // the Hook operation's activation owns a Runtime.
        restoreActivationId = managedHookRestoreActivationId(
          this.session.activation.activationId,
        );
        await this.session.replaceActivation({
          type: 'hook_operation',
          operationId: operation.operationId,
          occurrenceId: operation.occurrenceId,
        });
      }
      const activation = this.session.authority.currentActivation;
      if (
        activation?.phase !== 'active' ||
        activation.activationId !== this.session.activation.activationId ||
        activation.epoch !== this.session.activation.epoch
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook requires the current Session activation.',
        );
      }
      const execute = () => run(scope);
      return await (getManagedSessionDiagnostics(this.session.authority)?.run(
        operation ? 'hook' : 'main',
        execute,
        { turnId },
      ) ?? execute());
    } finally {
      await scope.close();
      try {
        if (restoreActivationId !== undefined)
          await this.session.replaceActivation(undefined, restoreActivationId);
      } finally {
        modelOwners.delete(this.session.authority);
      }
    }
  }
}
