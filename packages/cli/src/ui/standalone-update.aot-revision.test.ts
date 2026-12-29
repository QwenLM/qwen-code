/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  performStandaloneUpdate,
  prepareStandaloneUpdate,
} from './standalone-update.js';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/serve/support/utils/load-undici.js', () => ({
  loadUndici: async () => ({ fetch }),
}));

it
  .skipIf(process.platform === 'win32')
  .each<[string, string, string, boolean?]>([
    ['direct', '1.2.3', '1.0.0'],
    ['prepared', '1.2.3', '1.2.3'],
    ['direct', '1.2.3-preview.0', '1.0.0'],
    ['prepared', '1.2.3-preview.0', '1.2.3-preview.0'],
    ['prepared', '1.2.3', '1.2.4', true],
  ])(
  '%s arm64 AOT update to %s-r2 from %s',
  async (mode, version, installedVersion, skip = false) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('QWEN_REQUIRE_SIGNATURE', undefined);
    vi.stubEnv('QWEN_UPDATE_BASE_URL', undefined);
    const installed = path.join(root, 'installed');
    const archive = path.join(root, 'qwen-code');
    const manifest = {
      name: '@qwen-code/qwen-code',
      target: 'linux-arm64',
      runtime: 'bun',
      flavor: 'bun-aot-preview',
      version,
    };
    fs.mkdirSync(installed);
    fs.writeFileSync(
      path.join(installed, 'manifest.json'),
      JSON.stringify({
        ...manifest,
        version: installedVersion,
      }),
    );
    for (const [file, script] of Object.entries({
      'bun/bin/bun': `echo '{"runtime":"bun","platform":"linux","arch":"arm64"}'`,
      'lib/qwen-aot': `[ "$1" = --version ] && echo ${version}`,
      'bin/qwen': '[ "$1" = --help ]',
    })) {
      const executable = path.join(archive, file);
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, '#!/bin/sh\n' + script + '\n', {
        mode: 0o755,
      });
    }
    fs.writeFileSync(path.join(archive, 'lib/cli.js'), '');
    fs.writeFileSync(path.join(archive, 'lib/cli-entry.js'), '');
    fs.writeFileSync(
      path.join(archive, 'manifest.json'),
      JSON.stringify(manifest),
    );
    const file = path.join(root, 'release.tar.gz');
    await tar.c({ gzip: true, cwd: root, file }, ['qwen-code']);
    const hash = createHash('sha256')
      .update(fs.readFileSync(file))
      .digest('hex');
    const target = version + '-r2';
    const ossRelease = `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/bun-aot-preview-v${target}`;
    const release = `https://github.com/QwenLM/qwen-code/releases/download/bun-aot-preview-v${target}`;
    const filename = 'qwen-code-linux-arm64-bun-aot-preview.tar.gz';
    fetch.mockClear().mockImplementation(async (url: string) => {
      if (url === release + '/' + filename)
        return new Response(await fs.openAsBlob(file));
      if (url === release + '/SHA256SUMS')
        return new Response(hash + '  ' + filename + '\n');
      return new Response('', { status: 404 });
    });

    if (mode === 'prepared') {
      const pending = await prepareStandaloneUpdate(installed, target);
      expect(await pending.activate()).toBe('done');
    } else {
      await performStandaloneUpdate(installed, target);
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      ossRelease + '/' + filename,
      release + '/' + filename,
      ossRelease + '/SHA256SUMS',
      release + '/SHA256SUMS',
      ossRelease + '/SHA256SUMS.sig',
      release + '/SHA256SUMS.sig',
    ]);
    expect(fs.existsSync(path.join(installed, 'lib/qwen-aot'))).toBe(!skip);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
      ),
    ).toEqual(skip ? { ...manifest, version: installedVersion } : manifest);
  },
);
