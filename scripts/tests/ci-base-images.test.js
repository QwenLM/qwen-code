/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  DEFAULT_MANIFEST_PATH,
  digestOfRawManifest,
  loadManifest,
  parseCliArgs,
  syncAll,
  syncImage,
  targetRefs,
  upstreamCandidates,
  validateManifest,
} from '../../.github/scripts/sync-ci-base-images.mjs';

const manifest = loadManifest(DEFAULT_MANIFEST_PATH);
const workflow = parse(
  readFileSync('.github/workflows/sync-ci-base-images.yml', 'utf8'),
);

describe('CI base image GHCR mirror manifest', () => {
  it('validates the checked-in manifest and pins existing consumer files', () => {
    expect(manifest.registryOwner).toBe('qwenlm');
    expect(manifest.mirrorPrefix).toBe('qwen-code-mirror');
    expect(manifest.images.length).toBeGreaterThanOrEqual(5);

    for (const entry of manifest.images) {
      for (const consumer of entry.consumers) {
        expect(existsSync(consumer)).toBe(true);
        const content = readFileSync(consumer, 'utf8');
        if (consumer === '.github/workflows/audio-capture-prebuilds.yml')
          continue;
        const { digested } = targetRefs(manifest, entry);
        if (consumer === 'Dockerfile') {
          expect(content.match(/^FROM \S+/gm)).toEqual([
            `FROM ${digested}`,
            `FROM ${digested}`,
          ]);
        } else {
          expect(content).toContain(digested);
        }
      }
    }
  });

  it('keeps audio-capture-prebuilds.yml canonical digest aligned with the manifest', () => {
    const entry = manifest.images.find((e) => e.id === 'node-22.22.3-bookworm');
    expect(entry).toBeDefined();
    const target = targetRefs(manifest, entry);
    const audioWorkflow = readFileSync(
      '.github/workflows/audio-capture-prebuilds.yml',
      'utf8',
    );
    expect(audioWorkflow).toContain(`${target.repo}@\${image_digest}`);
    expect(audioWorkflow).toContain(entry.digest);
    expect(audioWorkflow).not.toContain('image_tag}@${image_digest}');
  });

  it('rejects malformed digests, unsafe paths, and duplicate targets', () => {
    expect(() =>
      validateManifest({
        ...manifest,
        images: [{ ...manifest.images[0], digest: 'sha256:not-a-digest' }],
      }),
    ).toThrow(/Invalid digest/);

    expect(() =>
      validateManifest({
        ...manifest,
        images: [{ ...manifest.images[0], upstream: 'quay.io/foo/bar' }],
      }),
    ).toThrow(/upstream must start with/);

    expect(() =>
      validateManifest({
        ...manifest,
        images: [
          manifest.images[0],
          { ...manifest.images[0], id: 'duplicate-target' },
        ],
      }),
    ).toThrow(/Duplicate mirror target/);
  });
});

describe('sync-ci-base-images workflow contract', () => {
  it('only syncs on relevant main pushes or manual dispatch', () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      'push',
      'workflow_dispatch',
    ]);
    expect(workflow.on.push).toEqual({
      branches: ['main'],
      paths: [
        '.github/ci-base-images.json',
        '.github/scripts/sync-ci-base-images.mjs',
        '.github/workflows/sync-ci-base-images.yml',
      ],
    });
  });

  it('restricts execution to QwenLM/qwen-code with minimal packages:write permissions', () => {
    expect(workflow.permissions).toEqual({
      contents: 'read',
      packages: 'write',
    });
    expect(workflow.jobs.sync.if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' }}",
    );
    expect(workflow.jobs.sync['runs-on']).toBe('ubuntu-latest');
    expect(workflow.jobs.sync['timeout-minutes']).toBeLessThanOrEqual(60);

    const loginStep = workflow.jobs.sync.steps.find(
      (s) => s.name === 'Log in to GHCR',
    );
    expect(loginStep.run).toContain('--password-stdin');
    expect(loginStep.run).not.toContain('${{');

    const syncStep = workflow.jobs.sync.steps.find(
      (s) => s.name === 'Sync pinned CI base images to GHCR',
    );
    expect(syncStep.env).toEqual({
      IMAGE_FILTER: '${{ inputs.image }}',
      DRY_RUN: '${{ inputs.dry_run }}',
    });
    expect(syncStep.run).not.toContain('${{');
  });
});

