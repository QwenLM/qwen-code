/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { removeScratchDir } from './scratch-dir.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const integrationTestsDir = join(rootDir, '.integration-tests');
let runDir: string | undefined;
let sdkE2eRunDir: string | undefined;
let scratchDir: string | undefined;
const previousEnv = new Map<string, string | undefined>();

export async function setup() {
  scratchDir = await mkdtemp(resolve(tmpdir(), 'qwen-e2e-home-'));
  try {
    const home = join(scratchDir, 'home');
    const qwenHome = join(home, '.qwen');
    const runtime = join(scratchDir, 'runtime');
    const temp = join(scratchDir, 'tmp');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(runtime);
    await mkdir(temp);

    await mkdir(integrationTestsDir, { recursive: true });
    runDir = await mkdtemp(join(integrationTestsDir, `${Date.now()}-`));
    sdkE2eRunDir = await mkdtemp(join(integrationTestsDir, 'sdk-e2e-'));

    // Playwright resolves its installed browsers from HOME in each new worker.
    const browsers =
      process.env['PLAYWRIGHT_BROWSERS_PATH'] ??
      process.env['npm_config_playwright_browsers_path'] ??
      process.env['npm_package_config_playwright_browsers_path'];
    if (!browsers) {
      const cache =
        process.platform === 'darwin'
          ? join(homedir(), 'Library', 'Caches')
          : process.platform === 'win32'
            ? process.env['LOCALAPPDATA'] || join(homedir(), 'AppData', 'Local')
            : process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
      previousEnv.set(
        'PLAYWRIGHT_BROWSERS_PATH',
        process.env['PLAYWRIGHT_BROWSERS_PATH'],
      );
      process.env['PLAYWRIGHT_BROWSERS_PATH'] = join(cache, 'ms-playwright');
    }

    // Never seed a test run from host files, even when QWEN_HOME is pinned.
    const env = {
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: runtime,
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
      QWEN_CODE_MODELS_DEV_REFRESH: 'off',
      QWEN_USAGE_STATISTICS_ENABLED: 'false',
      INTEGRATION_TEST_FILE_DIR: runDir,
      QWEN_CODE_INTEGRATION_TEST: 'true',
      TELEMETRY_LOG_FILE: join(runDir, 'telemetry.log'),
      E2E_TEST_FILE_DIR: sdkE2eRunDir,
      TEST_CLI_PATH: join(rootDir, 'dist/cli.js'),
      VERBOSE: process.env['VERBOSE'] ?? 'false',
    };
    for (const [key, value] of Object.entries(env)) {
      previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    for (const key of ['NO_COLOR', 'QWEN_CODE_MEMORY_BASE_DIR']) {
      previousEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    if (process.env['KEEP_OUTPUT'] === 'true') {
      console.log(`Keeping output for test run in: ${runDir}`);
      console.log(`Keeping output for SDK E2E test run in: ${sdkE2eRunDir}`);
    }
    console.log(`\nIntegration test output directory: ${runDir}`);
    console.log(`SDK E2E test output directory: ${sdkE2eRunDir}`);
    console.log(`CLI path: ${env.TEST_CLI_PATH}`);
  } catch (error) {
    await teardown();
    throw error;
  }
}

export async function teardown() {
  for (const [key, value] of previousEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  previousEnv.clear();

  const outputs = [runDir, sdkE2eRunDir];
  const scratch = scratchDir;
  runDir = sdkE2eRunDir = scratchDir = undefined;
  try {
    if (process.env['KEEP_OUTPUT'] !== 'true') {
      for (const dir of outputs) {
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    }
  } finally {
    if (scratch) await removeScratchDir(scratch);
  }
}
