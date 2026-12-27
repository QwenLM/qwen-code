/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { publishAssets } from '../verify-pr-assets.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'verify-assets-'));
  const file = join(dir, 'shot.png');
  writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  return {
    dir,
    options: {
      repo: 'bot/assets',
      branch: 'pr-assets',
      reviewedRepo: 'QwenLM/qwen-code',
      prefix: 'verify/pr1/77-1',
      files: [file],
    },
  };
}

const httpError = (status) =>
  Object.assign(new Error(`HTTP ${status}`), { status });

describe('verify-pr shared assets uploader', () => {
  it('creates the branch and retries a concurrent content write with its current blob SHA', () => {
    const { dir, options } = fixture();
    const calls = [];
    let puts = 0;
    const api = (method, endpoint, payload) => {
      calls.push({ method, endpoint, payload });
      if (endpoint === 'repos/bot/assets')
        return { private: false, default_branch: 'main' };
      if (endpoint.endsWith('/git/ref/heads/pr-assets')) throw httpError(404);
      if (endpoint.endsWith('/git/ref/heads/main'))
        return { object: { sha: 'b'.repeat(40) } };
      if (endpoint.endsWith('/git/refs')) return {};
      if (method === 'GET') {
        if (!puts) throw httpError(404);
        return { sha: 'c'.repeat(40) };
      }
      if (++puts === 1) throw httpError(409);
      return { commit: { sha: 'a'.repeat(40) } };
    };
    try {
      expect(publishAssets(options, api)).toBe(
        'https://raw.githubusercontent.com/bot/assets/' +
          'a'.repeat(40) +
          '/verify/pr1/77-1',
      );
      expect(calls.find((c) => c.method === 'POST').payload).toEqual({
        ref: 'refs/heads/pr-assets',
        sha: 'b'.repeat(40),
      });
      const writes = calls.filter((c) => c.method === 'PUT');
      expect(writes).toHaveLength(2);
      expect(writes[0].payload.sha).toBeUndefined();
      expect(writes[1].payload.sha).toBe('c'.repeat(40));
      expect(writes[1].payload.message).toContain(
        'Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>',
      );
      expect(
        calls.some((c) => c.method === 'DELETE' || c.method === 'PATCH'),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves an authentication failure without trying to create a branch', () => {
    const { dir, options } = fixture();
    const calls = [];
    try {
      expect(() =>
        publishAssets(options, (method, endpoint) => {
          calls.push(method);
          if (endpoint === 'repos/bot/assets')
            return { private: false, default_branch: 'main' };
          throw httpError(403);
        }),
      ).toThrow('HTTP 403');
      expect(calls).toEqual(['GET', 'GET']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses source-repository uploads before any API call', () => {
    const { dir, options } = fixture();
    try {
      expect(() =>
        publishAssets({ ...options, repo: 'qwenlm/QWEN-CODE' }, () => {
          throw new Error('Unexpected API call');
        }),
      ).toThrow('dedicated external assets repository');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows GIF files and higher file/size caps only when explicitly opted in', () => {
    const { dir, options } = fixture();
    const gif = join(dir, 'flow.gif');
    writeFileSync(gif, Buffer.from('474946383961', 'hex'));
    const api = (method, endpoint) => {
      if (endpoint === 'repos/bot/assets')
        return { private: false, default_branch: 'main' };
      if (endpoint.endsWith('/git/ref/heads/pr-assets')) return {};
      if (method === 'GET') throw httpError(404);
      return { commit: { sha: 'd'.repeat(40) } };
    };
    try {
      expect(() =>
        publishAssets({ ...options, files: [...options.files, gif] }, api),
      ).toThrow('PNG');
      expect(
        publishAssets(
          {
            ...options,
            files: [...options.files, gif],
            allowGif: true,
            maxFiles: 26,
            maxBytes: 3 * 1024 * 1024,
          },
          api,
        ),
      ).toBe(
        'https://raw.githubusercontent.com/bot/assets/' +
          'd'.repeat(40) +
          '/verify/pr1/77-1',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects file and size caps outside the [1, ceiling] range before any API call', () => {
    const { dir, options } = fixture();
    try {
      const rejected = [
        ['maxFiles', 27],
        ['maxFiles', 0],
        ['maxFiles', 1.5],
        ['maxBytes', 3 * 1024 * 1024 + 1],
      ];
      for (const [key, value] of rejected) {
        expect(() =>
          publishAssets({ ...options, [key]: value }, () => {
            throw new Error('Unexpected API call');
          }),
        ).toThrow(/must be an integer between 1 and /);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a GIF-named file whose bytes are not a GIF magic', () => {
    const { dir, options } = fixture();
    const fakeGif = join(dir, 'fake.gif');
    writeFileSync(fakeGif, Buffer.from('89504e470d0a1a0a', 'hex')); // PNG bytes
    try {
      expect(() =>
        publishAssets({ ...options, files: [fakeGif], allowGif: true }, () => {
          throw new Error('Unexpected API call');
        }),
      ).toThrow('Invalid GIF');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CLI forwards --max-files into the uploader cap', () => {
    const { dir, options } = fixture();
    const script = fileURLToPath(
      new URL('../verify-pr-assets.mjs', import.meta.url),
    );
    try {
      const res = spawnSync(
        process.execPath,
        [script, '--max-files', '27', options.files[0]],
        { encoding: 'utf8' },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(
        '--max-files must be an integer between 1 and 26',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