describe('sync-ci-base-images helper', () => {
  const sampleManifest = {
    registryOwner: 'qwenlm',
    mirrorPrefix: 'qwen-code-mirror',
    images: [
      {
        id: 'node-22.22.3-bookworm',
        upstream: 'docker.io/library/node',
        upstreamTag: '22.22.3-bookworm',
        mirrorRepo: 'node',
        mirrorTag: '22.22.3-bookworm',
        digest: digestOfRawManifest(Buffer.from('manifest-v1')),
        consumers: ['.github/workflows/audio-capture-prebuilds.yml'],
      },
    ],
  };
  const entry = sampleManifest.images[0];
  const rawBytes = Buffer.from('manifest-v1');

  it('derives ordered upstream mirror candidates without tags', () => {
    expect(upstreamCandidates(entry)).toEqual([
      `mirror.gcr.io/library/node@${entry.digest}`,
      `public.ecr.aws/docker/library/node@${entry.digest}`,
      `docker.io/library/node@${entry.digest}`,
    ]);
  });

  it('skips copying when GHCR already holds the exact pinned manifest digest', () => {
    const calls = [];
    const runSkopeo = (args) => {
      calls.push(args);
      return { status: 0, stdout: rawBytes, stderr: Buffer.alloc(0) };
    };

    const result = syncImage(sampleManifest, entry, {
      runSkopeo,
      log: () => {},
    });
    expect(result.status).toBe('up-to-date');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('inspect');
  });

  it('falls back across upstream mirrors with --all --preserve-digests and verifies destination', () => {
    const calls = [];
    let copied = false;
    const runSkopeo = (args) => {
      calls.push(args);
      if (args[0] === 'inspect') {
        return copied
          ? { status: 0, stdout: rawBytes, stderr: Buffer.alloc(0) }
          : { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('404') };
      }
      if (args[0] === 'copy') {
        if (args[5].includes('mirror.gcr.io')) {
          return {
            status: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from('503 Service Unavailable'),
          };
        }
        copied = true;
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      return { status: 2, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const result = syncImage(sampleManifest, entry, {
      runSkopeo,
      log: () => {},
    });
    expect(result.status).toBe('synced');
    expect(result.source).toBe(
      `public.ecr.aws/docker/library/node@${entry.digest}`,
    );

    const copyCalls = calls.filter((c) => c[0] === 'copy');
    expect(copyCalls).toHaveLength(2);
    expect(copyCalls[1]).toEqual([
      'copy',
      '--all',
      '--preserve-digests',
      '--retry-times',
      '2',
      `docker://public.ecr.aws/docker/library/node@${entry.digest}`,
      'docker://ghcr.io/qwenlm/qwen-code-mirror/node:22.22.3-bookworm',
    ]);
  });

  it('fails loudly if post-copy destination digest does not match the pin', () => {
    let copied = false;
    const runSkopeo = (args) => {
      if (args[0] === 'inspect') {
        return copied
          ? {
              status: 0,
              stdout: Buffer.from('corrupted-manifest'),
              stderr: Buffer.alloc(0),
            }
          : { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('404') };
      }
      copied = true;
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    expect(() =>
      syncImage(sampleManifest, entry, { runSkopeo, log: () => {} }),
    ).toThrow(/Post-copy digest verification failed/);
  });

  it('never writes to GHCR during dry-run and validates CLI args / image filter', () => {
    const calls = [];
    const runSkopeo = (args) => {
      calls.push(args);
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('404') };
    };

    const results = syncAll(sampleManifest, {
      dryRun: true,
      runSkopeo,
      log: () => {},
    });
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('would-sync');
    expect(calls.every((c) => c[0] === 'inspect')).toBe(true);

    expect(() =>
      syncAll(sampleManifest, {
        dryRun: true,
        runSkopeo: () => ({
          status: null,
          error: new Error('spawnSync skopeo ENOENT'),
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
        }),
      }),
    ).toThrow(/skopeo inspect failed/);

    expect(() =>
      syncAll(sampleManifest, { imageId: 'nonexistent', runSkopeo }),
    ).toThrow(/Unknown image id/);

    expect(
      parseCliArgs(['--dry-run', '--image', 'node-22.22.3-bookworm']),
    ).toEqual({
      manifestPath: DEFAULT_MANIFEST_PATH,
      imageId: 'node-22.22.3-bookworm',
      dryRun: true,
    });
  });
});
