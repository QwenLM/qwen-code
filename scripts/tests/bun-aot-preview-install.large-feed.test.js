/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const installer = path.resolve(
  'scripts/installation/install-bun-aot-preview.sh',
);
const hostTarget = `${process.platform}-${process.arch}`;
const supportsHostTarget =
  hostTarget === 'linux-x64' ||
  hostTarget === 'linux-arm64' ||
  hostTarget === 'darwin-arm64';
const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;

const roots = [];
afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop(), { recursive: true, force: true });
  }
});

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'qwen-aot-large-feed-'));
  roots.push(root);
  return root;
}

function put(file, content, executable = false) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

// GitHub serves releases?per_page=100 as one compressed line, and a live first
// page measures about 4 MB that is mostly release-notes text. This feed keeps
// that shape at 1.6 MB so the suite stays quick.
const PADDING_RELEASES = 40;
const BODY_PADDING_REPEATS = 700;
const NEWEST_TAG = 'bun-aot-preview-v0.99.0';

// Release notes are writable by anyone who can publish a release, so the body
// carries the shapes discovery must ignore: escaped quotes, a trailing
// backslash, and a blob shaped exactly like a higher-versioned release object.
function hostileBody(label) {
  const spoofed =
    `{"tag_name":"bun-aot-preview-v99.99.99","draft":false,` +
    `"assets":[{"name":"${archiveName}","state":"uploaded"},` +
    `{"name":"SHA256SUMS","state":"uploaded"}]}`;
  return [
    `## Notes for ${label}`,
    'Quoted "identifier", an escaped \\"quote\\", and a trailing backslash \\\\',
    spoofed,
    '- item with a colon: value, a brace { and a bracket [',
    'Padding so the release notes reach a realistic size. '.repeat(
      BODY_PADDING_REPEATS,
    ),
  ].join('\n');
}

function release(
  tag,
  { draft = false, withArchive = true, withSums = true } = {},
) {
  const assets = [];
  if (withArchive) {
    assets.push({ name: archiveName, state: 'uploaded' });
  }
  if (withSums) {
    assets.push({ name: 'SHA256SUMS', state: 'uploaded' });
  }
  return {
    url: 'https://api.github.com/repos/QwenLM/qwen-code/releases/1',
    tag_name: tag,
    draft,
    prerelease: false,
    body: hostileBody(tag),
    assets,
  };
}

function buildFeed() {
  const releases = [];
  for (let index = 0; index < PADDING_RELEASES; index += 1) {
    releases.push(release(`v0.${index}.0`));
  }
  // Four tags that all outrank NEWEST_TAG, each rejected for its own reason.
  releases.push(release('bun-aot-preview-v9.99.99', { draft: true }));
  releases.push(release('bun-aot-preview-v9.99.98', { withSums: false }));
  releases.push(release('bun-aot-preview-v9.99.97', { withArchive: false }));
  // Otherwise a complete release whose only defect is the leading zero, which
  // compares as 1.0.0 and so would win outright if discovery ever stopped
  // requiring canonical numeric components.
  releases.push(release('bun-aot-preview-v1.00.0'));
  releases.push(release(NEWEST_TAG));
  return JSON.stringify(releases);
}

describe.skipIf(process.platform === 'win32' || !supportsHostTarget)(
  'install-bun-aot-preview.sh discovery on a live-sized release feed',
  () => {
    it('resolves the newest preview tag from a multi-megabyte single-line feed', () => {
      const root = makeRoot();
      const installDir = path.join(root, 'aot-large-feed-dir');
      const feed = buildFeed();
      expect(feed.includes('\n')).toBe(false);
      expect(feed.length).toBeGreaterThan(1_000_000);

      const feedFile = path.join(root, 'releases.json');
      writeFileSync(feedFile, feed);

      const fakeBin = path.join(root, 'fake-bin');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
set -eu
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D|-H|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  https://api.github.com/*) cp '${feedFile}' "$out"; exit 0 ;;
esac
exit 22
`,
        true,
      );

      const started = Date.now();
      const result = spawnSync('sh', [installer, '--dir', installDir], {
        encoding: 'utf8',
        timeout: 120_000,
        env: {
          PATH: `${fakeBin}:${process.env.PATH}`,
          HOME: path.join(root, 'home'),
          LC_ALL: 'C',
        },
      });
      const elapsedMs = Date.now() - started;

      expect(result.error, String(result.error)).toBe(undefined);
      expect(result.signal, result.stderr).toBe(null);
      // The fake downloader refuses the archive on purpose: discovery is what
      // is under test, and it reports the tag it settled on before fetching.
      expect(result.stderr).not.toContain('invalid GitHub releases response');
      expect(result.stdout).toContain(`resolved: ${NEWEST_TAG}`);
      expect(result.stderr).toContain('download failed');

      // An awk that re-measures its source string on every substr() call --
      // the one macOS ships -- turns a per-character scan of this feed into
      // tens of seconds, while stepping over string values wholesale stays
      // near instant. Linux CI runs gawk/mawk, where both shapes are linear,
      // so this ceiling is the cross-awk guard, not something CI alone enforces.
      expect(
        elapsedMs,
        `release feed discovery took ${elapsedMs}ms`,
      ).toBeLessThan(10_000);
    });
  },
);
