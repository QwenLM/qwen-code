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
});
