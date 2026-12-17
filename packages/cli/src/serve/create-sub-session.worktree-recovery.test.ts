/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import { createSubSessionWorktreeRestorer } from './server/session-restore.js';
import { createRequestedSessionIdAdmission } from './session-id-admission.js';
import { INVALID_WORKTREE_ROOT_SENTINEL } from './server/worktree-root.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

const chunkFor = (promptId: string, text: string): FakeEvent =>
  ({ ...chunk(text), promptId }) as FakeEvent;

async function writeTranscript(
  service: SessionService,
  sessionId: string,
  workspaceCwd: string,
): Promise<string> {
  const transcriptPath = service.getSessionTranscriptPath(sessionId);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  const nowIso = new Date().toISOString();
  await writeFile(
    transcriptPath,
    `${[
      JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId,
        timestamp: nowIso,
        type: 'user',
        cwd: workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      }),
      JSON.stringify({
        uuid: 'p-1',
        parentUuid: 'u-1',
        sessionId,
        timestamp: nowIso,
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'caller' },
        cwd: workspaceCwd,
        version: '1.0.0',
      }),
    ].join('\n')}\n`,
    'utf8',
  );
  return transcriptPath;
}

async function worktreeFixture(options?: {
  isTrusted?: () => boolean;
  callerApprovalMode?: string;
  targetApprovalMode?: string;
  cwdSidecarInWorktree?: boolean;
  legacySidecar?: boolean;
  invalidWorktreeRoot?: boolean;
  worktreeRoot?: string;
  beforeResumeSession?: () => Promise<void>;
  mutateSidecarToWorkspaceRoot?: boolean;
  relocationError?: string;
  transcriptCwdInWorktree?: boolean;
  onWarning?: (message: string, fields?: Record<string, unknown>) => void;
}) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-recovery-')),
  );
  const workspaceCwd = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  const worktreePath = path.join(workspaceCwd, '.qwen', 'worktrees', 'task');
  await mkdir(worktreePath, { recursive: true });
  const sessionId = randomUUID();
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  await writeTranscript(
    service,
    sessionId,
    options?.transcriptCwdInWorktree ? worktreePath : workspaceCwd,
  );
  if (options?.cwdSidecarInWorktree) {
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          service.getChatsDirForArchiveState('active'),
          sessionId,
        ),
        worktreePath,
      ),
    ).toBe(true);
  }
  const sidecarPath = service.getWorktreeSessionPath(sessionId);
  const sidecar: WorktreeSession = {
    slug: 'task',
    worktreePath,
    worktreeBranch: 'worktree-task',
    originalCwd: workspaceCwd,
    ...(options?.legacySidecar ? {} : { workspaceCwd }),
    originalBranch: 'main',
    originalHeadCommit: 'a'.repeat(40),
  };
  await writeWorktreeSession(sidecarPath, sidecar);
  await createWorktreeSessionMarkerExclusive(worktreePath, sessionId);
  const sidecarJson = await readFile(sidecarPath, 'utf8');
  const execution: BridgeSessionExecutionSnapshot = {
    workspaceCwd,
    effectiveCwd: workspaceCwd,
  };
  const fake = makeFakeBridge({
    notLive: [sessionId],
    resumable: [sessionId],
    approvalModes: {
      caller: options?.callerApprovalMode ?? 'default',
      [sessionId]: options?.targetApprovalMode ?? 'default',
    },
    defaultMode: 'default',
    sessionExecution: { [sessionId]: execution },
    events: (pid) => [chunkFor(pid, 'ok'), turnComplete(pid)],
    beforeResumeSession: async () => {
      await options?.beforeResumeSession?.();
      if (options?.mutateSidecarToWorkspaceRoot) {
        await writeFile(
          sidecarPath,
          JSON.stringify({
            ...JSON.parse(sidecarJson),
            worktreePath: workspaceCwd,
          }),
          'utf8',
        );
      }
    },
  });
  fake.bridge.setSessionWorktree = vi.fn((id, worktree) => {
    expect(id).toBe(sessionId);
    if (options?.relocationError) {
      throw new Error(options.relocationError);
    }
    Object.assign(execution, { effectiveCwd: worktree.path, worktree });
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
    workspaceId: 'ws-recovery',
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
  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    getArchiveCoordinator: () => archiveCoordinator,
    boundWorkspace: workspaceCwd,
    runtimeBaseDir,
    isTrusted: options?.isTrusted ?? (() => true),
    ...(options?.onWarning ? { warn: options.onWarning } : {}),
    ...(options?.invalidWorktreeRoot
      ? { getWorktreeRoot: () => INVALID_WORKTREE_ROOT_SENTINEL }
      : options?.worktreeRoot !== undefined
        ? { getWorktreeRoot: () => options.worktreeRoot }
        : {}),
    restoreColdWorktreeSession: createSubSessionWorktreeRestorer({
      getRuntime: () => runtime,
      getArchiveCoordinator: () => archiveCoordinator,
      getAppLocals: () => ({ requestedSessionIdAdmission: admission }),
      daemonLog: undefined,
    }),
  });
  const cleanup = async () => {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  };
  const followUp = (completion: 'first-turn' | 'sent' = 'first-turn') =>
    launcher.launch({
      prompt: 'continue work',
      completion,
      sessionId,
      callerSessionId: 'caller',
    });
  return {
    root,
    workspaceCwd,
    runtimeBaseDir,
    worktreePath,
    sessionId,
    service,
    sidecarPath,
    sidecar,
    sidecarJson,
    markerPath: path.join(worktreePath, '.qwen-session'),
    execution,
    fake,
    resumeSpy,
    reserveRestore,
    launcher,
    cleanup,
    followUp,
  };
}

