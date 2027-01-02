/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { Storage } from '../config/storage.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { SessionService } from './sessionService.js';

const titleTimelineSpy = vi.hoisted(() => vi.fn());

vi.mock('./session-title-sidecar.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./session-title-sidecar.js')>();
  return {
    ...actual,
    extractTitleTimelineFromJsonlFile: (
      ...args: Parameters<typeof actual.extractTitleTimelineFromJsonlFile>
    ) => titleTimelineSpy(...args),
  };
});

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('ChatRecordingService - title sidecar write queue', () => {
  let root: string;
  let projectDir: string;
  let transcriptPath: string;
  let service: ChatRecordingService;

  beforeEach(async () => {
    titleTimelineSpy.mockReset();
    root = mkdtempSync(path.join(tmpdir(), 'qwen-title-queue-'));
    const runtimeBaseDir = path.join(root, '.qwen');
    projectDir = new Storage(root, runtimeBaseDir).getProjectDir();
    const sessionService = new SessionService(root, { runtimeBaseDir });
    transcriptPath = sessionService.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const config = {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      getSessionService: () => sessionService,
      storage: {
        getRuntimeBaseDir: () => path.join(root, '.qwen'),
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
    } as unknown as Config;
    service = new ChatRecordingService(
      config,
      undefined,
      /* writerLeaseRequired */ false,
    );
  });

  afterEach(async () => {
    await service.flush().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the record write queue free while title history reconstruction is pending', async () => {
    const { extractTitleTimelineFromJsonlFile } = await vi.importActual<
      typeof import('./session-title-sidecar.js')
    >('./session-title-sidecar.js');
    titleTimelineSpy.mockImplementation(
      (...args: Parameters<typeof extractTitleTimelineFromJsonlFile>) =>
        extractTitleTimelineFromJsonlFile(...args),
    );
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-12-31T12:00:00.000Z',
        type: 'user',
        cwd: root,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'Opening prompt' }] },
      }) + '\n',
    );

    let resolveTimeline:
      | ((
          value: Awaited<ReturnType<typeof extractTitleTimelineFromJsonlFile>>,
        ) => void)
      | undefined;
    titleTimelineSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTimeline = resolve;
        }),
    );

    const titlePromise = service.recordCustomTitle('Renamed title');
    await vi.waitFor(() => expect(titleTimelineSpy).toHaveBeenCalledOnce());

    service.recordUserMessage([{ text: 'Next prompt' }]);
    await Promise.race([
      service.flush(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('record write queue blocked by title scan')),
          500,
        ),
      ),
    ]);

    resolveTimeline?.([
      {
        displayName: 'Opening prompt',
        source: 'prompt',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
    ]);
    await expect(titlePromise).resolves.toBe(true);
    await service.flush();
  });
});
