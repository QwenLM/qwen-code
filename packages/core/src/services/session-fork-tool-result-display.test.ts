/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  restoreToolResultDisplayEnvelope,
  slimToolResultDisplay,
} from '../utils/tool-result-display-envelope.js';
import { SessionService } from './sessionService.js';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const FORK_ID = '22222222-2222-4222-8222-222222222222';

describe('forkSession re-slims tool result display envelopes', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let service: SessionService;
  let originalQwenHome: string | undefined;
  let originalRuntimeDir: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-display-envelope-'));
    workspaceDir = path.join(tmpRoot, 'ws');
    fs.mkdirSync(workspaceDir, { recursive: true });
    originalQwenHome = process.env['QWEN_HOME'];
    originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = tmpRoot;
    process.env['QWEN_RUNTIME_DIR'] = tmpRoot;
    service = new SessionService(workspaceDir);
  });

  afterEach(() => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    if (originalRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('keeps the fork copy compact and restorable', async () => {
    const display = 'tool output line\n'.repeat(2000);
    const toolCallResult = slimToolResultDisplay({
      callId: 'c1',
      status: 'success' as const,
      resultDisplay: display,
    });
    expect(
      (toolCallResult.resultDisplay as unknown as Record<string, unknown>)[
        '$qwenDisplayEnvelope'
      ],
    ).toBe(1);
    const timestamp = '2026-01-01T00:00:00.000Z';
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId: SOURCE_ID,
        timestamp,
        type: 'user',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'prompt' }] },
      },
      {
        uuid: 't1',
        parentUuid: 'u1',
        sessionId: SOURCE_ID,
        timestamp: '2026-01-01T00:00:01.000Z',
        type: 'tool_result',
        provenance: 'tool_result',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [] },
        toolCallResult,
      },
    ];
    const chatsDir = path.join(service['storage'].getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const sourcePath = path.join(chatsDir, `${SOURCE_ID}.jsonl`);
    fs.writeFileSync(
      sourcePath,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );

    const sourceBytes = fs.statSync(sourcePath).size;
    const { filePath: forkPath } = await service.forkSession(
      SOURCE_ID,
      FORK_ID,
    );
    const forkLines = fs
      .readFileSync(forkPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const forkedResult = forkLines.find((record) => record['uuid'] === 't1') as
      | { toolCallResult?: { resultDisplay?: unknown } }
      | undefined;
    expect(
      (
        forkedResult?.toolCallResult?.resultDisplay as unknown as Record<
          string,
          unknown
        >
      )?.['$qwenDisplayEnvelope'],
    ).toBe(1);
    expect(fs.statSync(forkPath).size).toBeLessThan(sourceBytes * 2);
    const restored = restoreToolResultDisplayEnvelope(
      forkLines.find((record) => record['uuid'] === 't1') as object,
    ) as { toolCallResult?: { resultDisplay?: unknown } };
    expect(restored.toolCallResult?.resultDisplay).toBe(display);
  });
});