it('restores a cold worktree session in its workspace and checkout before dispatch', async () => {
  const fixture = await worktreeFixture();
  try {
    const result = await fixture.followUp();
    expect(result).toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
    expect(fixture.fake.prompts).toEqual([
      expect.objectContaining({
        sessionId: fixture.sessionId,
        text: 'continue work',
      }),
    ]);
    expect(fixture.resumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: fixture.sessionId,
        workspaceCwd: fixture.workspaceCwd,
        suppressWorktreeContextRestore: true,
      }),
    );
    expect(fixture.reserveRestore).toHaveBeenCalledWith(
      fixture.sessionId,
      expect.objectContaining({
        bridge: fixture.fake.bridge,
        workspaceCwd: fixture.workspaceCwd,
      }),
    );
    expect(fixture.fake.relocations).toEqual([
      expect.objectContaining({
        sessionId: fixture.sessionId,
        path: realpathSync(fixture.worktreePath),
      }),
    ]);
    expect(fixture.fake.bridge.setSessionWorktree).toHaveBeenCalledWith(
      fixture.sessionId,
      expect.objectContaining({
        slug: 'task',
        path: fixture.worktreePath,
      }),
    );
    expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
      fixture.sidecarJson,
    );
    expect(await readFile(fixture.markerPath, 'utf8')).toBe(fixture.sessionId);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a missing worktree checkout without recreating it or dispatching into the main workspace', async () => {
  const fixture = await worktreeFixture();
  try {
    await rm(fixture.worktreePath, { recursive: true, force: true });
    await expect(fixture.followUp()).rejects.toThrow(
      /worktree checkout is missing or inaccessible.*not sent to the main workspace/s,
    );
    expect(fixture.fake.prompts).toEqual([]);
    expect(fixture.fake.kills).toContain(fixture.sessionId);
    expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
      fixture.sidecarJson,
    );
    await expect(lstat(fixture.worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a worktree session whose sidecar is missing instead of falling back to the main workspace', async () => {
  const fixture = await worktreeFixture({ cwdSidecarInWorktree: true });
  try {
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
    await expect(lstat(fixture.sidecarPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a missing sidecar when recorded cwd is under the default root but worktree.root was changed', async () => {
  const fixture = await worktreeFixture({ worktreeRoot: '.trees' });
  try {
    const recordedCwd = path.join(
      fixture.workspaceCwd,
      '.qwen',
      'worktrees',
      'task',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await rm(fixture.worktreePath, { recursive: true, force: true });
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a missing sidecar when recorded cwd sits under an old custom root with a git admin entry', async () => {
  const fixture = await worktreeFixture();
  try {
    const recordedCwd = path.join(fixture.workspaceCwd, '.trees', 'task');
    const adminDir = path.join(
      fixture.workspaceCwd,
      '.git',
      'worktrees',
      'task',
    );
    await mkdir(adminDir, { recursive: true });
    await writeFile(
      path.join(adminDir, 'gitdir'),
      `${path.join(recordedCwd, '.git')}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await rm(fixture.worktreePath, { recursive: true, force: true });
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session /cd into another repository linked worktree', async () => {
  const fixture = await worktreeFixture();
  try {
    await mkdir(path.join(fixture.workspaceCwd, '.git'), {
      recursive: true,
    });
    const otherRepo = path.join(fixture.root, 'other-repo');
    const otherAdmin = path.join(otherRepo, '.git', 'worktrees', 'other-wt');
    const otherWorktree = path.join(fixture.root, 'other-wt');
    await mkdir(otherAdmin, { recursive: true });
    await mkdir(otherWorktree, { recursive: true });
    await writeFile(path.join(otherAdmin, 'commondir'), '../..\n', 'utf8');
    await writeFile(
      path.join(otherWorktree, '.git'),
      `gitdir: ${otherAdmin}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        otherWorktree,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
    expect(fixture.resumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: fixture.workspaceCwd }),
    );
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session /cd into another repository linked worktree at the default layout', async () => {
  const fixture = await worktreeFixture();
  try {
    await mkdir(path.join(fixture.workspaceCwd, '.git'), {
      recursive: true,
    });
    const otherRepo = path.join(fixture.root, 'other-repo');
    const otherAdmin = path.join(otherRepo, '.git', 'worktrees', 'other-wt');
    const otherWorktree = path.join(
      fixture.root,
      'other-clone',
      '.qwen',
      'worktrees',
      'other-wt',
    );
    await mkdir(otherAdmin, { recursive: true });
    await mkdir(otherWorktree, { recursive: true });
    await writeFile(path.join(otherAdmin, 'commondir'), '../..\n', 'utf8');
    await writeFile(
      path.join(otherWorktree, '.git'),
      `gitdir: ${otherAdmin}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        otherWorktree,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
    expect(fixture.resumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: fixture.workspaceCwd }),
    );
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session /cd into another repository linked worktree when the bound workspace is not a git repository', async () => {
  const fixture = await worktreeFixture();
  try {
    const otherRepo = path.join(fixture.root, 'other-repo');
    const otherAdmin = path.join(otherRepo, '.git', 'worktrees', 'other-wt');
    const otherWorktree = path.join(fixture.root, 'other-wt');
    await mkdir(otherAdmin, { recursive: true });
    await mkdir(otherWorktree, { recursive: true });
    await writeFile(path.join(otherAdmin, 'commondir'), '../..\n', 'utf8');
    await writeFile(
      path.join(otherWorktree, '.git'),
      `gitdir: ${otherAdmin}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        otherWorktree,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session /cd into another repository linked worktree when worktree.root is invalid', async () => {
  const fixture = await worktreeFixture({ invalidWorktreeRoot: true });
  try {
    const otherRepo = path.join(fixture.root, 'other-repo');
    const otherAdmin = path.join(otherRepo, '.git', 'worktrees', 'other-wt');
    const otherWorktree = path.join(
      fixture.root,
      'other-clone',
      '.qwen',
      'worktrees',
      'other-wt',
    );
    await mkdir(otherAdmin, { recursive: true });
    await mkdir(otherWorktree, { recursive: true });
    await writeFile(path.join(otherAdmin, 'commondir'), '../..\n', 'utf8');
    await writeFile(
      path.join(otherWorktree, '.git'),
      `gitdir: ${otherAdmin}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        otherWorktree,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
    expect(fixture.fake.prompts).toHaveLength(1);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a symlink-aliased deleted bound worktree under a changed root', async () => {
  const fixture = await worktreeFixture();
  try {
    const alias = path.join(fixture.root, 'alias');
    await symlink(fixture.workspaceCwd, alias, 'dir');
    const recordedCwd = path.join(alias, '.trees', 'task');
    const adminDir = path.join(
      fixture.workspaceCwd,
      '.git',
      'worktrees',
      'task',
    );
    await mkdir(adminDir, { recursive: true });
    await writeFile(
      path.join(adminDir, 'gitdir'),
      `${path.join(fixture.workspaceCwd, '.trees', 'task', '.git')}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses recorded cwd from the transcript head when the worktree sidecar is missing', async () => {
  const fixture = await worktreeFixture({ transcriptCwdInWorktree: true });
  try {
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses when recorded cwd evidence is unreadable', async () => {
  const fixture = await worktreeFixture();
  const readCwdSpy = vi
    .spyOn(SessionService.prototype, 'readSessionRecordedCwdIfReadable')
    .mockResolvedValue({ status: 'unreadable' });
  try {
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination session cwd could not be verified.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    readCwdSpy.mockRestore();
    await fixture.cleanup();
  }
});

it('classifies recorded cwd evidence as found, unreadable, or absent', async () => {
  const fixture = await worktreeFixture();
  try {
    const chatsDir = fixture.service.getChatsDirForArchiveState('active');
    const cwdSidecarPath = sessionCwdSidecarPath(chatsDir, fixture.sessionId);
    const transcriptPath = fixture.service.getSessionTranscriptPath(
      fixture.sessionId,
    );
    await expect(
      fixture.service.readSessionRecordedCwdIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toEqual({ status: 'found', cwd: fixture.workspaceCwd });

    await writeFile(
      transcriptPath,
      `${JSON.stringify({ sessionId: fixture.sessionId, type: 'user' })}\n`,
      'utf8',
    );
    await expect(
      fixture.service.readSessionRecordedCwdIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toEqual({ status: 'unreadable' });

    expect(writeSessionCwdSidecar(cwdSidecarPath, fixture.workspaceCwd)).toBe(
      true,
    );
    await expect(
      fixture.service.readSessionRecordedCwdIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toEqual({ status: 'found', cwd: fixture.workspaceCwd });

    await rm(transcriptPath);
    await writeFile(cwdSidecarPath, '{invalid', 'utf8');
    await expect(
      fixture.service.readSessionRecordedCwdIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toEqual({ status: 'unreadable' });

    await rm(cwdSidecarPath);
    await expect(
      fixture.service.readSessionRecordedCwdIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toEqual({ status: 'absent' });
  } finally {
    await fixture.cleanup();
  }
});

it('still refuses an ordinary cold session /cd into another worktree of the bound repository', async () => {
  const fixture = await worktreeFixture();
  try {
    const boundGitDir = path.join(fixture.workspaceCwd, '.git');
    const adminDir = path.join(boundGitDir, 'worktrees', 'other');
    const otherWorktree = path.join(fixture.workspaceCwd, '.custom', 'other');
    await mkdir(adminDir, { recursive: true });
    await mkdir(otherWorktree, { recursive: true });
    await writeFile(path.join(adminDir, 'commondir'), '../..\n', 'utf8');
    await writeFile(
      path.join(otherWorktree, '.git'),
      `gitdir: ${adminDir}\n`,
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        otherWorktree,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
  } finally {
    await fixture.cleanup();
  }
});

it('allows a cold session whose recorded cwd equals the bound workspace when worktree.root is invalid', async () => {
  const fixture = await worktreeFixture({ invalidWorktreeRoot: true });
  try {
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('fails closed when walking the recorded cwd hits an unreadable path', async () => {
  const warn = vi.fn();
  const fixture = await worktreeFixture({ onWarning: warn });
  try {
    const loop = path.join(fixture.workspaceCwd, 'loop');
    await symlink('loop', loop);
    const recordedCwd = path.join(loop, 'task');
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'sub-session recorded cwd classification failed; refusing to dispatch in the main workspace',
      expect.objectContaining({
        sessionId: fixture.sessionId,
        error: expect.any(String),
      }),
    );
  } finally {
    await fixture.cleanup();
  }
});

it('rejects a legacy sidecar that becomes invalid during restore and cleans up', async () => {
  const fixture = await worktreeFixture({
    legacySidecar: true,
    mutateSidecarToWorkspaceRoot: true,
  });
  try {
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree path is outside the allowed worktree roots\. Fix the sidecar or worktree\.root setting before retrying\. The follow-up was not sent to the main workspace\./,
    );
    expect(fixture.fake.prompts).toEqual([]);
    expect(fixture.fake.kills).toContain(fixture.sessionId);
  } finally {
    await fixture.cleanup();
  }
});

it('fails closed with cleanup when legacy worktree relocation throws', async () => {
  const fixture = await worktreeFixture({
    legacySidecar: true,
    relocationError: 'relocation exploded',
  });
  try {
    await expect(fixture.followUp()).rejects.toThrow(
      /Could not restore the destination worktree session: relocation exploded/,
    );
    expect(fixture.fake.prompts).toEqual([]);
    expect(fixture.fake.kills).toContain(fixture.sessionId);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a missing sidecar when the recorded cwd is under another repository worktree root', async () => {
  const fixture = await worktreeFixture();
  try {
    const recordedCwd = path.join(
      fixture.root,
      'sibling-repo',
      '.qwen',
      'worktrees',
      'task',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a cold worktree follow-up when worktree.root is invalid and the checkout is gone', async () => {
  const fixture = await worktreeFixture({ invalidWorktreeRoot: true });
  try {
    const recordedCwd = path.join(fixture.workspaceCwd, '.trees', 'task');
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        recordedCwd,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await rm(fixture.worktreePath, { recursive: true, force: true });
    await expect(fixture.followUp()).rejects.toThrow(
      /worktree\.root setting is invalid or unreadable.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session under /cd when worktree.root is invalid and the bound workspace is a linked worktree', async () => {
  const fixture = await worktreeFixture({ invalidWorktreeRoot: true });
  try {
    await writeFile(
      path.join(fixture.workspaceCwd, '.git'),
      'gitdir: /repo/.git/worktrees/bound\n',
      'utf8',
    );
    const subdir = path.join(fixture.workspaceCwd, 'src');
    await mkdir(subdir, { recursive: true });
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        subdir,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session in a git submodule when worktree.root is invalid', async () => {
  const fixture = await worktreeFixture({ invalidWorktreeRoot: true });
  try {
    const submodule = path.join(fixture.workspaceCwd, 'submodule');
    await mkdir(submodule, { recursive: true });
    await writeFile(
      path.join(submodule, '.git'),
      'gitdir: ../.git/modules/submodule\n',
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        submodule,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session under /cd when the bound workspace is itself a linked worktree', async () => {
  const fixture = await worktreeFixture();
  try {
    await writeFile(
      path.join(fixture.workspaceCwd, '.git'),
      'gitdir: /repo/.git/worktrees/bound\n',
      'utf8',
    );
    const subdir = path.join(fixture.workspaceCwd, 'src');
    await mkdir(subdir, { recursive: true });
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        subdir,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    const result = await fixture.followUp();
    expect(result).toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('allows an ordinary cold session whose recorded cwd is a git submodule', async () => {
  const fixture = await worktreeFixture();
  try {
    const submodule = path.join(fixture.workspaceCwd, 'submodule');
    await mkdir(submodule, { recursive: true });
    await writeFile(
      path.join(submodule, '.git'),
      'gitdir: ../.git/modules/submodule\n',
      'utf8',
    );
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          fixture.service.getChatsDirForArchiveState('active'),
          fixture.sessionId,
        ),
        submodule,
      ),
    ).toBe(true);
    await rm(fixture.sidecarPath);
    const result = await fixture.followUp();
    expect(result).toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a missing ownership marker without healing it', async () => {
  const fixture = await worktreeFixture();
  try {
    await rm(fixture.markerPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /worktree ownership marker for session .* is missing.*Reset the task.*not sent to the main workspace/s,
    );
    expect(fixture.fake.prompts).toEqual([]);
    expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
      fixture.sidecarJson,
    );
    await expect(lstat(fixture.markerPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a legacy sidecar without an ownership marker before restoring', async () => {
  const fixture = await worktreeFixture({ legacySidecar: true });
  try {
    await rm(fixture.markerPath);
    await expect(fixture.followUp()).rejects.toThrow(
      /worktree ownership marker for session .* is missing.*Reset the task.*not sent to the main workspace/s,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
    expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
      fixture.sidecarJson,
    );
    await expect(lstat(fixture.markerPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a legacy sidecar that fails containment before restoring', async () => {
  const fixture = await worktreeFixture({ legacySidecar: true });
  try {
    await writeFile(
      fixture.sidecarPath,
      JSON.stringify({
        ...JSON.parse(fixture.sidecarJson),
        worktreePath: fixture.workspaceCwd,
      }),
      'utf8',
    );
    await expect(fixture.followUp()).rejects.toThrow(
      /destination worktree path is outside the allowed worktree roots\. Fix the sidecar or worktree\.root setting before retrying\. The follow-up was not sent to the main workspace\./,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a legacy sidecar whose checkout is missing before restoring', async () => {
  const fixture = await worktreeFixture({ legacySidecar: true });
  try {
    await rm(fixture.worktreePath, { recursive: true, force: true });
    await expect(fixture.followUp()).rejects.toThrow(/ENOENT|no such file/);
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('restores a legacy sidecar that still carries its ownership marker', async () => {
  const fixture = await worktreeFixture({ legacySidecar: true });
  const repoTopSpy = vi.spyOn(GitWorktreeService.prototype, 'getRepoTopLevel');
  try {
    await expect(fixture.followUp()).resolves.toMatchObject({
      sessionId: fixture.sessionId,
      result: 'ok',
    });
    expect(fixture.fake.prompts).toHaveLength(1);
    expect(fixture.fake.relocations).toEqual([
      expect.objectContaining({
        sessionId: fixture.sessionId,
        path: realpathSync(fixture.worktreePath),
      }),
    ]);
    expect(await readFile(fixture.markerPath, 'utf8')).toBe(fixture.sessionId);
    expect(repoTopSpy).toHaveBeenCalledTimes(1);
  } finally {
    repoTopSpy.mockRestore();
    await fixture.cleanup();
  }
});

it('refuses a worktree whose ownership marker belongs to another session', async () => {
  const fixture = await worktreeFixture();
  try {
    await writeFile(fixture.markerPath, 'other-session');
    await expect(fixture.followUp()).rejects.toThrow(
      /ownership marker is invalid or belongs to another session/,
    );
    expect(fixture.fake.prompts).toEqual([]);
    expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
      fixture.sidecarJson,
    );
    expect(await readFile(fixture.markerPath, 'utf8')).toBe('other-session');
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a worktree path outside the allowed worktree roots', async () => {
  const fixture = await worktreeFixture();
  try {
    const outsidePath = path.join(fixture.workspaceCwd, 'outside-task');
    await mkdir(outsidePath, { recursive: true });
    await createWorktreeSessionMarkerExclusive(outsidePath, fixture.sessionId);
    await writeWorktreeSession(fixture.sidecarPath, {
      ...fixture.sidecar,
      worktreePath: outsidePath,
    });
    await expect(fixture.followUp()).rejects.toThrow(
      /outside the allowed worktree roots/,
    );
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a retained worktree snapshot without recreating it', async () => {
  const fixture = await worktreeFixture();
  try {
    await writeWorktreeSession(fixture.sidecarPath, {
      ...fixture.sidecar,
      worktreeRemoved: {
        archiveKey: `${fixture.sessionId}.1.1.worktree-snapshot.tar.gz`,
      },
    });
    await expect(fixture.followUp()).rejects.toThrow(
      /retained worktree snapshot.*worktree-restore/,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
    expect(await readFile(fixture.sidecarPath, 'utf8')).toContain(
      'worktreeRemoved',
    );
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a superseded worktree session and names its replacement', async () => {
  const fixture = await worktreeFixture();
  try {
    const replacementSessionId = randomUUID();
    await writeWorktreeSession(fixture.sidecarPath, {
      ...fixture.sidecar,
      supersededBy: replacementSessionId,
    });
    await expect(fixture.followUp()).rejects.toThrow(
      new RegExp(`replacement session ${replacementSessionId}`),
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses an archived worktree session with an unarchive instruction', async () => {
  const fixture = await worktreeFixture();
  try {
    const activeTranscript = fixture.service.getSessionTranscriptPath(
      fixture.sessionId,
    );
    const archivedDir = fixture.service.getChatsDirForArchiveState('archived');
    await mkdir(archivedDir, { recursive: true });
    await rename(
      activeTranscript,
      path.join(archivedDir, `${fixture.sessionId}.jsonl`),
    );
    await expect(fixture.followUp()).rejects.toThrow(
      /is archived\. Unarchive it before sending a follow-up/,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses a session present in both active and archived storage', async () => {
  const fixture = await worktreeFixture();
  try {
    const activeTranscript = fixture.service.getSessionTranscriptPath(
      fixture.sessionId,
    );
    const archivedDir = fixture.service.getChatsDirForArchiveState('archived');
    await mkdir(archivedDir, { recursive: true });
    await copyFile(
      activeTranscript,
      path.join(archivedDir, `${fixture.sessionId}.jsonl`),
    );
    await expect(fixture.followUp()).rejects.toThrow(
      /exists in both active and archived storage\. Resolve the conflict before sending a follow-up/,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('refuses an untrusted workspace before restoring', async () => {
  const fixture = await worktreeFixture({ isTrusted: () => false });
  try {
    await expect(fixture.followUp()).rejects.toThrow(
      /not trusted, so its worktree session cannot be restored/,
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.fake.prompts).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it('keeps approval-mode compatibility checks for a restored worktree target', async () => {
  const fixture = await worktreeFixture({
    callerApprovalMode: 'auto-edit',
    targetApprovalMode: 'yolo',
  });
  try {
    await expect(fixture.followUp()).rejects.toThrow(
      /Follow-up requires a compatible approval mode/,
    );
    expect(fixture.fake.prompts).toEqual([]);
    await vi.waitFor(() =>
      expect(fixture.fake.detaches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: fixture.sessionId,
            clientId: 'follow-up-1',
          }),
        ]),
      ),
    );
  } finally {
    await fixture.cleanup();
  }
});

it('refuses ambiguous worktree sidecar entries', async () => {
  const fixture = await worktreeFixture();
  try {
    const storedId = fixture.sessionId.toUpperCase();
    const sidecarsDir = path.join(fixture.root, 'sidecars');
    await mkdir(sidecarsDir, { recursive: true });
    const sidecarPath = (id: string) =>
      path.join(sidecarsDir, `${id}.worktree.json`);
    const secondWorktreePath = path.join(
      fixture.workspaceCwd,
      '.qwen',
      'worktrees',
      'other',
    );
    await writeWorktreeSession(sidecarPath(fixture.sessionId), fixture.sidecar);
    await writeWorktreeSession(sidecarPath(storedId), {
      ...fixture.sidecar,
      slug: 'other',
      worktreePath: secondWorktreePath,
    });
    const pathSpy = vi
      .spyOn(SessionService.prototype, 'getWorktreeSessionPath')
      .mockImplementation((id) => sidecarPath(id));
    const findSpy = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValue(storedId);
    const readSpy = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValue({ parentSessionId: 'caller' });
    try {
      await expect(fixture.followUp()).rejects.toThrow(
        /sidecar entries name different worktrees/,
      );
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.prompts).toEqual([]);
    } finally {
      readSpy.mockRestore();
      findSpy.mockRestore();
      pathSpy.mockRestore();
    }
  } finally {
    await fixture.cleanup();
  }
});
