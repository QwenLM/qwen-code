/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  aotPreviewArchiveName,
  formatAotPreviewTag,
  parseAotPreviewTag,
  parseNextReleasesPageUrl,
  selectLatestAotPreviewRelease,
} from './aot-preview-release.js';

describe('aot-preview-release', () => {
  describe('parseAotPreviewTag', () => {
    it('parses base and revised isolated preview tags', () => {
      expect(parseAotPreviewTag('bun-aot-preview-v0.30.8')).toEqual({
        tag: 'bun-aot-preview-v0.30.8',
        version: '0.30.8',
        revision: 0,
      });
      expect(parseAotPreviewTag('bun-aot-preview-v0.30.8-r2')).toEqual({
        tag: 'bun-aot-preview-v0.30.8-r2',
        version: '0.30.8',
        revision: 2,
      });
      expect(
        parseAotPreviewTag('bun-aot-preview-v0.30.9-preview.1-r10'),
      ).toEqual({
        tag: 'bun-aot-preview-v0.30.9-preview.1-r10',
        version: '0.30.9-preview.1',
        revision: 10,
      });
    });

    it.each([
      'v0.30.8',
      'desktop-v0.30.8',
      'bun-aot-preview-0.30.8',
      'bun-aot-preview-v0.30.8-r0',
      'bun-aot-preview-v0.30.8-r',
      'bun-aot-preview-v0.30.8-r2-r3',
      'bun-aot-preview-v0.30.8+build.1',
      'bun-aot-preview-v01.0.0',
      'bun-aot-preview-v0.30.8/../../evil',
    ])('rejects non-conforming tag %s', (tag) => {
      expect(parseAotPreviewTag(tag)).toBeNull();
    });
  });

  describe('formatAotPreviewTag', () => {
    it('formats valid versions with the isolated prefix', () => {
      expect(formatAotPreviewTag('0.30.8')).toBe('bun-aot-preview-v0.30.8');
      expect(formatAotPreviewTag('v0.30.8-preview.0')).toBe(
        'bun-aot-preview-v0.30.8-preview.0',
      );
      expect(formatAotPreviewTag('0.30.8-r2')).toBe(
        'bun-aot-preview-v0.30.8-r2',
      );
    });

    it.each(['0.30.8-r0', '0.30.8-r', 'latest', '0.30.8+meta'])(
      'rejects invalid or reserved-suffix version %s',
      (version) => {
        expect(() => formatAotPreviewTag(version)).toThrow(
          'Invalid Bun AOT preview version',
        );
      },
    );
  });

  describe('aotPreviewArchiveName', () => {
    it('returns the expected archive name for supported targets', () => {
      expect(aotPreviewArchiveName('linux-x64')).toBe(
        'qwen-code-linux-x64-bun-aot-preview.tar.gz',
      );
      expect(aotPreviewArchiveName('linux-arm64')).toBe(
        'qwen-code-linux-arm64-bun-aot-preview.tar.gz',
      );
      expect(aotPreviewArchiveName('darwin-arm64')).toBe(
        'qwen-code-darwin-arm64-bun-aot-preview.tar.gz',
      );
    });

    it('rejects unsupported targets', () => {
      expect(() => aotPreviewArchiveName('win-x64')).toThrow(
        'Unsupported Bun AOT preview target',
      );
    });
  });

  describe('selectLatestAotPreviewRelease', () => {
    const linuxAssets = [
      { name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz', state: 'uploaded' },
      { name: 'SHA256SUMS', state: 'uploaded' },
    ];

    it('selects the highest semver and highest revision with matching target and SHA256SUMS', () => {
      const releases = [
        // Stable CLI release — must be ignored
        {
          tag_name: 'v0.99.0',
          draft: false,
          prerelease: false,
          assets: linuxAssets,
        },
        // Draft AOT release — must be ignored
        {
          tag_name: 'bun-aot-preview-v0.31.0',
          draft: true,
          prerelease: true,
          assets: linuxAssets,
        },
        // Missing SHA256SUMS — must be ignored
        {
          tag_name: 'bun-aot-preview-v0.30.10',
          draft: false,
          prerelease: true,
          assets: [{ name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz' }],
        },
        // Wrong target — must be ignored for linux-x64
        {
          tag_name: 'bun-aot-preview-v0.30.11',
          draft: false,
          prerelease: true,
          assets: [
            { name: 'qwen-code-darwin-arm64-bun-aot-preview.tar.gz' },
            { name: 'qwen-code-linux-arm64-bun-aot-preview.tar.gz' },
            { name: 'SHA256SUMS' },
          ],
        },
        // Incomplete upload state — must be ignored
        {
          tag_name: 'bun-aot-preview-v0.30.12',
          draft: false,
          prerelease: true,
          assets: [
            {
              name: 'qwen-code-linux-x64-bun-aot-preview.tar.gz',
              state: 'starter',
            },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        {
          tag_name: 'bun-aot-preview-v0.30.9',
          draft: false,
          prerelease: true,
          assets: linuxAssets,
        },
        {
          tag_name: 'bun-aot-preview-v0.30.9-r2',
          draft: false,
          prerelease: true,
          assets: linuxAssets,
        },
        {
          tag_name: 'bun-aot-preview-v0.30.8',
          draft: false,
          prerelease: true,
          assets: linuxAssets,
        },
      ];

      expect(selectLatestAotPreviewRelease(releases, 'linux-x64')).toEqual({
        tag: 'bun-aot-preview-v0.30.9-r2',
        version: '0.30.9',
        revision: 2,
      });
      expect(selectLatestAotPreviewRelease(releases, 'linux-arm64')).toEqual({
        tag: 'bun-aot-preview-v0.30.11',
        version: '0.30.11',
        revision: 0,
      });
      expect(selectLatestAotPreviewRelease(releases, 'darwin-arm64')).toEqual({
        tag: 'bun-aot-preview-v0.30.11',
        version: '0.30.11',
        revision: 0,
      });
    });

    it('returns null when no matching release exists', () => {
      expect(selectLatestAotPreviewRelease([], 'linux-x64')).toBeNull();
    });

    it('throws on non-array responses', () => {
      expect(() =>
        selectLatestAotPreviewRelease({ message: 'rate limited' }, 'linux-x64'),
      ).toThrow('Invalid GitHub releases response');
    });
  });

  describe('parseNextReleasesPageUrl', () => {
    const origin = 'https://api.github.com';
    const pathname = '/repos/QwenLM/qwen-code/releases';

    it('accepts GitHub API rel=next links on the same origin and releases path', () => {
      const next = parseNextReleasesPageUrl(
        '<https://api.github.com/repositories/12345/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/12345/releases?per_page=100&page=5>; rel="last"',
        origin,
        pathname,
      );
      expect(next?.href).toBe(
        'https://api.github.com/repositories/12345/releases?per_page=100&page=2',
      );
    });

    it.each([
      null,
      '<https://api.github.com/repos/QwenLM/qwen-code/releases?page=1>; rel="prev"',
      '<https://evil.example/repos/QwenLM/qwen-code/releases?page=2>; rel="next"',
      '<http://api.github.com/repos/QwenLM/qwen-code/releases?page=2>; rel="next"',
      '<https://api.github.com/repos/other/repo/releases?page=2>; rel="next"',
    ])('rejects or ignores link header %s', (header) => {
      expect(parseNextReleasesPageUrl(header, origin, pathname)).toBeNull();
    });
  });
});
