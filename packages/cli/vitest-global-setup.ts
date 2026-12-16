/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const QWEN_HOME_PIN_PREFIX = 'qwen-cli-test-';
// A live pin is seconds old — one per test-file worker — so anything older
// than an hour is a leak from a terminated run, never a directory a live
// suite is using.
const QWEN_HOME_PIN_MAX_AGE_MS = 60 * 60 * 1000;

export function pinQwenHome(env: NodeJS.ProcessEnv): string {
  // The pinned value must stay non-empty: every production reader gates on
  // truthiness (Storage.getGlobalQwenDir does `if (envDir)`), so an ambient
  // empty string must be pinned over rather than falling through to
  // $HOME/.qwen.
  const qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), QWEN_HOME_PIN_PREFIX));
  env['QWEN_HOME'] = qwenHome;
  return qwenHome;
}

// Run once before Vitest forks isolated workers. A worker-local guard still
// scans the temp directory once per file. Vitest workers are terminated, not
// exited, so a `process.on('exit')` cleanup never runs; and the pin must NOT
// be deleted at teardown either — an afterAll sweep of the live pin raced
// un-awaited extension-store work still reading it (the required ubuntu check
// went red on ENOENT in extension-store/transactions). So the pin stays alive
// for the process lifetime and reaping happens here, by age, before the new
// pin is created. Best-effort: a reaper failure must never fail setup.
export default function reapStaleQwenHomePins(): void {
  const now = Date.now();
  let names: string[];
  try {
    names = fs
      .readdirSync(os.tmpdir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(QWEN_HOME_PIN_PREFIX)) continue;
    try {
      const pin = path.join(os.tmpdir(), name);
      if (now - fs.statSync(pin).mtimeMs < QWEN_HOME_PIN_MAX_AGE_MS) continue;
      fs.rmSync(pin, { recursive: true, force: true });
    } catch {
      // A sibling run may hold or have just removed the directory; reaping
      // leaked pins is hygiene and must not fail the suite's setup.
    }
  }
}
