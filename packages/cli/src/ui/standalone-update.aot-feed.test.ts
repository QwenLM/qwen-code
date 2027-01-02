/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  performStandaloneUpdate,
  prepareStandaloneUpdate,
} from './standalone-update.js';

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/serve/support/utils/load-undici.js', () => ({
  loadUndici: async () => ({ fetch: mockFetch }),
}));

describe('standalone-update Bun AOT preview feed isolation', () => {
  const baseUrl = 'https://downloads.example.com/qwen-code';
  const aotFilename = 'qwen-code-linux-x64-bun-aot-preview.tar.gz';
  let testRoot: string;
  let standaloneDir: string;

  beforeEach(() => {
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-update-test-'));
    standaloneDir = path.join(testRoot, 'installed');
    fs.mkdirSync(standaloneDir, { recursive: true });
    vi.stubEnv('HOME', testRoot);
    vi.stubEnv('QWEN_UPDATE_BASE_URL', undefined);
    vi.stubEnv('QWEN_REQUIRE_SIGNATURE', undefined);
    mockFetch.mockReset();
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function writeAotManifest(version = '0.30.8', target = 'linux-x64'): string {
    const manifest = JSON.stringify({
      runtime: 'bun',
      flavor: 'bun-aot-preview',
      target,
      version,
    });
    fs.writeFileSync(path.join(standaloneDir, 'manifest.json'), manifest);
    return manifest;
  }

  const ossBase =
    'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code';
  const ghBase = 'https://github.com/QwenLM/qwen-code/releases/download';

  it('tries isolated OSS bun-aot-preview tags first and falls back to GitHub without touching stable v* paths', async () => {
    const original = writeAotManifest('0.30.8');
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.30.9', {
        releaseTag: 'bun-aot-preview-v0.30.9-r2',
      }),
    ).rejects.toThrow(
      `Failed to download ${aotFilename}: OSS (HTTP 404 ), GitHub (HTTP 404 )`,
    );
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      `${ossBase}/bun-aot-preview-v0.30.9-r2/${aotFilename}`,
      `${ghBase}/bun-aot-preview-v0.30.9-r2/${aotFilename}`,
    ]);
    expect(
      fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
    ).toBe(original);
  });

  it('uses isolated bun-aot-preview OSS-then-GitHub tags in prepareStandaloneUpdate too', async () => {
    const original = writeAotManifest('0.30.8');
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      prepareStandaloneUpdate(standaloneDir, '0.30.9', {
        releaseTag: 'bun-aot-preview-v0.30.9-r2',
      }),
    ).rejects.toThrow(
      `Failed to download ${aotFilename}: OSS (HTTP 404 ), GitHub (HTTP 404 )`,
    );
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      `${ossBase}/bun-aot-preview-v0.30.9-r2/${aotFilename}`,
      `${ghBase}/bun-aot-preview-v0.30.9-r2/${aotFilename}`,
    ]);
    expect(
      fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
    ).toBe(original);
  });

  it('defaults AOT preview download tags to bun-aot-preview-v<version> when releaseTag is omitted', async () => {
    const original = writeAotManifest('0.30.8');
    vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
    mockFetch.mockImplementation(async () => new Response('', { status: 503 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.30.9'),
    ).rejects.toThrow(
      `Failed to download ${aotFilename} from QWEN_UPDATE_BASE_URL: HTTP 503`,
    );
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}/bun-aot-preview-v0.30.9/${aotFilename}`,
    ]);
    expect(
      fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
    ).toBe(original);
  });

  it('rejects releaseTag overrides on non-AOT installs and mismatched versions on AOT installs', async () => {
    fs.writeFileSync(
      path.join(standaloneDir, 'manifest.json'),
      JSON.stringify({
        runtime: 'node',
        target: 'linux-x64',
        version: '0.30.8',
      }),
    );
    await expect(
      performStandaloneUpdate(standaloneDir, '0.30.9', {
        releaseTag: 'bun-aot-preview-v0.30.9',
      }),
    ).rejects.toThrow(
      'Release tag override is only supported for Bun AOT preview updates',
    );

    writeAotManifest('0.30.8');
    await expect(
      performStandaloneUpdate(standaloneDir, '0.30.9', {
        releaseTag: 'bun-aot-preview-v0.30.8-r2',
      }),
    ).rejects.toThrow('does not match target version 0.30.9');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
