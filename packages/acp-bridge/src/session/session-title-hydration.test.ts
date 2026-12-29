/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { hydrateRestoredTitle } from './session-title-hydration.js';

const WORKSPACE = '/work/hydration-workspace';

async function sidecarFixture(
  sessionId: string,
  setup: (sidecarPath: string) => Promise<void>,
): Promise<{ runtime: string; entry: { displayName?: string } }> {
  const runtime = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-title-hydration-'),
  );
  const service = new SessionService(WORKSPACE, { runtimeBaseDir: runtime });
  const transcriptPath = service.getSessionTranscriptPath(sessionId);
  await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
  await setup(sessionTitleSidecarPath(path.dirname(transcriptPath), sessionId));
  return { runtime, entry: {} };
}

describe('hydrateRestoredTitle', () => {
  it('recovers a persisted manual title into an unnamed entry', async () => {
    const sid = '550e8400-e29b-41d4-a716-446655440010';
    const { runtime, entry } = await sidecarFixture(sid, async (sidecar) => {
      writeSessionTitleSidecar(sidecar, 'Persisted manual', 'manual');
    });
    try {
      hydrateRestoredTitle(
        WORKSPACE,
        sid,
        { artifactSnapshotRuntimeBaseDir: runtime },
        entry,
      );
      expect(entry).toEqual({
        displayName: 'Persisted manual',
        displayNameSource: 'manual',
      });
    } finally {
      await fsp.rm(runtime, { recursive: true, force: true });
    }
  });

  it('leaves an entry that already has a title untouched', async () => {
    const sid = '550e8400-e29b-41d4-a716-446655440012';
    const { runtime } = await sidecarFixture(sid, async (sidecar) => {
      writeSessionTitleSidecar(sidecar, 'Persisted name', 'manual');
    });
    try {
      const entry = {
        displayName: 'Existing',
        displayNameSource: 'auto' as const,
      };
      hydrateRestoredTitle(
        WORKSPACE,
        sid,
        { artifactSnapshotRuntimeBaseDir: runtime },
        entry,
      );
      expect(entry).toEqual({
        displayName: 'Existing',
        displayNameSource: 'auto',
      });
    } finally {
      await fsp.rm(runtime, { recursive: true, force: true });
    }
  });

  it('leaves the entry unnamed when the sidecar is corrupt', async () => {
    const sid = '550e8400-e29b-41d4-a716-446655440011';
    const { runtime, entry } = await sidecarFixture(sid, async (sidecar) => {
      await fsp.writeFile(sidecar, '{"version":1,"displayName":');
    });
    try {
      hydrateRestoredTitle(
        WORKSPACE,
        sid,
        { artifactSnapshotRuntimeBaseDir: runtime },
        entry,
      );
      expect(entry.displayName).toBeUndefined();
    } finally {
      await fsp.rm(runtime, { recursive: true, force: true });
    }
  });

  it('treats legacy titles without a recorded source as manual', () => {
    const spy = vi
      .spyOn(SessionService.prototype, 'getSessionTitleInfo')
      .mockReturnValue({ title: 'Legacy custom title', source: undefined });
    try {
      const entry: {
        displayName?: string;
        displayNameSource?: 'auto' | 'manual';
      } = {};
      hydrateRestoredTitle(WORKSPACE, 'legacy-sid', {}, entry);
      expect(entry).toEqual({
        displayName: 'Legacy custom title',
        displayNameSource: 'manual',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves the entry unnamed when the title read throws', () => {
    const spy = vi
      .spyOn(SessionService.prototype, 'getSessionTitleInfo')
      .mockImplementation(() => {
        throw new Error('unreadable transcript');
      });
    try {
      const entry: {
        displayName?: string;
        displayNameSource?: 'auto' | 'manual';
      } = {};
      expect(() =>
        hydrateRestoredTitle(WORKSPACE, 'sid', {}, entry),
      ).not.toThrow();
      expect(entry).toEqual({});
    } finally {
      spy.mockRestore();
    }
  });

  it('records auto source for restored auto titles', () => {
    const spy = vi
      .spyOn(SessionService.prototype, 'getSessionTitleInfo')
      .mockReturnValue({ title: 'Auto title', source: 'auto' });
    try {
      const entry: {
        displayName?: string;
        displayNameSource?: 'auto' | 'manual';
      } = {};
      hydrateRestoredTitle(WORKSPACE, 'auto-sid', {}, entry);
      expect(entry).toEqual({
        displayName: 'Auto title',
        displayNameSource: 'auto',
      });
    } finally {
      spy.mockRestore();
    }
  });
});
