/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SESSION_TITLE_SIDECAR_SUFFIX,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { hydrateSessionDisplayName } from './session-display-name.js';

describe('hydrateSessionDisplayName', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('returns an in-memory live displayName without reading disk', async () => {
    const getSessionListItem = vi.fn();
    const name = await hydrateSessionDisplayName({
      liveDisplayName: 'Live renamed title',
      storageSessionId: 'session-1',
      sessionService: { getSessionListItem },
    });
    expect(name).toBe('Live renamed title');
    expect(getSessionListItem).not.toHaveBeenCalled();
  });

  it('prefers customTitle over prompt when liveDisplayName is absent or blank', async () => {
    const getSessionListItem = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      customTitle: 'Custom persisted title',
      prompt: 'Original prompt text',
    });
    const name = await hydrateSessionDisplayName({
      liveDisplayName: '   ',
      storageSessionId: 'session-1',
      sessionService: { getSessionListItem },
    });
    expect(name).toBe('Custom persisted title');
    expect(getSessionListItem).toHaveBeenCalledWith('session-1', 'active');
  });

  it('falls back to prompt when customTitle is absent', async () => {
    const getSessionListItem = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prompt: 'Fix header flash on switch',
    });
    const name = await hydrateSessionDisplayName({
      storageSessionId: 'session-1',
      sessionService: { getSessionListItem },
    });
    expect(name).toBe('Fix header flash on switch');
  });

  it('returns undefined when storage throws or holds no non-empty title', async () => {
    await expect(
      hydrateSessionDisplayName({
        storageSessionId: 'session-err',
        sessionService: {
          getSessionListItem: vi.fn().mockRejectedValue(new Error('EACCES')),
        },
      }),
    ).resolves.toBeUndefined();

    await expect(
      hydrateSessionDisplayName({
        storageSessionId: 'session-blank',
        sessionService: {
          getSessionListItem: vi.fn().mockResolvedValue({
            sessionId: 'session-blank',
            customTitle: '   ',
            prompt: '',
          }),
        },
      }),
    ).resolves.toBeUndefined();
  });

  it('reads persisted customTitle (.title.json) and prompt-only transcripts via real SessionService', async () => {
    const baseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-display-name-test-'),
    );
    tempDirs.push(baseDir);
    const projectDir = path.join(baseDir, 'project');
    await fs.mkdir(projectDir, { recursive: true });

    const service = new SessionService(projectDir, { runtimeBaseDir: baseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    await fs.mkdir(chatsDir, { recursive: true });

    const promptOnlyId = '11111111-1111-4111-8111-111111111111';
    const promptOnlyPath = path.join(chatsDir, `${promptOnlyId}.jsonl`);
    await fs.writeFile(
      promptOnlyPath,
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: promptOnlyId,
        timestamp: '2026-12-13T00:00:00.000Z',
        type: 'user',
        cwd: projectDir,
        version: '0.29.10',
        message: { role: 'user', parts: [{ text: 'Investigate slow switch' }] },
      })}\n`,
      'utf8',
    );

    const titledId = '22222222-2222-4222-8222-222222222222';
    const titledPath = path.join(chatsDir, `${titledId}.jsonl`);
    await fs.writeFile(
      titledPath,
      `${JSON.stringify({
        uuid: 'u2',
        parentUuid: null,
        sessionId: titledId,
        timestamp: '2026-12-13T00:00:00.000Z',
        type: 'user',
        cwd: projectDir,
        version: '0.29.10',
        message: { role: 'user', parts: [{ text: 'First prompt fallback' }] },
      })}\n`,
      'utf8',
    );
    writeSessionTitleSidecar(
      path.join(chatsDir, `${titledId}${SESSION_TITLE_SIDECAR_SUFFIX}`),
      'Sidecar custom title',
      'manual',
    );

    await expect(
      hydrateSessionDisplayName({
        storageSessionId: promptOnlyId,
        sessionService: service,
      }),
    ).resolves.toBe('Investigate slow switch');

    await expect(
      hydrateSessionDisplayName({
        storageSessionId: titledId,
        sessionService: service,
      }),
    ).resolves.toBe('Sidecar custom title');
  });
});
