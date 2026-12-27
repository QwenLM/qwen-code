/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPassSidecarTracker,
  probeSidecarPathAsync,
  replayEntrySidecarMatches,
  resetSidecarDirIndexCache,
} from './usage-history-sidecar.js';
import { sessionTelemetrySidecarPathForTranscript } from './session-telemetry-sidecar.js';

describe('usage-history-sidecar directory prefetch policy', () => {
  let root: string;
  let chatsDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-sidecar-prefetch-'));
    chatsDir = path.join(root, 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    resetSidecarDirIndexCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetSidecarDirIndexCache();
    await rm(root, { recursive: true, force: true });
  });

  function plantTranscript(name: string): string {
    const filePath = path.join(chatsDir, `${name}.jsonl`);
    fs.writeFileSync(filePath, '{}\n');
    return filePath;
  }

  it('probes sidecars per-file without readdir for small directory slices (<= 8 paths)', async () => {
    const paths = Array.from({ length: 8 }, (_, i) =>
      plantTranscript(`small-${i}`),
    );
    const withSidecar = sessionTelemetrySidecarPathForTranscript(paths[0]!);
    fs.writeFileSync(withSidecar, `${JSON.stringify({ tokens: 100 })}\n`);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const tracker = createPassSidecarTracker();
    await tracker.prefetch(paths);

    expect(
      readdirSpy.mock.calls.filter(([dir]) => String(dir) === chatsDir),
    ).toHaveLength(0);
    expect(tracker.has(paths[0]!)).toBe(true);
    expect(tracker.has(paths[1]!)).toBe(false);
    expect(tracker.probe(paths[0]!).stamp?.size).toBe(
      fs.statSync(withSidecar).size,
    );
  });

  it('uses per-file sidecar lstat for a fresh >8-path directory instead of re-reading chatsDir', async () => {
    const paths = Array.from({ length: 10 }, (_, i) =>
      plantTranscript(`large-${i}`),
    );
    const withSidecar = sessionTelemetrySidecarPathForTranscript(paths[0]!);
    fs.writeFileSync(withSidecar, `${JSON.stringify({ tokens: 100 })}\n`);

    const firstReaddirSpy = vi.spyOn(fs.promises, 'readdir');
    const coldTracker = createPassSidecarTracker();
    await coldTracker.prefetch(paths);
    expect(
      firstReaddirSpy.mock.calls.filter(([dir]) => String(dir) === chatsDir),
    ).toHaveLength(1);
    expect(coldTracker.has(paths[0]!)).toBe(true);
    expect(coldTracker.has(paths[1]!)).toBe(false);

    // Same fresh directory metadata is inside the racy-mtime window: warm
    // prefetch must fall back to per-file lstat with zero readdir calls.
    firstReaddirSpy.mockClear();
    const warmTracker = createPassSidecarTracker();
    await warmTracker.prefetch(paths);
    expect(
      firstReaddirSpy.mock.calls.filter(([dir]) => String(dir) === chatsDir),
    ).toHaveLength(0);
    expect(warmTracker.has(paths[0]!)).toBe(true);
    expect(warmTracker.probe(paths[0]!).stamp?.size).toBe(
      fs.statSync(withSidecar).size,
    );

    // Appending to the sidecar does not change chatsDir mtime; the per-file
    // fallback still observes the updated stamp.
    fs.appendFileSync(withSidecar, `${JSON.stringify({ tokens: 200 })}\n`);
    const updatedSize = fs.statSync(withSidecar).size;
    const updatedTracker = createPassSidecarTracker();
    await updatedTracker.prefetch([paths[0]!]);
    expect(updatedTracker.probe(paths[0]!).stamp?.size).toBe(updatedSize);
  });

  it('uses the directory index and collects session ids at the 9-path boundary', async () => {
    const paths = Array.from({ length: 9 }, (_, i) =>
      plantTranscript(`boundary-${i}`),
    );
    const withSidecar = sessionTelemetrySidecarPathForTranscript(paths[0]!);
    fs.writeFileSync(withSidecar, `${JSON.stringify({ tokens: 100 })}\n`);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const tracker = createPassSidecarTracker();
    const collected = new Set<string>();
    await tracker.prefetch(paths, collected);

    expect(
      readdirSpy.mock.calls.filter(([dir]) => String(dir) === chatsDir),
    ).toHaveLength(1);
    expect(collected).toEqual(new Set(['boundary-0']));
    expect(tracker.has(paths[0]!)).toBe(true);
    expect(tracker.has(paths[1]!)).toBe(false);
  });

  it('classifies missing, regular, and directory sidecar paths fail-closed', async () => {
    const missingTranscript = plantTranscript('missing-sidecar');
    expect(await probeSidecarPathAsync(missingTranscript)).toEqual({
      exists: false,
      mtimeMs: undefined,
      stamp: undefined,
    });

    const regularTranscript = plantTranscript('regular-sidecar');
    const regularSidecar =
      sessionTelemetrySidecarPathForTranscript(regularTranscript);
    fs.writeFileSync(regularSidecar, `${JSON.stringify({ tokens: 100 })}\n`);
    const expectedMtimeMs = fs.lstatSync(regularSidecar).mtimeMs;
    const regularProbe = await probeSidecarPathAsync(regularTranscript);
    expect(regularProbe.exists).toBe(true);
    expect(regularProbe.mtimeMs).toBeCloseTo(expectedMtimeMs, 3);
    expect(regularProbe.stamp).toBeDefined();
    expect(
      replayEntrySidecarMatches(
        { sidecarStamp: regularProbe.stamp },
        regularProbe,
      ),
    ).toBe(true);
    expect(replayEntrySidecarMatches({}, regularProbe)).toBe(false);

    const directoryTranscript = plantTranscript('directory-sidecar');
    fs.mkdirSync(sessionTelemetrySidecarPathForTranscript(directoryTranscript));
    const directoryProbe = await probeSidecarPathAsync(directoryTranscript);
    expect(directoryProbe).toEqual({
      exists: true,
      mtimeMs: undefined,
      stamp: undefined,
    });
    expect(replayEntrySidecarMatches({}, directoryProbe)).toBe(false);
    expect(
      replayEntrySidecarMatches(
        { sidecarStamp: regularProbe.stamp },
        directoryProbe,
      ),
    ).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'classifies valid and dangling symlinks at the sidecar path as uncacheable',
    async () => {
      const target = path.join(root, 'target.json');
      fs.writeFileSync(target, '{}\n');

      const validLinkTranscript = plantTranscript('valid-link-sidecar');
      fs.symlinkSync(
        target,
        sessionTelemetrySidecarPathForTranscript(validLinkTranscript),
      );
      const validProbe = await probeSidecarPathAsync(validLinkTranscript);
      expect(validProbe).toEqual({
        exists: true,
        mtimeMs: undefined,
        stamp: undefined,
      });

      const danglingTranscript = plantTranscript('dangling-link-sidecar');
      fs.symlinkSync(
        path.join(root, 'nonexistent-target.json'),
        sessionTelemetrySidecarPathForTranscript(danglingTranscript),
      );
      const danglingProbe = await probeSidecarPathAsync(danglingTranscript);
      expect(danglingProbe).toEqual({
        exists: true,
        mtimeMs: undefined,
        stamp: undefined,
      });
    },
  );
});
