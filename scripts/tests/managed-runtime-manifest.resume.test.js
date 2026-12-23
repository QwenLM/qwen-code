/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_RELATIVE_PATH,
  assertDraftsCompatibleWithRuntimePin,
  buildRuntimePinMarker,
  computeManagedRuntimeInputKey,
  inspectRuntimePinMarker,
  parseRuntimePinMarker,
  resolveReusableManagedRuntime,
  sha256Text,
} from '../../.github/scripts/managed-runtime-manifest.mjs';

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileDeep(root, relPath, content) {
  const full = join(root, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeZip(tag) {
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from(`fake-jar-${tag}`),
  ]);
}

function makeFetch(routes) {
  return async (url, init = {}) => {
    const key = `${(init.method ?? 'GET').toUpperCase()} ${url}`;
    const entry = routes[key];
    if (!entry) return new Response('not found', { status: 404 });
    if (entry.json !== undefined) {
      return new Response(JSON.stringify(entry.json), {
        status: entry.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const buf = Buffer.isBuffer(entry.body)
      ? entry.body
      : Buffer.from(entry.body ?? '');
    return new Response(init.method === 'HEAD' ? null : buf, {
      status: entry.status ?? 200,
      headers: { 'content-length': String(buf.length) },
    });
  };
}

function initRepo() {
  const dir = makeTempDir('p3-resume-repo-');
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.hooksPath', join(dir, '.no-hooks'));
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  writeFileDeep(dir, 'packages/managed-agent-server/pom.xml', '<project/>');
  writeFileDeep(dir, 'packages/sdk-java/qwencode/pom.xml', '<project/>');
  writeFileDeep(
    dir,
    MANIFEST_RELATIVE_PATH,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion: null,
        serverSha256: null,
      },
      null,
      2,
    )}\n`,
  );
  writeFileDeep(dir, 'scripts/managed-runtime-release.js', 'export {};\n');
  writeFileDeep(
    dir,
    '.github/scripts/run-release-step.sh',
    '#!/usr/bin/env bash\ncase "$1" in\n  build-managed-runtime)\n    echo v1\n    ;;\nesac\n',
  );
  git('add', '.');
  git('commit', '-q', '--no-verify', '-m', 'init');
  const sha = git('rev-parse', 'HEAD');
  const key = computeManagedRuntimeInputKey({
    root: dir,
    ref: sha,
    workflowRoot: dir,
    requireUnpinned: true,
  }).key;
  return { dir, sha, key };
}

describe('Managed runtime P3 resume-window pin consistency (P2-1 & P2-2)', () => {
  it('inspects runtime pin markers without tripping on prose mentions while rejecting malformed/duplicate comments', () => {
    const inputKey = 'a'.repeat(64);
    const jarSha = 'b'.repeat(64);
    const valid = buildRuntimePinMarker({
      version: '0.30.10',
      inputKey,
      jarSha256: jarSha,
    });

    // Plain prose mentioning qwen-managed-runtime-pin in release notes must not trigger invalid status.
    expect(
      inspectRuntimePinMarker(
        '## Highlights\n- Hardens qwen-managed-runtime-pin handling.\n',
      ),
    ).toEqual({ status: 'absent' });
    expect(inspectRuntimePinMarker(`Notes\n\n${valid}\n`)).toEqual({
      status: 'valid',
      marker: { version: '0.30.10', inputKey, jarSha256: jarSha },
    });
    expect(
      inspectRuntimePinMarker('Notes\n<!-- qwen-managed-runtime-pin: broken'),
    ).toEqual({ status: 'invalid', reason: 'malformed' });
    expect(
      inspectRuntimePinMarker(
        `${valid}\n<!-- qwen-managed-runtime-pin: broken -->`,
      ),
    ).toEqual({ status: 'invalid', reason: 'duplicate' });
    expect(
      parseRuntimePinMarker(
        `${valid}\n<!-- qwen-managed-runtime-pin: broken -->`,
        '0.30.10',
      ),
    ).toBeNull();
  });

  it('enforces full draft pin-compatibility matrix across fresh, reuse, and legacy resumes', () => {
    const inputKey = 'e'.repeat(64);
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const jarName = 'qwen-managed-agent-server-0.31.2.jar';
    const shaName = `${jarName}.sha256`;
    const reuseMarkerA = buildRuntimePinMarker({
      version: '0.31.0',
      inputKey,
      jarSha256: shaA,
    });
    const freshMarkerA = buildRuntimePinMarker({
      version: '0.31.2',
      inputKey,
      jarSha256: shaA,
    });

    // Empty workflow-owned draft without marker or runtime assets is safe to replace.
    expect(
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 1,
            draft: true,
            tag_name: 'v0.31.2',
            body: 'notes',
            assets: [],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toEqual({ checked: true, matchedDraftCount: 1 });

    // Reuse draft with matching pin is safe to resume.
    expect(
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 2,
            draft: true,
            tag_name: 'v0.31.2',
            body: reuseMarkerA,
            assets: [],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.0',
        expectedServerSha256: shaA,
      }),
    ).toEqual({ checked: true, matchedDraftCount: 1 });

    // Reuse draft switching to another reuse candidate OR switching to fresh build must fail closed.
    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 3,
            draft: true,
            tag_name: 'v0.31.2',
            body: reuseMarkerA,
            assets: [],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.1',
        expectedServerSha256: shaB,
      }),
    ).toThrow(
      /already pins reused Managed runtime 0\.31\.0 .* preserving the draft/,
    );
    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 4,
            draft: true,
            tag_name: 'v0.31.2',
            body: reuseMarkerA,
            assets: [],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaB,
      }),
    ).toThrow(/already pins reused Managed runtime 0\.31\.0/);

    // Fresh draft with matching marker and matching asset digests is safe to resume.
    expect(
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 5,
            draft: true,
            tag_name: 'v0.31.2',
            body: freshMarkerA,
            assets: [
              { name: jarName, digest: `sha256:${shaA}` },
              {
                name: shaName,
                digest: `sha256:${sha256Text(`${shaA}  ${jarName}\n`)}`,
              },
            ],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toEqual({ checked: true, matchedDraftCount: 1 });

    // Fresh draft with drifted rebuild SHA-256, mismatched asset digest, or unverified legacy JAR fails closed.
    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 6,
            draft: true,
            tag_name: 'v0.31.2',
            body: freshMarkerA,
            assets: [{ name: jarName, digest: `sha256:${shaA}` }],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaB,
      }),
    ).toThrow(/differs from this rebuild/);

    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 7,
            draft: true,
            tag_name: 'v0.31.2',
            body: freshMarkerA,
            assets: [{ name: jarName, digest: `sha256:${shaB}` }],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toThrow(/carries .* with digest/);

    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 8,
            draft: true,
            tag_name: 'v0.31.2',
            body: freshMarkerA,
            assets: [
              { name: jarName, digest: `sha256:${shaA}` },
              { name: shaName, digest: `sha256:${'f'.repeat(64)}` },
            ],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toThrow(/carries .*\.sha256 with digest/);

    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 9,
            draft: true,
            tag_name: 'v0.31.2',
            body: 'no marker',
            assets: [{ name: jarName }],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toThrow(/without a verified SHA-256 matching this rebuild/);

    // Unmarked legacy draft whose JAR digest explicitly matches rebuild SHA-256 is allowed.
    expect(
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 10,
            draft: true,
            tag_name: 'v0.31.2',
            body: 'legacy P1 draft',
            assets: [{ name: jarName, digest: `sha256:${shaA}` }],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toEqual({ checked: true, matchedDraftCount: 1 });

    // Malformed pin marker on draft always fails closed.
    expect(() =>
      assertDraftsCompatibleWithRuntimePin({
        drafts: [
          {
            id: 11,
            draft: true,
            tag_name: 'v0.31.2',
            body: '<!-- qwen-managed-runtime-pin: broken -->',
            assets: [],
          },
        ],
        releaseTag: 'v0.31.2',
        releaseVersion: '0.31.2',
        expectedRuntimeVersion: '0.31.2',
        expectedServerSha256: shaA,
      }),
    ).toThrow(/invalid Managed runtime pin marker \(malformed\)/);
  });

  it('locks resolveReusableManagedRuntime to the existing reuse draft pin when drafts are visible', async () => {
    const { dir, sha, key } = initRepo();
    const jarA = makeFakeZip('0.31.0');
    const shaA = sha256(jarA);
    const jarB = makeFakeZip('0.31.1');
    const shaB = sha256(jarB);
    const nameA = 'qwen-managed-agent-server-0.31.0.jar';
    const nameB = 'qwen-managed-agent-server-0.31.1.jar';
    const markerA = buildRuntimePinMarker({
      version: '0.31.0',
      inputKey: key,
      jarSha256: shaA,
    });
    const markerB = buildRuntimePinMarker({
      version: '0.31.1',
      inputKey: key,
      jarSha256: shaB,
    });
    const releasesUrl =
      'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100';
    const ghA = `https://github.com/QwenLM/qwen-code/releases/download/v0.31.0`;
    const ghB = `https://github.com/QwenLM/qwen-code/releases/download/v0.31.1`;

    const baseReleases = [
      {
        id: 100,
        draft: true,
        tag_name: 'v0.31.2',
        body: `Attempt 1 reuse draft\n\n${markerA}\n`,
        assets: [],
      },
      {
        id: 99,
        draft: false,
        prerelease: false,
        tag_name: 'v0.31.1',
        body: markerB,
        assets: [
          { name: nameB, size: jarB.length, digest: `sha256:${shaB}` },
          { name: `${nameB}.sha256`, size: 100 },
        ],
      },
      {
        id: 98,
        draft: false,
        prerelease: false,
        tag_name: 'v0.31.0',
        body: markerA,
        assets: [
          { name: nameA, size: jarA.length, digest: `sha256:${shaA}` },
          { name: `${nameA}.sha256`, size: 100 },
        ],
      },
    ];

    const resolved = await resolveReusableManagedRuntime({
      root: dir,
      ref: sha,
      workflowRoot: dir,
      npmTag: 'latest',
      releaseTag: 'v0.31.2',
      releaseVersion: '0.31.2',
      repo: 'QwenLM/qwen-code',
      verifyOss: false,
      fetchImpl: makeFetch({
        [releasesUrl]: { json: baseReleases },
        [`GET ${ghA}/${nameA}.sha256`]: { body: `${shaA}  ${nameA}\n` },
        [`HEAD ${ghA}/${nameA}`]: { body: jarA },
        [`GET ${ghB}/${nameB}.sha256`]: { body: `${shaB}  ${nameB}\n` },
        [`HEAD ${ghB}/${nameB}`]: { body: jarB },
      }),
      logger: () => {},
    });
    // Even though v0.31.1 is newer and eligible, the visible draft locks reuse to v0.31.0 / shaA.
    expect(resolved).toEqual({
      runtimeVersion: '0.31.0',
      serverSha256: shaA,
      assetSize: jarA.length,
      inputKey: key,
    });

    // If the locked candidate v0.31.0 is unavailable, discovery must NOT silently switch to v0.31.1.
    const unavailable = await resolveReusableManagedRuntime({
      root: dir,
      ref: sha,
      workflowRoot: dir,
      npmTag: 'latest',
      releaseTag: 'v0.31.2',
      releaseVersion: '0.31.2',
      repo: 'QwenLM/qwen-code',
      verifyOss: false,
      fetchImpl: makeFetch({
        [releasesUrl]: { json: baseReleases },
        [`GET ${ghB}/${nameB}.sha256`]: { body: `${shaB}  ${nameB}\n` },
        [`HEAD ${ghB}/${nameB}`]: { body: jarB },
      }),
      logger: () => {},
    });
    expect(unavailable).toBeNull();
  });
});
