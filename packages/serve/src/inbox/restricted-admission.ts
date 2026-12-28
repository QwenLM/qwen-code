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
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { TurnModelOverride } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { z } from 'zod';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { InboxExecutionDeps } from './case-execution.js';
import { RESTRICTED_READONLY_PLAYBOOK_ID } from './readonly-diagnosis.js';
import {
  isRestrictedNotDeliveredError,
  RestrictedNotDeliveredError,
} from './restricted-delivery.js';
import {
  createInboxRestrictedTurns,
  type RestrictedTurnCeiling,
} from './restricted-turn.js';
import { matchesInboxIsolation } from './session-lifecycle.js';

type Admission = NonNullable<InboxExecutionDeps['restricted']>;
type RestrictedTurnRunRow = Awaited<
  ReturnType<ReturnType<typeof createInboxRestrictedTurns>['run']>
>;
type RestrictedTurnLookupRow = NonNullable<
  ReturnType<ReturnType<typeof createInboxRestrictedTurns>['completedTurn']>
>;
type RestrictedTurnFailedRow = NonNullable<
  ReturnType<ReturnType<typeof createInboxRestrictedTurns>['failedTurn']>
>;
interface Options {
  registry: Pick<
    WorkspaceRegistry,
    'getByWorkspaceId' | 'resolveLiveSessionOwner'
  >;
  stateDir: string;
  supportsCreate?: (
    workspaceId: string,
    options?: { reserved?: boolean },
  ) => boolean;
  /** Trusted create-only primitive, never spawnOrAttach. Must reserve globally,
   * suppress workspace activation and recheck at any deferred commit. */
  createThread?: (request: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    sourceType: 'inbox-agent';
    sourceId: string;
    assertCurrent: () => void;
  }) => Promise<{ sessionId: string; attached: false }>;
  supportsReadOnlyDispatch?: (
    workspaceId: string,
    sessionId: string,
  ) => boolean;
  dispatchReadOnly?: (
    input: {
      workspaceId: string;
      sessionId: string;
      key: string;
      caseId: string;
      decisionId: string;
      action: 'dispatch_playbook';
    },
    prompt: string,
    assertCurrent: () => void,
    options?: {
      modelOverride?: TurnModelOverride;
      allowSideEffectFreeRetry?: boolean;
    },
  ) => Promise<RestrictedTurnRunRow>;
  lookupReadOnly?: (
    workspaceId: string,
    key: string,
  ) => RestrictedTurnLookupRow | undefined;
  lookupReadOnlyFailure?: (
    workspaceId: string,
    key: string,
  ) => RestrictedTurnFailedRow | undefined;
}

