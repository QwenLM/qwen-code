/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Build (or locate a prebuild for) the native microphone addon. A failed or
// impossible build is intentionally NON-FATAL: voice input falls back to the
// SoX/arecord recorder, so installing the CLI must never break for this optional
// capability — not on a platform without a prebuild or a C/C++ toolchain, and
// not for the many users who never use voice. This keeps a voice-only compile
// failure from turning every `npm ci` (including unrelated CI jobs) red.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export function getAudioCaptureSkipReason(
  env = process.env,
  platform = process.platform,
) {
  if (env.QWEN_SKIP_AUDIO_CAPTURE_BUILD === '1') {
    return 'QWEN_SKIP_AUDIO_CAPTURE_BUILD=1';
  }
  if (
    env.CI === 'true' &&
    platform === 'linux' &&
    env.QWEN_BUILD_AUDIO_CAPTURE !== '1'
  ) {
    return 'Linux CI (set QWEN_BUILD_AUDIO_CAPTURE=1 to build)';
  }
  return null;
}

export function runInstall({
  env = process.env,
  platform = process.platform,
  spawn = spawnSync,
  stderr = process.stderr,
} = {}) {
  const skipReason = getAudioCaptureSkipReason(env, platform);
  if (skipReason) {
    stderr.write(
      `[audio-capture] skipping native microphone build (${skipReason}); ` +
        'voice input will fall back to SoX/arecord.\n',
    );
    return { skipped: true, reason: skipReason, status: 0 };
  }

  const result = spawn('node-gyp-build', [], {
    stdio: 'inherit',
    shell: true,
  });

  if (result.status !== 0) {
    stderr.write(
      '[audio-capture] native microphone backend unavailable; ' +
        'voice input will fall back to SoX/arecord.\n',
    );
  }

  return { skipped: false, reason: null, status: result.status };
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const currentFile = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(currentFile);
  } catch {
    return resolve(process.argv[1]) === resolve(currentFile);
  }
}

if (isExecutedDirectly()) {
  runInstall();
  // Always exit 0 so a missing native backend never fails the install.
  process.exit(0);
}
