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
import {
  isRestrictedNotDeliveredError,
  RestrictedNotDeliveredError,
} from './restricted-delivery.js';
import { matchesInboxIsolation } from './session-lifecycle.js';

type Admission = NonNullable<InboxExecutionDeps['restricted']>;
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
}: Options): Admission & {
  boundSource(
    runtime: WorkspaceRuntime,
    key: string,
    caseId: string,
    sessionId: string,
  ): string;
} {
  const dir = join(stateDir, 'restricted-admission');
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
    supports(workspaceId, action, sessionId, options) {
      return (
        action === 'create_session' &&
        sessionId === undefined &&
        !!createThread &&
        !!current(workspaceId) &&
        (!supportsCreate || supportsCreate(workspaceId, options))
      );
    },
    async lookup(workspaceId, key) {
      const rt = current(workspaceId);
      const row = rt && load(rt, key);
      return row?.id ? proof(row) : undefined;
    },
    async admit(op) {
      const { workspaceId, sessionId, key, assertCurrent } = op;
      const runtime = current(workspaceId);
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
