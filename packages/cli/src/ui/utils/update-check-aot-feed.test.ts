/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as runtimeInfo from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import * as installationInfo from '../../utils/installationInfo.js';
import {
  checkForUpdatesDetailed,
  fetchAotPreviewUpdateInfo,
} from './updateCheck.js';

const getPackageJson = vi.hoisted(() => vi.fn());
vi.mock('../../utils/package.js', () => ({
  getPackageJson,
}));

describe('Bun AOT preview update discovery', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.resetAllMocks();
    delete process.env['DEV'];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-check-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function setupInstalledAot(version = '0.30.8', target = 'linux-x64') {
    const installDir = path.join(tempDir, 'qwen-code');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'manifest.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version,
        target,
        runtime: 'bun',
        flavor: 'bun-aot-preview',
      }),
    );
    vi.spyOn(runtimeInfo, 'isBunRuntime').mockReturnValue(true);
    vi.stubGlobal('process', {
      ...process,
      execPath: path.join(installDir, 'lib', 'qwen-aot'),
    });
    vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
      packageManager: installationInfo.PackageManager.STANDALONE,
      isGlobal: true,
      isStandalone: true,
      standaloneDir: installDir,
    });
    getPackageJson.mockResolvedValue({
      name: '@qwen-code/qwen-code',
      version,
    });
    return installDir;
  }

  it('discovers a newer isolated bun-aot-preview release and preserves its revision tag', async () => {
    setupInstalledAot('0.30.8', 'linux-x64');
    const fetchGlobalNpm = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: 'v0.99.0',
            draft: false,
            prerelease: false,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
          {
            tag_name: 'bun-aot-preview-v0.31.0',
            draft: true,
            prerelease: true,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
          {
            tag_name: 'bun-aot-preview-v0.30.9',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
          {
            tag_name: 'bun-aot-preview-v0.30.9-r2',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
        ]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(fetchGlobalNpm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100',
    );
    expect(result).toEqual({
      status: 'update',
      info: {
        message: 'Qwen Code update available! 0.30.8 → 0.30.9',
        update: {
          current: '0.30.8',
          latest: '0.30.9',
          type: 'latest',
          name: '@qwen-code/qwen-code',
          releaseTag: 'bun-aot-preview-v0.30.9-r2',
        },
      },
    });
  });

  it('discovers a newer linux-arm64 bun-aot-preview release', async () => {
    setupInstalledAot('0.31.0', 'linux-arm64');
    const fetchGlobalNpm = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: 'bun-aot-preview-v0.31.1',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'qwen-code-linux-arm64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
        ]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(fetchGlobalNpm).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'update',
      info: {
        message: 'Qwen Code update available! 0.31.0 → 0.31.1',
        update: {
          current: '0.31.0',
          latest: '0.31.1',
          type: 'latest',
          name: '@qwen-code/qwen-code',
          releaseTag: 'bun-aot-preview-v0.31.1',
        },
      },
    });
  });

  it('reports up-to-date when no newer matching target release is published', async () => {
    setupInstalledAot('0.30.8', 'darwin-arm64');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: 'bun-aot-preview-v0.30.9',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
        ]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await checkForUpdatesDetailed(vi.fn());

    expect(result).toEqual({ status: 'up-to-date', currentVersion: '0.30.8' });
  });

  it('selects the highest revision across eligible pages', async () => {
    const page = (tag: string, link = '') =>
      new Response(
        JSON.stringify([
          {
            tag_name: tag,
            assets: [
              { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' },
              { name: 'SHA256SUMS' },
            ],
          },
        ]),
        { headers: { link } },
      );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        page(
          'bun-aot-preview-v0.30.9',
          '<https://api.github.com/repositories/42/releases?per_page=100&page=2>; rel="next"',
        ),
      )
      .mockResolvedValueOnce(page('bun-aot-preview-v0.30.9-r2'));
    vi.stubGlobal('fetch', fetchMock);

    const info = await fetchAotPreviewUpdateInfo(
      '@qwen-code/qwen-code',
      '0.30.8',
      'linux-x64',
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      'https://api.github.com/repositories/42/releases?per_page=100&page=2',
    );
    expect(info).toEqual({
      current: '0.30.8',
      latest: '0.30.9',
      type: 'latest',
      name: '@qwen-code/qwen-code',
      releaseTag: 'bun-aot-preview-v0.30.9-r2',
    });
  });

  it('surfaces GitHub API errors instead of falling back to npm', async () => {
    setupInstalledAot('0.30.8', 'linux-x64');
    const fetchGlobalNpm = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 403 })),
    );

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(fetchGlobalNpm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'error',
      currentVersion: '0.30.8',
    });
    if (result.status === 'error') {
      expect(result.error.message).toContain('HTTP 403');
    }
  });

  it('rejects cross-origin redirects from the GitHub releases feed', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: {
          location: 'https://evil.example/repos/QwenLM/qwen-code/releases',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchAotPreviewUpdateInfo('@qwen-code/qwen-code', '0.30.8', 'linux-x64'),
    ).rejects.toThrow('Invalid GitHub releases redirect');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
