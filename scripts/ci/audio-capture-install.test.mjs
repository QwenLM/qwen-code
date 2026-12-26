/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  getAudioCaptureSkipReason,
  runInstall,
} from '../../packages/audio-capture/install.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const installScript = resolve(repoRoot, 'packages/audio-capture/install.js');
const prebuildsWorkflowPath = resolve(
  repoRoot,
  '.github/workflows/audio-capture-prebuilds.yml',
);

describe('packages/audio-capture/install.js skip logic', () => {
  it('skips when QWEN_SKIP_AUDIO_CAPTURE_BUILD=1 on any platform', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      assert.equal(
        getAudioCaptureSkipReason(
          { QWEN_SKIP_AUDIO_CAPTURE_BUILD: '1' },
          platform,
        ),
        'QWEN_SKIP_AUDIO_CAPTURE_BUILD=1',
      );
      assert.equal(
        getAudioCaptureSkipReason(
          {
            QWEN_SKIP_AUDIO_CAPTURE_BUILD: '1',
            QWEN_BUILD_AUDIO_CAPTURE: '1',
            CI: 'true',
          },
          platform,
        ),
        'QWEN_SKIP_AUDIO_CAPTURE_BUILD=1',
      );
    }
  });

  it('skips on Linux CI by default unless QWEN_BUILD_AUDIO_CAPTURE=1', () => {
    const reason = getAudioCaptureSkipReason({ CI: 'true' }, 'linux');
    assert.ok(reason?.includes('Linux CI'));
    assert.equal(
      getAudioCaptureSkipReason(
        { CI: 'true', QWEN_BUILD_AUDIO_CAPTURE: '0' },
        'linux',
      ),
      reason,
    );
    assert.equal(
      getAudioCaptureSkipReason(
        { CI: 'true', QWEN_BUILD_AUDIO_CAPTURE: '1' },
        'linux',
      ),
      null,
    );
  });

  it('does not skip on non-Linux CI or local Linux installs', () => {
    assert.equal(getAudioCaptureSkipReason({ CI: 'true' }, 'darwin'), null);
    assert.equal(getAudioCaptureSkipReason({ CI: 'true' }, 'win32'), null);
    assert.equal(getAudioCaptureSkipReason({}, 'linux'), null);
    assert.equal(getAudioCaptureSkipReason({ CI: 'false' }, 'linux'), null);
  });

  it('runInstall logs skip reason without spawning node-gyp-build', () => {
    let spawned = false;
    const chunks = [];
    const outcome = runInstall({
      env: { CI: 'true' },
      platform: 'linux',
      spawn: () => {
        spawned = true;
        return { status: 0 };
      },
      stderr: { write: (s) => chunks.push(s) },
    });
    assert.equal(spawned, false);
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.status, 0);
    assert.match(chunks.join(''), /skipping native microphone build/i);
  });

  it('runInstall invokes node-gyp-build when not skipped and reports fallback on failure', () => {
    const calls = [];
    const chunks = [];
    const outcome = runInstall({
      env: { CI: 'true', QWEN_BUILD_AUDIO_CAPTURE: '1' },
      platform: 'linux',
      spawn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { status: 1 };
      },
      stderr: { write: (s) => chunks.push(s) },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'node-gyp-build');
    assert.equal(outcome.skipped, false);
    assert.equal(outcome.status, 1);
    assert.match(chunks.join(''), /native microphone backend unavailable/i);
  });

  it('exits 0 cleanly via CLI when QWEN_SKIP_AUDIO_CAPTURE_BUILD=1', () => {
    const result = spawnSync(process.execPath, [installScript], {
      env: {
        ...process.env,
        QWEN_SKIP_AUDIO_CAPTURE_BUILD: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /skipping native microphone build/i);
  });

  it('enables QWEN_BUILD_AUDIO_CAPTURE=1 in audio-capture-prebuilds.yml', () => {
    const workflow = readFileSync(prebuildsWorkflowPath, 'utf8');
    assert.match(workflow, /QWEN_BUILD_AUDIO_CAPTURE:\s*'1'/);
    assert.match(workflow, /-e QWEN_BUILD_AUDIO_CAPTURE=1/);
  });
});
