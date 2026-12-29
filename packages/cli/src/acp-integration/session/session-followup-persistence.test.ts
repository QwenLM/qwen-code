/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSessionFollowupSidecar } from '@qwen-code/qwen-code-core/services/session-followup-sidecar.js';
import { persistSessionFollowupSidecar } from './session-followup-persistence.js';

describe('persistSessionFollowupSidecar', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function transcriptPath(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-followup-persist-'),
    );
    dirs.push(dir);
    return path.join(dir, 'sess-1.jsonl');
  }

  const data = {
    sessionId: 'sess-1',
    promptId: 'sess-1########1',
    daemonPromptId: 'dp-1',
    suggestion: 'Run the tests',
    suggestions: [],
  };

  it('still writes the sidecar when the recorder flush rejects', async () => {
    const transcript = transcriptPath();

    await expect(
      persistSessionFollowupSidecar(
        {
          getActiveTranscriptPath: () => transcript,
          flush: async () => {
            throw new Error('flush failed');
          },
        },
        data,
        () => true,
      ),
    ).resolves.toBeUndefined();

    expect(
      readSessionFollowupSidecar(
        transcript.replace(/\.jsonl$/, '.followup.json'),
      ),
    ).toMatchObject({ sessionId: 'sess-1', daemonPromptId: 'dp-1' });
  });

  it('does not write the sidecar when the turn is cancelled during flush', async () => {
    const transcript = transcriptPath();
    let cancelled = false;

    await persistSessionFollowupSidecar(
      {
        getActiveTranscriptPath: () => transcript,
        flush: async () => {
          cancelled = true;
        },
      },
      data,
      () => !cancelled,
    );

    expect(
      fs.existsSync(transcript.replace(/\.jsonl$/, '.followup.json')),
    ).toBe(false);
  });
});
