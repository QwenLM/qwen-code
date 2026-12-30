/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  LoadSessionRequest,
  ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import {
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIAL_CWD_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { AcpServer } from '@qwen-code/cli/acp';
import { getSessionTranscriptPath } from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const CAPABILITY = 'parent-secret';
const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

async function initTrustedServer() {
  const ctx = setupQwenAcpServer({ parentCapability: CAPABILITY });
  await ctx.server.initialize({
    protocolVersion: 1,
    _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAPABILITY },
  });
  return ctx;
}

describe('QwenAcpServer initialCwd (#22626)', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let subDir: string;
  let outsideDir: string;
  let originalHome: string | undefined;
  let originalTrustedFoldersPath: string | undefined;

  beforeEach(async () => {
    originalHome = process.env['HOME'];
    originalTrustedFoldersPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    tmpRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-initial-cwd-')),
    );
    workspaceDir = path.join(tmpRoot, 'workspace');
    subDir = path.join(workspaceDir, 'packages', 'app');
    outsideDir = path.join(tmpRoot, 'outside');
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    // Isolate folder-trust settings from the host's real home directory.
    const fakeHome = path.join(tmpRoot, 'home');
    await mkdir(fakeHome, { recursive: true });
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  });

  afterEach(async () => {
    await disposeCreatedQwenAcpServers();
    vi.restoreAllMocks();
    if (originalHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = originalHome;
    }
    if (originalTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
        originalTrustedFoldersPath;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('honors _meta["qwen.session.initialCwd"] in newSession for a trusted parent and echoes it back', async () => {
    const { server } = await initTrustedServer();
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({
        sessionId: SESSION_ID,
        _meta: { existingKey: true },
      });

    const response = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });

    expect(superNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: subDir }),
    );
    expect(response.sessionId).toBe(SESSION_ID);
    expect(response._meta).toEqual({
      existingKey: true,
      [SESSION_INITIAL_CWD_META_KEY]: subDir,
    });
  });

  it('checks requested sessionId collisions against the resolved initialCwd', async () => {
    const { server } = await initTrustedServer();
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({ sessionId: SESSION_ID });

    const transcriptPath = getSessionTranscriptPath(subDir, SESSION_ID);
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, '{}\n', 'utf8');
    try {
      await expect(
        server.newSession({
          cwd: workspaceDir,
          mcpServers: [],
          _meta: {
            [REQUESTED_SESSION_ID_META_KEY]: SESSION_ID,
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: subDir,
              allowedRoots: [workspaceDir],
            },
          },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(superNewSession).not.toHaveBeenCalled();
    } finally {
      await rm(transcriptPath, { force: true });
    }
  });

  it('honors and echoes initialCwd on loadSession and resumeSession', async () => {
    const { server } = await initTrustedServer();
    const superLoad = vi
      .spyOn(AcpServer.prototype, 'loadSession')
      .mockResolvedValue({});
    const superResume = vi
      .spyOn(AcpServer.prototype, 'resumeSession')
      .mockResolvedValue({});

    const loadReq: LoadSessionRequest = {
      sessionId: SESSION_ID,
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    };
    const loadRes = await server.loadSession(loadReq);
    expect(superLoad).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: subDir }),
    );
    expect(loadRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);

    const resumeReq: ResumeSessionRequest = {
      sessionId: SESSION_ID,
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    };
    const resumeRes = await server.resumeSession(resumeReq);
    expect(superResume).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: subDir }),
    );
    expect(resumeRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);
  });

  it('keeps workspaceCwd and omits initialCwd echo when restoring a transcript that only lives in workspaceCwd', async () => {
    const { server } = await initTrustedServer();
    const superLoad = vi
      .spyOn(AcpServer.prototype, 'loadSession')
      .mockResolvedValue({});
    const wsTranscript = getSessionTranscriptPath(workspaceDir, SESSION_ID);
    await mkdir(path.dirname(wsTranscript), { recursive: true });
    await writeFile(wsTranscript, '{}\n', 'utf8');
    try {
      const loadRes = await server.loadSession({
        sessionId: SESSION_ID,
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: subDir,
            allowedRoots: [workspaceDir],
          },
        },
      });
      expect(superLoad).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: workspaceDir }),
      );
      expect(loadRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
    } finally {
      await rm(wsTranscript, { force: true });
    }
  });

  it('truncates oversized initialCwd rejection messages to fit ACP JSON-RPC frame limits', async () => {
    const { server } = await initTrustedServer();
    const longMissing = path.join(workspaceDir, 'a'.repeat(1200));
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: longMissing,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = (err as { message?: string }).message ?? '';
      return (
        (err as { code?: number }).code === -32002 &&
        Buffer.byteLength(msg, 'utf8') <= 1024
      );
    });
  });

  it('ignores initialCwd when parent is standalone or unverified', async () => {
    const { server } = setupQwenAcpServer({ parentCapability: undefined });
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({ sessionId: SESSION_ID });

    const response = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });

    expect(superNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
  });

  it.each([
    'not-an-object',
    { path: '' },
    { path: `${subDir}\0bad` },
    { path: subDir, allowedRoots: [] },
    { path: subDir, allowedRoots: [''] },
  ])('rejects malformed initialCwd payload %j with -32602', async (badMeta) => {
    const { server } = await initTrustedServer();
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: { [SESSION_INITIAL_CWD_META_KEY]: badMeta },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects missing paths and regular files with directory_not_found (-32002)', async () => {
    const { server } = await initTrustedServer();
    const regularFile = path.join(workspaceDir, 'file.txt');
    await writeFile(regularFile, 'hi', 'utf8');

    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: path.join(workspaceDir, 'missing'),
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });

    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: regularFile,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });
  });

  it('rejects direct and symlink escapes outside allowedRoots with containment_violation (-32004)', async () => {
    const { server } = await initTrustedServer();
    const escapeLink = path.join(workspaceDir, 'escape-link');
    await symlink(outsideDir, escapeLink);

    for (const target of [outsideDir, escapeLink]) {
      await expect(
        server.newSession({
          cwd: workspaceDir,
          mcpServers: [],
          _meta: {
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: target,
              allowedRoots: [workspaceDir],
            },
          },
        }),
      ).rejects.toMatchObject({
        code: -32004,
        data: { errorKind: 'containment_violation', path: outsideDir },
      });
    }
  });

  it('rejects untrusted target directories with directory_not_trusted (-32001) when folder trust is enabled', async () => {
    const qwenDir = path.join(process.env['HOME']!, '.qwen');
    await mkdir(qwenDir, { recursive: true });
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      'utf8',
    );
    await writeFile(
      path.join(qwenDir, 'trustedFolders.json'),
      JSON.stringify({ [subDir]: 'DO_NOT_TRUST' }),
      'utf8',
    );

    const { server } = await initTrustedServer();
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: subDir,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: subDir },
    });
  });
});
