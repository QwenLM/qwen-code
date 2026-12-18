/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

// QWEN_RUNTIME_DIR is the OPERATOR's runtime root, and it outranks
// Storage.setRuntimeBaseDir (config/storage.ts:169). Exported on a developer
// run, any test relying on that static override alone reads and writes the
// ambient runtime root instead of its own temp dir. Deleting rather than
// pinning: tests that want the variable set it in-body.
delete process.env['QWEN_RUNTIME_DIR'];

// A runner behind an egress proxy exports NODE_USE_ENV_PROXY, which makes
// every spawned node print `[UNDICI-EHPA] EnvHttpProxyAgent is experimental`
// before the code under test runs. Suites that assert a child's stderr is
// empty then measure the host's proxy switch instead of the code. Append the
// one warning code to whatever the run already carries (the CI memory
// ceiling lives here too); every other warning still reaches the children.
process.env['NODE_OPTIONS'] =
  `${process.env['NODE_OPTIONS'] ?? ''} --disable-warning=UNDICI-EHPA`.trim();

import { EXTRACT_NOOP_SKIP_TURNS_ENV } from './src/memory/extract-cadence.js';
import { setSimulate429 } from './src/utils/testUtils.js';

// The extraction-cadence experiment is default-off and its gate reads
// process.env on every call, so an ambient export would switch it on for every
// suite that schedules an extraction — the default-behaviour assertions then
// fail wholesale rather than the experiment's own cases measuring it. Deleting
// rather than pinning: tests that exercise the experiment stub the variable
// in-body.
delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];

// Avoid writing per-session debug log files during tests.
// Unit tests can opt-in by overriding this env var.
if (process.env['QWEN_DEBUG_LOG_FILE'] === undefined) {
  process.env['QWEN_DEBUG_LOG_FILE'] = '0';
}

// Disable 429 simulation globally for all tests
setSimulate429(false);

// Model limits and modalities come from the regex tables unless a test opts
// into the models.dev catalog.
process.env['QWEN_CODE_MODELS_DEV'] = 'off';

// Keep managed auto-memory test fixtures under per-test temp project roots.
if (process.env['QWEN_CODE_MEMORY_LOCAL'] === undefined) {
  process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
}

// Some dependencies (e.g., undici) expect a global File constructor in Node.
// Provide a minimal shim for test environment if missing.
if (typeof (globalThis as unknown as { File?: unknown }).File === 'undefined') {
  (globalThis as unknown as { File: unknown }).File = class {} as unknown;
}
