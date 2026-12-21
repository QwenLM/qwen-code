/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pinQwenHome } from '../../scripts/vitest-qwen-home-pin.js';

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

// Avoid writing per-session debug log files during these tests.
// Individual tests can still opt in by overriding this env var explicitly.
if (process.env['QWEN_DEBUG_LOG_FILE'] === undefined) {
  process.env['QWEN_DEBUG_LOG_FILE'] = '0';
}

if (process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] === undefined) {
  process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] = '1';
}

// Model limits and modalities come from the regex tables unless a test opts
// into the models.dev catalog.
process.env['QWEN_CODE_MODELS_DEV'] = 'off';

// SANDBOX_SET_UID_GID is the OPERATOR's sandbox setting, read by the daemon's
// sandbox code. Deleting rather than pinning, as in packages/cli/test-setup.ts:
// tests that want it set it in-body.
delete process.env['SANDBOX_SET_UID_GID'];

// QWEN_RUNTIME_DIR is the OPERATOR's runtime root, and it outranks
// Storage.setRuntimeBaseDir (config/storage.ts:169). Exported on a developer
// run, any test relying on that static override alone reads and writes the
// ambient runtime root instead of its own temp dir. Deleting rather than
// pinning: tests that want the variable set it in-body.
delete process.env['QWEN_RUNTIME_DIR'];
delete process.env['QWEN_CONVERSATIONS_DIR'];

import { EXTRACT_NOOP_SKIP_TURNS_ENV } from '@qwen-code/qwen-code-core/memory/extract-cadence.js';

// The extraction-cadence experiment is default-off and its gate reads
// process.env on every call, so an ambient export would switch it on for every
// suite whose session schedules an extraction. Deleting rather than pinning:
// tests that exercise the experiment stub the variable in-body.
delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];

// Registration capacity is an OPERATOR daemon setting, and `createServeApp` /
// `runQwenServe` read it straight from the ambient environment when no explicit
// option or `daemonEnv` is supplied. A maintainer who exports the documented
// downgrade value would otherwise turn the capacity assertions red, and an
// invalid value would throw at app construction, failing every test that builds
// one. Deleting rather than pinning, so tests that want a capacity still pass
// one explicitly.
delete process.env['QWEN_SERVE_MAX_WORKSPACES'];

// QWEN_SERVER_TOKEN is the OPERATOR's front-door bearer token, and
// runManagedLocalServe resolves it ahead of the persisted publicToken. An
// ambient export would override the `token: state.publicToken` assertions in
// managed-local-serve.test.ts. Deleting rather than pinning: tests that want
// the variable set it in-body.
delete process.env['QWEN_SERVER_TOKEN'];

// QWEN_HOME is the OPERATOR's settings home, and this suite must not read it:
// the verification gate runs with the host's real HOME on a machine shared
// with other jobs, and a malformed $HOME/.qwen/settings.json there fails
// every operator-settings reader at once — readOperatorSettingsScopes fails
// closed by design (one polluted file failed 408 tests across 15 files in a
// measured gate run). The pin is unconditional: this repo's own agent gates
// export QWEN_HOME on steps that allowlist vitest, and honoring an ambient
// home reopens the mass-failure mode above and lets settings-writing tests
// write into the agent's live home (both measured on this suite). Tests that
// exercise QWEN_HOME set, stub, or delete it themselves.
const suiteQwenHome: string = pinQwenHome(process.env);

import { afterAll, afterEach, beforeEach } from 'vitest';

// Teardown witness: the pin must outlive every test file's hooks (see
// packages/cli/test-setup.ts).
afterAll(() => {
  if (!fs.existsSync(suiteQwenHome)) {
    throw new Error(
      `QWEN_HOME pin ${suiteQwenHome} was deleted during the test file run; ` +
        'the pin must stay alive for the process lifetime.',
    );
  }
});

// Every test gets its own autofix anchor dir path inside the pinned QWEN_HOME.
const autofixAnchorBase = path.join(suiteQwenHome, 'autofix-anchors');
let autofixAnchorSeq = 0;
let autofixAnchorDir: string | undefined;
beforeEach(() => {
  autofixAnchorDir = path.join(autofixAnchorBase, `case-${++autofixAnchorSeq}`);
  process.env['QWEN_AUTOFIX_ANCHOR_DIR'] = autofixAnchorDir;
});
afterEach(() => {
  if (autofixAnchorDir && fs.existsSync(autofixAnchorDir)) {
    fs.rmSync(autofixAnchorDir, { recursive: true, force: true });
  }
  autofixAnchorDir = undefined;
  delete process.env['QWEN_AUTOFIX_ANCHOR_DIR'];
});

// Capture the real timer so sync-heavy suites can drain worker RPC replies.
const realSetTimeout = setTimeout;
beforeEach(() => new Promise<void>((resolve) => realSetTimeout(resolve, 0)));
