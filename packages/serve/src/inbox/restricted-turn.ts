/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type {
  RestrictedTurnFailureCode,
  RestrictedTurnParams,
  TurnModelOverride,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { RESTRICTED_TURN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { z } from 'zod';
import { isTurnResultRecordPayload } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { createPromptLedgerSink } from '../prompt-terminal-ledger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { RestrictedInheritedModel } from './restricted-thread.js';

const uuid = z.uuidv4().lowercase();
const ceilingSchema = z.enum(['deny-all-tools', 'read-only-workspace']);
export type RestrictedTurnCeiling = z.infer<typeof ceilingSchema>;

const intent = z.strictObject({
  workspaceId: z.string().min(1).max(512),
  key: uuid,
  caseId: uuid,
  decisionId: uuid,
  sessionId: uuid,
  action: z.enum(['dispatch_playbook', 'resume_session']),
  ceiling: ceilingSchema.optional(),
});
const failureCodeSchema = z.enum([
  'config_invalid',
  'quota',
  'rate_limit',
  'service_unavailable',
  'context_incompatible',
]);
const reply = z.strictObject({
  sessionId: uuid,
  promptId: uuid,
  turnId: z.string().min(1).max(512).optional(),
  terminal: z.enum(['completed', 'cancelled', 'error']),
  failureCode: failureCodeSchema.optional(),
  sideEffectFree: z.boolean().optional(),
});

export class RestrictedTurnSideEffectFreeFailureError extends Error {
  constructor(readonly failureCode: RestrictedTurnFailureCode) {
    super(`Restricted turn failed before delivery (${failureCode})`);
    this.name = 'RestrictedTurnSideEffectFreeFailureError';
  }
}

export function isRestrictedTurnSideEffectFreeFailureError(
  error: unknown,
): error is RestrictedTurnSideEffectFreeFailureError {
  return error instanceof RestrictedTurnSideEffectFreeFailureError;
}
const record = intent.extend({
  receiptId: uuid,
  storage: z.hash('sha256'),
  promptId: uuid,
  turnId: reply.shape.turnId,
  terminal: reply.shape.terminal.optional(),
});
function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Restricted turn unavailable');
}

export function createInboxRestrictedTurns(
  registry: Pick<
    WorkspaceRegistry,
    'getByWorkspaceId' | 'resolveLiveSessionOwner'
  >,
  stateDir: string,
) {
  const dir = join(stateDir, 'restricted-turns');
  function storage(rt: WorkspaceRuntime) {
    check(
      rt.trusted &&
        rt.sessionRuntimeBaseDir &&
        !isInternalWorkspaceRuntime(rt) &&
        !rt.routeFileSystemFactory.sshWorkspace,
    );
    rt.generationGuard?.assertOpen();
    return digest(rt.workspaceCwd, rt.sessionRuntimeBaseDir);
  }
  function checkDirectory() {
    const st = lstatSync(dir);
    check(st.isDirectory() && !(st.mode & 0o077));
  }
  function lookup(workspaceId: string, key: string) {
    try {
      const rt = registry.getByWorkspaceId(workspaceId);
      if (!rt || rt.workspaceId !== workspaceId) return;
      checkDirectory();
      const path = join(dir, digest(workspaceId, key));
      const file = lstatSync(path);
      check(file.isFile() && !(file.mode & 0o077) && file.size <= 8192);
      const parsed = record.parse(JSON.parse(readFileSync(path, 'utf8')));
      const row = {
        ...parsed,
        ceiling: parsed.ceiling ?? ('deny-all-tools' as const),
      };
      if (
        row.key === key &&
        row.workspaceId === workspaceId &&
        row.storage === storage(rt)
      )
        return row;
    } catch {
      return undefined;
    }
    return undefined;
  }
  return {
    lookup,
    completedTurn(workspaceId: string, key: string) {
      const row = lookup(workspaceId, key);
      if (row?.terminal === 'completed' && row.turnId?.trim())
        return { ...row, turnId: row.turnId, terminal: row.terminal };
      return undefined;
    },
    failedTurn(workspaceId: string, key: string) {
      const row = lookup(workspaceId, key);
      if (
        (row?.terminal === 'error' || row?.terminal === 'cancelled') &&
        row.promptId?.trim()
      )
        return { ...row, terminal: row.terminal };
      return undefined;
    },
    assertLedgerTurnIds(
      sessionId: string,
      completedTurns: ReadonlyMap<string, string>,
      notDeliveredPrompts?: ReadonlyMap<string, 'error' | 'cancelled'>,
    ) {
      let names: string[];
      try {
        checkDirectory();
        names = readdirSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        const path = join(dir, name);
        const file = lstatSync(path);
        check(file.isFile() && !(file.mode & 0o077) && file.size <= 8192);
        let row: z.infer<typeof record>;
        try {
          row = record.parse(JSON.parse(readFileSync(path, 'utf8')));
        } catch {
          throw new Error('Restricted turn unavailable');
        }
        if (row.sessionId !== sessionId) continue;
        if (row.terminal === undefined && row.turnId === undefined) continue;
        if (
          (row.terminal === 'error' || row.terminal === 'cancelled') &&
          row.turnId === undefined &&
          notDeliveredPrompts?.get(row.promptId) === row.terminal
        )
          continue;
        check(
          row.terminal === 'completed' &&
            typeof row.turnId === 'string' &&
            row.turnId.length > 0 &&
            completedTurns.get(row.turnId) === row.promptId,
        );
      }
    },
    async run(
      input: z.infer<typeof intent>,
      text: string,
      runtime: WorkspaceRuntime,
      connection: Pick<ClientSideConnection, 'extMethod'>,
      assertCurrent: () => void,
      turnOptions?: {
        modelOverride?: TurnModelOverride;
        modelRoute?: RestrictedInheritedModel;
        allowSideEffectFreeRetry?: boolean;
      },
    ) {
      const parsed = intent.parse(input);
      const resolvedCeiling: RestrictedTurnCeiling =
        parsed.ceiling ?? 'deny-all-tools';
      const claim = {
        ...parsed,
        ceiling: resolvedCeiling,
        storage: storage(runtime),
        receiptId: randomUUID(),
        promptId: randomUUID(),
      };
      const { workspaceId, sessionId, key, promptId } = claim;
      const { workspaceCwd: cwd, sessionRuntimeBaseDir: runtimeBaseDir } =
        runtime;
      function guard() {
        const owner = registry.resolveLiveSessionOwner(sessionId);
        check(
          owner.kind === 'found' &&
            owner.runtime === runtime &&
            runtime.workspaceId === workspaceId &&
            registry.getByWorkspaceId(workspaceId) === runtime &&
            storage(runtime) === claim.storage,
        );
      }
      guard();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      checkDirectory();
      sync(stateDir);
      const path = join(dir, digest(workspaceId, key));
      const options = { flag: 'wx', mode: 0o600, flush: true };
      writeFileSync(path, JSON.stringify(claim), options);
      sync(dir);
      const sink = createPromptLedgerSink(cwd, runtimeBaseDir);
      const ledger =
        createWorkspaceRuntimeSessionService(runtime).getPromptLedgerPath(
          sessionId,
        );
      assertCurrent();
      guard();
      sink.appendSync(sessionId, {
        v: 1,
        promptId,
        state: 'in_flight',
        at: Date.now(),
      });
      const result = reply.parse(
        await connection.extMethod(RESTRICTED_TURN_METHOD, {
          sessionId,
          promptId,
          cwd,
          runtimeBaseDir,
          text,
          ceiling: resolvedCeiling,
          ...(turnOptions?.modelRoute && turnOptions.modelOverride
            ? {
                modelRoute: {
                  ...turnOptions.modelRoute,
                  modelServiceId: turnOptions.modelOverride.modelServiceId,
                },
              }
            : {}),
          ...(turnOptions?.modelOverride !== undefined
            ? { modelOverride: turnOptions.modelOverride }
            : {}),
        } satisfies RestrictedTurnParams),
      );
      guard();
      const { terminal, turnId } = result;
      check(
        result.sessionId === sessionId &&
          result.promptId === promptId &&
          (terminal !== 'completed' || turnId?.trim()),
      );
      // Non-delivery determines transcript membership. Only a classified
      // failure with explicit retry permission can also release the claim.
      const notDelivered =
        terminal !== 'completed' &&
        turnId === undefined &&
        result.sideEffectFree === true;
      if (terminal === 'completed') {
        const reader = new SessionTranscriptReader(
          cwd,
          undefined,
          runtimeBaseDir,
        );
        const { records } = await reader.readPage(sessionId, {
          direction: 'backward',
          limit: 16,
        });
        const settled = records.findLast(
          (r) => r.type === 'system' && r.subtype === 'turn_result',
        );
        check(
          settled?.sessionId === sessionId &&
            settled.cwd === cwd &&
            settled.promptId === turnId &&
            isTurnResultRecordPayload(settled.systemPayload) &&
            settled.systemPayload.promptId === promptId &&
            settled.systemPayload.state === 'completed' &&
            settled.systemPayload.stopReason === 'end_turn',
        );
        guard();
      }
      sink.appendSync(sessionId, {
        v: 1,
        promptId,
        turnId,
        terminal,
        ...(notDelivered ? { code: 'inbox_not_delivered' } : {}),
        at: Date.now(),
      });
      sync(ledger);
      sync(dirname(ledger));
      if (
        notDelivered &&
        terminal === 'error' &&
        result.failureCode !== undefined &&
        turnOptions?.allowSideEffectFreeRetry === true
      ) {
        unlinkSync(path);
        sync(dir);
        throw new RestrictedTurnSideEffectFreeFailureError(result.failureCode);
      }
      const row = { ...claim, terminal, turnId };
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(row), options);
      renameSync(tmp, path);
      sync(dir);
      return row;
    },
  };
}
