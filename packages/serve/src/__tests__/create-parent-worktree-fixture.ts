/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import {
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './create-sub-session-fakes.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createSubSessionWorktreeRestorer } from '../server/session-restore.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { RestoreColdWorktreeSession } from '../sub-session-worktree-follow-up.js';

type CreateSubSessionLauncher =
  (typeof import('../create-sub-session.js'))['createSubSessionLauncher'];

const chunkFor = (promptId: string, text: string): FakeEvent =>
  ({ ...chunk(text), promptId }) as FakeEvent;

async function writeTranscript(
  transcriptPath: string,
  sessionId: string,
  cwd: string,
  format: 'legacy' | 'harness' = 'legacy',
  creationMetadata?: {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  },
): Promise<void> {
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  const now = new Date().toISOString();
  const records: Array<Record<string, unknown>> = [
    {
      uuid: 'u-1',
      parentUuid: null,
      sessionId,
      timestamp: now,
      type: 'user',
      cwd,
      version: format === 'harness' ? 'harness' : '1.0.0',
      message:
        format === 'harness'
          ? { role: 'user', content: 'parent turn' }
          : { role: 'user', parts: [{ text: 'parent turn' }] },
    },
  ];
  if (creationMetadata?.parentSessionId !== undefined) {
    records.push({
      uuid: 'sys-parent-session',
      parentUuid: null,
      sessionId,
      timestamp: now,
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId: creationMetadata.parentSessionId },
    });
  }
  if (creationMetadata?.sourceType !== undefined) {
    records.push({
      uuid: 'sys-session-source',
      parentUuid: null,
      sessionId,
      timestamp: now,
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType: creationMetadata.sourceType,
        ...(creationMetadata.sourceId !== undefined
          ? { sourceId: creationMetadata.sourceId }
          : {}),
      },
    });
  }
  await writeFile(
    transcriptPath,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

export interface ParentWorktreeFixtureOptions {
  withWorktree?: boolean;
  isTrusted?: () => boolean;
  wireRestorer?: boolean;
  supersededBy?: string;
  worktreeRemoved?: WorktreeSession['worktreeRemoved'];
  cwdSidecarInWorktree?: boolean;
  transcriptCwdInWorktree?: boolean;
  creationMetadata?: {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  };
  storage?: 'chats' | 'harness' | 'none';
  customWorktreeRoot?: boolean;
  marker?: 'valid' | 'missing' | 'foreign';
  leaveEffectiveCwdOutsideWorktree?: boolean;
  mutateSidecarDuringResume?: boolean;
  divergentRegisteredWorktree?: boolean;
  reapedParentAttached?: boolean;
  reapedParentHasActivePrompt?: boolean;
  reapedParentCurrentCwd?: string | 'workspaceCwd' | 'worktreePath';
  reapedParentResumedAs?: string | 'parentSessionId';
  createSidecarDuringResume?: boolean;
  notificationAcks?: boolean[];
  beforeNotificationAck?: (state: {
    execution: BridgeSessionExecutionSnapshot;
  }) => Promise<void> | void;
  deferRestorerAppLocals?: boolean;
  getWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
  restoreColdWorktreeSession?: RestoreColdWorktreeSession;
}

export async function createParentWorktreeFixture(
  createSubSessionLauncher: CreateSubSessionLauncher,
  options?: ParentWorktreeFixtureOptions,
) {
  const withWorktree = options?.withWorktree ?? true;
  const wireRestorer = options?.wireRestorer ?? true;
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-parent-wt-')),
  );
  const workspaceCwd = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  const customWorktreeRoot = options?.customWorktreeRoot
    ? 'custom-worktrees'
    : undefined;
  const worktreePath = customWorktreeRoot
    ? path.join(workspaceCwd, customWorktreeRoot, 'parent')
    : path.join(workspaceCwd, '.qwen', 'worktrees', 'parent');
  await mkdir(workspaceCwd, { recursive: true });
  if (customWorktreeRoot) {
    const qwenHome = path.join(root, 'qwen-home');
    await mkdir(qwenHome, { recursive: true });
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ worktree: { root: customWorktreeRoot } }),
      'utf8',
    );
  }
  if (withWorktree) {
    await mkdir(worktreePath, { recursive: true });
  }
  const parentSessionId = randomUUID();
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  if (options?.storage === 'harness') {
    await writeTranscript(
      path.join(service.getHarnessProjectDir(), `${parentSessionId}.jsonl`),
      parentSessionId,
      options.transcriptCwdInWorktree ? worktreePath : workspaceCwd,
      'harness',
      options?.creationMetadata,
    );
  } else if (options?.storage !== 'none') {
    await writeTranscript(
      service.getSessionTranscriptPath(parentSessionId),
      parentSessionId,
      withWorktree && options?.transcriptCwdInWorktree
        ? worktreePath
        : workspaceCwd,
      'legacy',
      options?.creationMetadata,
    );
  }
  if (options?.cwdSidecarInWorktree) {
    const wrote = writeSessionCwdSidecar(
      sessionCwdSidecarPath(
        service.getChatsDirForArchiveState('active'),
        parentSessionId,
      ),
      worktreePath,
    );
    if (!wrote) throw new Error('failed to write session cwd sidecar');
  }
  const sidecarPath = service.getWorktreeSessionPath(parentSessionId);
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  let sidecarJson = '';
  if (withWorktree) {
    const marker = options?.marker ?? 'valid';
    if (marker === 'valid') {
      await createWorktreeSessionMarkerExclusive(worktreePath, parentSessionId);
    } else if (marker === 'foreign') {
      await createWorktreeSessionMarkerExclusive(worktreePath, randomUUID());
    }
    if (options?.storage !== 'harness') {
      const sidecar: WorktreeSession = {
        slug: 'parent',
        worktreePath,
        worktreeBranch: 'worktree-parent',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'a'.repeat(40),
        ...(options?.supersededBy !== undefined
          ? { supersededBy: options.supersededBy }
          : {}),
        ...(options?.worktreeRemoved !== undefined
          ? { worktreeRemoved: options.worktreeRemoved }
          : {}),
      };
      await writeWorktreeSession(sidecarPath, sidecar);
      sidecarJson = await readFile(sidecarPath, 'utf8');
    }
  }

  const execution: BridgeSessionExecutionSnapshot = {
    workspaceCwd,
    effectiveCwd: workspaceCwd,
  };
  let releaseChildTurn: (() => void) | undefined;
  const childTurnReleased = new Promise<void>((resolve) => {
    releaseChildTurn = resolve;
  });

  let divergentWorktreePath: string | undefined;
  if (options?.divergentRegisteredWorktree) {
    divergentWorktreePath = path.join(root, 'divergent-wt');
    await mkdir(divergentWorktreePath, { recursive: true });
  }
  const reapedParentCurrentCwd =
    options?.reapedParentCurrentCwd === 'workspaceCwd'
      ? workspaceCwd
      : options?.reapedParentCurrentCwd === 'worktreePath'
        ? worktreePath
        : options?.reapedParentCurrentCwd;

  const fake = makeFakeBridge({
    reapedParentSessionId: parentSessionId,
    reapedParentAttached: options?.reapedParentAttached,
    reapedParentHasActivePrompt: options?.reapedParentHasActivePrompt,
    reapedParentCurrentCwd,
    reapedParentResumedAs:
      options?.reapedParentResumedAs === 'parentSessionId'
        ? parentSessionId
        : options?.reapedParentResumedAs,
    notificationAcks: options?.notificationAcks,
    beforeNotificationAck: options?.beforeNotificationAck
      ? async () => {
          await options.beforeNotificationAck?.({ execution });
        }
      : undefined,
    defaultMode: 'default',
    sessionExecution: { [parentSessionId]: execution },
    events: (pid) => [chunkFor(pid, 'child done'), turnComplete(pid)],
    beforeResumeSession: async () => {
      if (options?.mutateSidecarDuringResume && withWorktree) {
        await writeFile(
          sidecarPath,
          JSON.stringify({
            ...JSON.parse(sidecarJson),
            worktreeBranch: 'worktree-mutated',
          }),
          'utf8',
        );
      }
      if (options?.createSidecarDuringResume) {
        await writeWorktreeSession(sidecarPath, {
          slug: 'parent',
          worktreePath,
          worktreeBranch: 'worktree-parent',
          originalCwd: workspaceCwd,
          workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: 'a'.repeat(40),
        });
      }
    },
  });

  // Gate the child's event stream so the parent is guaranteed to be reaped
  // before the child settles (matching the real idle-reap timeline).
  const baseSubscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
  fake.bridge.subscribeEvents = async function* (sessionId, subscribeOpts) {
    if (sessionId !== parentSessionId) {
      await childTurnReleased;
    }
    yield* baseSubscribe(sessionId, subscribeOpts);
  };

  fake.bridge.setSessionWorktree = vi.fn((id, worktree) => {
    if (id.toLowerCase() !== parentSessionId.toLowerCase()) return;
    const registeredPath = divergentWorktreePath ?? worktree.path;
    execution.worktree = { ...worktree, path: registeredPath };
    if (!options?.leaveEffectiveCwdOutsideWorktree) {
      execution.effectiveCwd = registeredPath;
    }
  });

  const resumeSpy = vi.spyOn(fake.bridge, 'resumeSession');
  const archiveCoordinator = new SessionArchiveCoordinator();
  const admission = createRequestedSessionIdAdmission({
    archiveCoordinator,
    getBridges: () => [fake.bridge],
    getPersistenceTargets: () => [{ workspaceCwd, runtimeBaseDir }],
  });
  const reserveRestore = vi.spyOn(admission, 'reserveRestore');
  const runtime = {
    workspaceId: 'ws-parent-wt',
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    env: {
      effectiveEnv: {
        ...process.env,
        QWEN_HOME: path.join(root, 'qwen-home'),
      },
    },
    bridge: fake.bridge,
    generationGuard: { assertOpen: vi.fn() },
  } as unknown as WorkspaceRuntime;

  let restorerAppLocals:
    | { requestedSessionIdAdmission: typeof admission }
    | undefined = options?.deferRestorerAppLocals
    ? undefined
    : { requestedSessionIdAdmission: admission };
  const restorer = createSubSessionWorktreeRestorer({
    getRuntime: () => runtime,
    getArchiveCoordinator: () => archiveCoordinator,
    getAppLocals: () => restorerAppLocals,
    daemonLog: undefined,
  });
  const publishRestorerAppLocals = () => {
    restorerAppLocals = { requestedSessionIdAdmission: admission };
  };

  const resolveWorktreeRoot =
    options?.getWorktreeRoot ??
    (customWorktreeRoot ? () => customWorktreeRoot : undefined);
  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    getArchiveCoordinator: () => archiveCoordinator,
    boundWorkspace: workspaceCwd,
    workspaceId: 'ws-parent-wt',
    runtimeBaseDir,
    notifySentCompletion: true,
    isTrusted: options?.isTrusted ?? (() => true),
    ...(resolveWorktreeRoot ? { getWorktreeRoot: resolveWorktreeRoot } : {}),
    ...(options?.restoreColdWorktreeSession
      ? { restoreColdWorktreeSession: options.restoreColdWorktreeSession }
      : wireRestorer
        ? { restoreColdWorktreeSession: restorer }
        : {}),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const cleanup = async () => {
    releaseChildTurn?.();
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  };

  return {
    root,
    workspaceCwd,
    runtimeBaseDir,
    worktreePath,
    parentSessionId,
    service,
    sidecarPath,
    sidecarJson,
    markerPath,
    divergentWorktreePath,
    execution,
    fake,
    resumeSpy,
    archiveCoordinator,
    admission,
    reserveRestore,
    runtime,
    restorer,
    publishRestorerAppLocals,
    launcher,
    releaseChildTurn: () => releaseChildTurn?.(),
    cleanup,
  };
}