const uuid = z.uuidv4().lowercase();
const record = z.strictObject({
  workspaceId: z.string().min(1),
  storage: z.hash('sha256'),
  key: uuid,
  sessionId: uuid,
  request: z.hash('sha256'),
  caseId: uuid.optional(),
  id: uuid.optional(),
});
function digest(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Restricted Inbox admission unavailable');
}
function syncDirectory(dir: string) {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createInboxRestrictedAdmission({
  registry,
  stateDir,
  supportsCreate,
  createThread,
  supportsReadOnlyDispatch,
  dispatchReadOnly,
  lookupReadOnly,
  lookupReadOnlyFailure,
}: Options): Admission & {
  boundSource(
    runtime: WorkspaceRuntime,
    key: string,
    caseId: string,
    sessionId: string,
  ): string;
} {
  const dir = join(stateDir, 'restricted-admission');
  const fallbackTurns = createInboxRestrictedTurns(registry, stateDir);
  function current(workspaceId: string) {
    const rt = registry.getByWorkspaceId(workspaceId);
    if (
      rt?.trusted === true &&
      rt.workspaceId === workspaceId &&
      rt.sessionRuntimeBaseDir &&
      !isInternalWorkspaceRuntime(rt) &&
      !rt.routeFileSystemFactory.sshWorkspace &&
      !rt.generationGuard?.closed
    )
      return rt;
    return undefined;
  }
  function storage(rt: WorkspaceRuntime) {
    return digest(rt.workspaceCwd, rt.sessionRuntimeBaseDir);
  }
  function load(rt: WorkspaceRuntime, key: string) {
    const path = join(dir, uuid.parse(key));
    try {
      const directory = lstatSync(dir);
      check(directory.isDirectory() && !(directory.mode & 0o077));
      const file = lstatSync(path);
      check(file.isFile() && !(file.mode & 0o077));
      const row = record.parse(JSON.parse(readFileSync(path, 'utf8')));
      check(row.key === key);
      if (row.workspaceId === rt.workspaceId && row.storage === storage(rt))
        return row;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return undefined;
  }
  function proof(row: z.infer<typeof record>) {
    const { workspaceId, sessionId, id, key } = row;
    check(id);
    return {
      workspaceId,
      sessionId,
      id,
      key,
      action: 'create_session' as const,
      durable: true as const,
    };
  }
  function toReadOnlyProof(
    workspaceId: string,
    key: string,
    row: RestrictedTurnRunRow | RestrictedTurnLookupRow | undefined,
  ):
    | {
        workspaceId: string;
        sessionId: string;
        id: string;
        key: string;
        turnId: string;
        promptId: string;
        ceiling: RestrictedTurnCeiling;
        caseId: string;
        decisionId: string;
        action: 'dispatch_playbook';
        durable: true;
      }
    | undefined {
    if (
      !row ||
      row.workspaceId !== workspaceId ||
      row.key !== key ||
      row.action !== 'dispatch_playbook' ||
      row.ceiling !== 'read-only-workspace' ||
      row.terminal !== 'completed' ||
      !row.turnId?.trim() ||
      !row.promptId?.trim() ||
      row.promptId === row.turnId ||
      !row.receiptId?.trim() ||
      !row.sessionId?.trim()
    ) {
      return undefined;
    }
    return {
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      id: row.receiptId,
      key: row.key,
      turnId: row.turnId,
      promptId: row.promptId,
      ceiling: row.ceiling,
      caseId: row.caseId,
      decisionId: row.decisionId,
      action: 'dispatch_playbook',
      durable: true,
    };
  }
  function toReadOnlyFailureProof(
    workspaceId: string,
    key: string,
    row: RestrictedTurnFailedRow | undefined,
  ):
    | {
        workspaceId: string;
        sessionId: string;
        id: string;
        key: string;
        promptId: string;
        ceiling: RestrictedTurnCeiling;
        caseId: string;
        decisionId: string;
        action: 'dispatch_playbook';
        terminal: 'error' | 'cancelled';
        durable: true;
      }
    | undefined {
    if (
      !row ||
      row.workspaceId !== workspaceId ||
      row.key !== key ||
      row.action !== 'dispatch_playbook' ||
      row.ceiling !== 'read-only-workspace' ||
      (row.terminal !== 'error' && row.terminal !== 'cancelled') ||
      !row.promptId?.trim() ||
      !row.receiptId?.trim() ||
      !row.sessionId?.trim() ||
      (row.turnId && row.turnId === row.promptId)
    ) {
      return undefined;
    }
    return {
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      id: row.receiptId,
      key: row.key,
      promptId: row.promptId,
      ceiling: row.ceiling,
      caseId: row.caseId,
      decisionId: row.decisionId,
      action: 'dispatch_playbook',
      terminal: row.terminal,
      durable: true,
    };
  }
  return {
    boundSource(runtime, key, caseId, sessionId) {
      const row = load(runtime, key);
      check(
        current(runtime.workspaceId) === runtime &&
          row?.id &&
          row.caseId === caseId &&
          row.sessionId === sessionId,
      );
      return row.id;
    },
    supports(workspaceId, action, sessionId, playbookIdOrOptions) {
      const rt = current(workspaceId);
      if (!rt) return false;
      if (action === 'create_session') {
        const reserved =
          typeof playbookIdOrOptions === 'object'
            ? playbookIdOrOptions
            : undefined;
        return (
          sessionId === undefined &&
          !!createThread &&
          (!supportsCreate || supportsCreate(workspaceId, reserved))
        );
      }
      if (action === 'dispatch_playbook') {
        const playbookId =
          typeof playbookIdOrOptions === 'string'
            ? playbookIdOrOptions
            : undefined;
        if (
          playbookId !== RESTRICTED_READONLY_PLAYBOOK_ID ||
          !sessionId ||
          !dispatchReadOnly ||
          !supportsReadOnlyDispatch
        ) {
          return false;
        }
        const owner = registry.resolveLiveSessionOwner(sessionId);
        if (owner.kind !== 'found' || owner.runtime !== rt) return false;
        return supportsReadOnlyDispatch(workspaceId, sessionId);
      }
      return false;
    },
    async lookup(workspaceId, key) {
      const rt = current(workspaceId);
      if (!rt) return undefined;
      const row = load(rt, key);
      if (row) return row.id ? proof(row) : undefined;
      const turnRow = (lookupReadOnly ?? fallbackTurns.completedTurn)(
        workspaceId,
        key,
      );
      return toReadOnlyProof(workspaceId, key, turnRow);
    },
    async failure(workspaceId, key) {
      const rt = current(workspaceId);
      if (!rt) return undefined;
      if (load(rt, key)) return undefined;
      const failedRow = (lookupReadOnlyFailure ?? fallbackTurns.failedTurn)(
        workspaceId,
        key,
      );
      return toReadOnlyFailureProof(workspaceId, key, failedRow);
    },
    async admit(op) {
      const { workspaceId, sessionId, key, assertCurrent } = op;
      const runtime = current(workspaceId);
      if (op.action === 'dispatch_playbook') {
        check(
          dispatchReadOnly &&
            supportsReadOnlyDispatch &&
            runtime &&
            op.playbookId === RESTRICTED_READONLY_PLAYBOOK_ID &&
            typeof op.prompt === 'string' &&
            op.prompt.trim().length > 0 &&
            uuid.safeParse(key).success &&
            uuid.safeParse(sessionId).success &&
            uuid.safeParse(op.caseId).success &&
            uuid.safeParse(op.decisionId).success,
        );
        const owner = registry.resolveLiveSessionOwner(sessionId);
        check(owner.kind === 'found' && owner.runtime === runtime);
        check(supportsReadOnlyDispatch(workspaceId, sessionId));
        const expectedStorage = storage(runtime);
        const assertAuthorized = () => {
          const cur = current(workspaceId);
          const curOwner = registry.resolveLiveSessionOwner(sessionId);
          check(
            cur === runtime &&
              storage(cur) === expectedStorage &&
              curOwner.kind === 'found' &&
              curOwner.runtime === runtime &&
              supportsReadOnlyDispatch(workspaceId, sessionId),
          );
          runtime.generationGuard?.assertOpen();
        };
        const guard = () => {
          assertAuthorized();
          assertCurrent();
        };
        guard();
        const completed = await dispatchReadOnly(
          {
            workspaceId,
            sessionId,
            key,
            caseId: op.caseId,
            decisionId: op.decisionId,
            action: 'dispatch_playbook',
          },
          op.prompt,
          guard,
          op.modelOverride !== undefined ||
            op.allowSideEffectFreeRetry !== undefined
            ? {
                ...(op.modelOverride !== undefined
                  ? { modelOverride: op.modelOverride }
                  : {}),
                ...(op.allowSideEffectFreeRetry !== undefined
                  ? { allowSideEffectFreeRetry: op.allowSideEffectFreeRetry }
                  : {}),
              }
            : undefined,
        );
        assertAuthorized();
        const verified = toReadOnlyProof(workspaceId, key, completed);
        check(verified && verified.sessionId === sessionId);
        return verified;
      }
      check(
        createThread &&
          runtime &&
          op.action === 'create_session' &&
          op.runtime === runtime &&
          op.cwd === runtime.workspaceCwd &&
          op.sessionScope === 'thread' &&
          op.worktree === undefined &&
          op.modelServiceId === undefined,
      );
      const claim = record.parse({
        workspaceId,
        sessionId,
        key,
        storage: storage(runtime),
        caseId: op.caseId,
        request: digest(op.caseId, op.decisionId, op.head, op.prNumber),
      });
      const existing = load(runtime, key);
      if (existing) {
        check(
          existing.sessionId === sessionId &&
            existing.request === claim.request,
        );
        return proof(existing);
      }
      check(!supportsCreate || supportsCreate(workspaceId));
      const guard = (options?: { reserved?: boolean }) => {
        check(
          current(workspaceId) === runtime &&
            storage(runtime) === claim.storage,
        );
        runtime.generationGuard?.assertOpen();
        (assertCurrent as (options?: { reserved?: boolean }) => void)(options);
      };
      check(
        registry.resolveLiveSessionOwner(sessionId).kind === 'not_found' &&
          !runtime.bridge.hasSessionOrPendingRegistration(sessionId),
      );
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      check(stat.isDirectory() && !(stat.mode & 0o077));
      syncDirectory(stateDir);
      const path = join(dir, key);
      const options = { flag: 'wx', mode: 0o600, flush: true };
      writeFileSync(path, JSON.stringify(claim), options);
      syncDirectory(dir);
      const sourceId = randomUUID();
      let created: Awaited<ReturnType<typeof createThread>>;
      try {
        guard();
      } catch (error) {
        unlinkSync(path);
        syncDirectory(dir);
        throw isRestrictedNotDeliveredError(error)
          ? error
          : new RestrictedNotDeliveredError(error);
      }
      try {
        created = await createThread({
          runtime,
          sessionId,
          sourceType: 'inbox-agent',
          sourceId,
          assertCurrent: () => guard({ reserved: true }),
        });
      } catch (error) {
        if (isRestrictedNotDeliveredError(error)) {
          unlinkSync(path);
          syncDirectory(dir);
        }
        throw error;
      }
      check(created.sessionId === sessionId && created.attached === false);
      const metadata = await runWithWorkspaceRuntimeStorage(runtime, () =>
        createWorkspaceRuntimeSessionService(
          runtime,
        ).readCreationMetadataIfReadable(sessionId, 'active'),
      );
      check(
        metadata?.sourceType === 'inbox-agent' &&
          metadata.sourceId === sourceId &&
          !metadata.parentSessionId &&
          (await matchesInboxIsolation(runtime, sessionId)),
      );
      const owner = registry.resolveLiveSessionOwner(sessionId);
      check(
        owner.kind === 'found' &&
          owner.runtime === runtime &&
          current(workspaceId) === runtime &&
          storage(runtime) === claim.storage,
      );
      const accepted = { ...claim, id: sourceId };
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(accepted), options);
      renameSync(tmp, path);
      syncDirectory(dir);
      return proof(accepted);
    },
  };
}
