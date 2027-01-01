/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionMoveError, SessionService } from './sessionService.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-4466554400aa';

describe('SessionService worktree relocations', () => {
  let root: string;
  let sourceRoot: string;
  let targetRoot: string;
  let runtimeBaseDir: string;
  let source: SessionService;
  let target: SessionService;

  const record = (
    type: ChatRecord['type'],
    uuid: string,
    parentUuid: string | null,
  ) =>
    ({
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type,
      cwd: sourceRoot,
      version: '1.0.0',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    }) as unknown as ChatRecord;

  const writeTranscript = (
    service: SessionService,
    sessionId = SESSION_ID,
    cwd = sourceRoot,
  ): string => {
    const transcriptPath = service.getSessionTranscriptPath(sessionId);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const lines = [
      record('user', 'u1', null),
      record('assistant', 'a1', 'u1'),
    ].map((r) => JSON.stringify({ ...r, sessionId, cwd }));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, { mode: 0o600 });
    return transcriptPath;
  };

  const listedIds = async (service: SessionService) =>
    (await service.listSessions()).items.map((item) => item.sessionId);

  const firstCwd = (filePath: string): string =>
    (
      JSON.parse(readFileSync(filePath, 'utf8').split('\n')[0]!) as {
        cwd: string;
      }
    ).cwd;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-session-move-worktree-'));
    sourceRoot = path.join(root, 'source');
    targetRoot = path.join(root, 'target');
    runtimeBaseDir = path.join(root, '.qwen');
    mkdirSync(sourceRoot);
    mkdirSync(targetRoot);
    source = new SessionService(sourceRoot, { runtimeBaseDir });
    target = new SessionService(targetRoot, { runtimeBaseDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it('moves a worktree session with a replacement sidecar and target worktree cwd', async () => {
    const sourceWorktreeCwd = path.join(
      sourceRoot,
      '.qwen',
      'worktrees',
      'src-slug',
    );
    const targetWorktreeCwd = path.join(
      targetRoot,
      '.qwen',
      'worktrees',
      'dst-slug',
    );
    mkdirSync(sourceWorktreeCwd, { recursive: true });
    mkdirSync(targetWorktreeCwd, { recursive: true });
    writeTranscript(source, SESSION_ID, sourceWorktreeCwd);
    const sourceSidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(
      sourceSidecarPath,
      JSON.stringify({
        slug: 'src-slug',
        worktreePath: sourceWorktreeCwd,
        worktreeBranch: 'feat/move-me',
        originalCwd: sourceRoot,
        workspaceCwd: sourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );
    const replacementSidecar = {
      slug: 'dst-slug',
      worktreePath: targetWorktreeCwd,
      worktreeBranch: 'feat/move-me',
      originalCwd: targetRoot,
      workspaceCwd: targetRoot,
      originalBranch: 'main',
      originalHeadCommit: '2222222222222222222222222222222222222222',
    };

    await source.assertSessionMoveSupported(SESSION_ID, target, {
      allowWorktree: true,
    });
    let published = false;
    await source.moveSessionToProject(SESSION_ID, target, {
      relocations: new Map([
        [
          SESSION_ID,
          { cwd: targetWorktreeCwd, worktreeSession: replacementSidecar },
        ],
      ]),
      onPublished: () => {
        expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(
          true,
        );
        published = true;
      },
    });

    expect(published).toBe(true);
    expect(existsSync(sourceSidecarPath)).toBe(false);
    const targetSidecarPath = target.getWorktreeSessionPath(SESSION_ID);
    expect(JSON.parse(readFileSync(targetSidecarPath, 'utf8'))).toEqual(
      replacementSidecar,
    );
    expect(firstCwd(target.getSessionTranscriptPath(SESSION_ID))).toBe(
      targetWorktreeCwd,
    );
    await expect(listedIds(target)).resolves.toEqual([SESSION_ID]);
  });

  it('drops the worktree sidecar and lands at target root for a null relocation', async () => {
    writeTranscript(source);
    const sourceSidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(
      sourceSidecarPath,
      JSON.stringify({
        slug: 'src-slug',
        worktreePath: path.join(sourceRoot, '.qwen', 'worktrees', 'src-slug'),
        worktreeBranch: '',
        originalCwd: sourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );

    await source.moveSessionToProject(SESSION_ID, target, {
      relocations: new Map([
        [SESSION_ID, { cwd: targetRoot, worktreeSession: null }],
      ]),
    });

    expect(existsSync(sourceSidecarPath)).toBe(false);
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
    expect(firstCwd(target.getSessionTranscriptPath(SESSION_ID))).toBe(
      targetRoot,
    );
    await expect(listedIds(target)).resolves.toEqual([SESSION_ID]);
  });

  it('rewrites and clears worktree sidecars in place when both roots share a chats directory', async () => {
    const sharedSourceRoot = path.join(root, 'shared', 'root');
    const sharedTargetRoot = path.join(root, 'shared-root');
    mkdirSync(sharedSourceRoot, { recursive: true });
    mkdirSync(sharedTargetRoot, { recursive: true });
    const sharedSource = new SessionService(sharedSourceRoot, {
      runtimeBaseDir,
    });
    const sharedTarget = new SessionService(sharedTargetRoot, {
      runtimeBaseDir,
    });
    expect(sharedSource.getSessionTranscriptPath(SESSION_ID)).toBe(
      sharedTarget.getSessionTranscriptPath(SESSION_ID),
    );

    const targetWorktreeCwd = path.join(
      sharedTargetRoot,
      '.qwen',
      'worktrees',
      'dst',
    );
    mkdirSync(targetWorktreeCwd, { recursive: true });
    writeTranscript(sharedSource, SESSION_ID, sharedSourceRoot);
    const sidecarPath = sharedSource.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'src',
        worktreePath: path.join(sharedSourceRoot, '.qwen', 'worktrees', 'src'),
        worktreeBranch: '',
        originalCwd: sharedSourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );
    const replacementSidecar = {
      slug: 'dst',
      worktreePath: targetWorktreeCwd,
      worktreeBranch: 'feat/shared',
      originalCwd: sharedTargetRoot,
      workspaceCwd: sharedTargetRoot,
      originalBranch: 'main',
      originalHeadCommit: '1111111111111111111111111111111111111111',
    };

    await sharedSource.moveSessionToProject(SESSION_ID, sharedTarget, {
      relocations: new Map([
        [
          SESSION_ID,
          { cwd: targetWorktreeCwd, worktreeSession: replacementSidecar },
        ],
      ]),
    });
    expect(JSON.parse(readFileSync(sidecarPath, 'utf8'))).toEqual(
      replacementSidecar,
    );
    expect(firstCwd(sharedTarget.getSessionTranscriptPath(SESSION_ID))).toBe(
      targetWorktreeCwd,
    );

    const secondId = '550e8400-e29b-41d4-a716-4466554400ab';
    writeTranscript(sharedSource, secondId, sharedSourceRoot);
    const secondSidecarPath = sharedSource.getWorktreeSessionPath(secondId);
    writeFileSync(
      secondSidecarPath,
      JSON.stringify({
        slug: 'src2',
        worktreePath: path.join(sharedSourceRoot, '.qwen', 'worktrees', 'src2'),
        worktreeBranch: '',
        originalCwd: sharedSourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );
    await sharedSource.moveSessionToProject(secondId, sharedTarget, {
      relocations: new Map([
        [secondId, { cwd: sharedTargetRoot, worktreeSession: null }],
      ]),
    });
    expect(existsSync(secondSidecarPath)).toBe(false);
    expect(firstCwd(sharedTarget.getSessionTranscriptPath(secondId))).toBe(
      sharedTargetRoot,
    );
  });

  it('writes the relocation sidecar when rollback leaves a published target', async () => {
    writeTranscript(source);
    const targetWorktreeCwd = path.join(
      targetRoot,
      '.qwen',
      'worktrees',
      'dst',
    );
    mkdirSync(targetWorktreeCwd, { recursive: true });
    const replacementSidecar = {
      slug: 'dst',
      worktreePath: targetWorktreeCwd,
      worktreeBranch: 'feat/published',
      originalCwd: targetRoot,
      workspaceCwd: targetRoot,
      originalBranch: 'main',
      originalHeadCommit: '2222222222222222222222222222222222222222',
    };
    const targetTranscript = target.getSessionTranscriptPath(SESSION_ID);
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (String(file) === targetTranscript) {
        throw new Error('simulated unlink failure');
      }
      return originalUnlink(file);
    });
    let storageChecks = 0;
    const onPublished = vi.fn();
    try {
      await expect(
        source.moveSessionToProject(SESSION_ID, target, {
          relocations: new Map([
            [
              SESSION_ID,
              { cwd: targetWorktreeCwd, worktreeSession: replacementSidecar },
            ],
          ]),
          assertStorageUnchanged: async () => {
            storageChecks += 1;
            if (storageChecks > 1) throw new Error('sync failed');
          },
          onPublished,
        }),
      ).rejects.toThrow('sync failed');
    } finally {
      unlinkSpy.mockRestore();
    }

    expect(onPublished).toHaveBeenCalledWith([SESSION_ID]);
    expect(existsSync(targetTranscript)).toBe(true);
    expect(
      JSON.parse(
        readFileSync(target.getWorktreeSessionPath(SESSION_ID), 'utf8'),
      ),
    ).toEqual(replacementSidecar);
  });

  it('rolls back an earlier worktree sidecar when a later swap fails', async () => {
    const sharedSourceRoot = path.join(root, 'txn', 'root');
    const sharedTargetRoot = path.join(root, 'txn-root');
    mkdirSync(sharedSourceRoot, { recursive: true });
    mkdirSync(sharedTargetRoot, { recursive: true });
    const sharedSource = new SessionService(sharedSourceRoot, {
      runtimeBaseDir,
    });
    const sharedTarget = new SessionService(sharedTargetRoot, {
      runtimeBaseDir,
    });
    const secondId = '550e8400-e29b-41d4-a716-4466554400ac';
    writeTranscript(sharedSource, SESSION_ID, sharedSourceRoot);
    writeTranscript(sharedSource, secondId, sharedSourceRoot);
    const firstSidecar = {
      slug: 'old',
      worktreePath: path.join(sharedSourceRoot, '.qwen', 'worktrees', 'old'),
      worktreeBranch: '',
      originalCwd: sharedSourceRoot,
      originalBranch: 'main',
      originalHeadCommit: '1111111111111111111111111111111111111111',
    };
    const sidecarPath = sharedSource.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(sidecarPath, JSON.stringify(firstSidecar));
    mkdirSync(sharedSource.getWorktreeSessionPath(secondId));
    const targetWorktreeCwd = path.join(
      sharedTargetRoot,
      '.qwen',
      'worktrees',
      'new',
    );
    mkdirSync(targetWorktreeCwd, { recursive: true });

    await expect(
      sharedSource.moveSessionsToProject([SESSION_ID, secondId], sharedTarget, {
        relocations: new Map([
          [
            SESSION_ID,
            {
              cwd: targetWorktreeCwd,
              worktreeSession: {
                ...firstSidecar,
                slug: 'new',
                worktreePath: targetWorktreeCwd,
                workspaceCwd: sharedTargetRoot,
              },
            },
          ],
          [secondId, { cwd: sharedTargetRoot, worktreeSession: null }],
        ]),
      }),
    ).rejects.toBeInstanceOf(Error);

    expect(firstCwd(sharedSource.getSessionTranscriptPath(SESSION_ID))).toBe(
      sharedSourceRoot,
    );
    expect(JSON.parse(readFileSync(sidecarPath, 'utf8'))).toEqual(firstSidecar);
  });

  it('rejects a relocation cwd outside the target project', async () => {
    writeTranscript(source);
    const outside = path.join(root, 'outside-worktree');
    mkdirSync(outside, { recursive: true });
    await expect(
      source.moveSessionToProject(SESSION_ID, target, {
        relocations: new Map([
          [SESSION_ID, { cwd: outside, worktreeSession: null }],
        ]),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree',
    );
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
    expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(false);
  });
});
