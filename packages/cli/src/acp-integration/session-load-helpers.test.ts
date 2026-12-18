/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionLocation } from '@qwen-code/qwen-code-core';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { clearSettingsCacheForTesting } from '../config/settings-cache.js';
import {
  clearChatsDirIndexCacheForTesting,
  createSessionRestoreDiagnosticProfiler,
  loadSessionSettingsForRestore,
  resolvePersistedSessionIdForRestoreCached,
  SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS,
  type RestoreSessionLookupService,
} from './session-load-helpers.js';

const SESSION_A = '11111111-2222-4333-8444-555555555555';
const SESSION_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('session-load-helpers', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearChatsDirIndexCacheForTesting();
    clearSettingsCacheForTesting();
  });

  afterEach(() => {
    clearChatsDirIndexCacheForTesting();
    clearSettingsCacheForTesting();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('loadSessionSettingsForRestore', () => {
    it('reuses cached settings for the same workspace and invalidates immediately when settings.json changes', () => {
      const workspace = makeTempDir('qwen-s6-settings-');
      const qwenDir = path.join(workspace, '.qwen');
      const settingsPath = path.join(qwenDir, 'settings.json');
      fs.mkdirSync(qwenDir, { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ $version: 4, model: { name: 'model-v1' } }),
        'utf8',
      );

      const first = loadSessionSettingsForRestore(
        workspace,
        path.join(workspace, '.'),
      );
      const second = loadSessionSettingsForRestore(workspace, workspace);
      expect(second).toBe(first);
      expect(second.workspace.settings.model?.name).toBe('model-v1');

      // Mutate settings.json with a distinct content size + mtime to ensure
      // deterministic invalidation.
      const nextTime = new Date(Date.now() + 2_000);
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ $version: 4, model: { name: 'model-v2-updated' } }),
        'utf8',
      );
      fs.utimesSync(settingsPath, nextTime, nextTime);

      const third = loadSessionSettingsForRestore(workspace, workspace);
      expect(third).not.toBe(first);
      expect(third.workspace.settings.model?.name).toBe('model-v2-updated');
    });

    it('keeps foreign workspace .env isolated when loadDir differs from daemonRoot', () => {
      const daemonRoot = makeTempDir('qwen-s6-daemon-root-');
      const foreignDir = makeTempDir('qwen-s6-foreign-');
      const envKey = 'QWEN_S6_FOREIGN_ISOLATION_TEST_VAR';
      delete process.env[envKey];
      fs.writeFileSync(
        path.join(foreignDir, '.env'),
        `${envKey}=should_not_leak\n`,
        'utf8',
      );

      try {
        loadSessionSettingsForRestore(daemonRoot, foreignDir);
        expect(process.env[envKey]).toBeUndefined();
      } finally {
        delete process.env[envKey];
      }
    });
  });

  describe('resolvePersistedSessionIdForRestoreCached', () => {
    function makeChatsLayout() {
      const root = makeTempDir('qwen-s6-chats-');
      const activeDir = path.join(root, 'chats');
      const archivedDir = path.join(activeDir, 'archive');
      fs.mkdirSync(archivedDir, { recursive: true });
      return { activeDir, archivedDir };
    }

    function createLookupService(
      activeDir: string,
      archivedDir: string,
      getSessionLocation: (id: string) => Promise<SessionLocation>,
      findSessionIdIgnoringCase = vi.fn(async () => undefined),
    ): RestoreSessionLookupService {
      return {
        getChatsDirForArchiveState: (state) =>
          state === 'archived' ? archivedDir : activeDir,
        getSessionLocation,
        findSessionIdIgnoringCase,
      };
    }

    it('caches settled chats directory listings and avoids repeated readdir scans', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');

      // Advance logical clock past the 50ms racily-clean settling window.
      const settledNow = () => Date.now() + 5_000;
      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: SessionService, id: string) => id,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      const first = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(first).toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(SESSION_A);
      // Cold miss reads active + archived once.
      expect(readdirSpy).toHaveBeenCalledTimes(2);

      // Second lookup for a different session in the same settled directory
      // hits the directory index cache without another readdir.
      const second = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_B.toUpperCase(),
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(second).toBe(SESSION_B);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(SESSION_B);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
    });

    it('falls back to authoritative resolver when directory was modified inside racily-clean window', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      const st = fs.statSync(activeDir);
      const freshNow = () => Math.max(st.mtimeMs, st.ctimeMs) + 10;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: SessionService, id: string) => id,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      const result = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: freshNow },
      );
      expect(result).toBe(SESSION_A);
      expect(fallbackResolve).toHaveBeenCalledOnce();
      expect(getSessionLocation).not.toHaveBeenCalled();
    });

    it('re-reads directory when mtime/contents change after a new session file is added', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      const settledNow = () => Date.now() + 10_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );

      // Add SESSION_B and bump activeDir mtime so the cached signature changes.
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');
      const bumped = new Date(Date.now() + 2_000);
      fs.utimesSync(activeDir, bumped, bumped);

      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      const result = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_B,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(result).toBe(SESSION_B);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    });

    it('falls back on missing session, active+archived conflict, and unreadable getSessionLocation', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(archivedDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');

      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => undefined);
      const fallbackResolve = vi.fn(
        async (_service: SessionService, id: string) => `fallback:${id}`,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      // Active + archived conflict -> fallback
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${SESSION_A}`);

      // Unreadable / undefined location -> fallback
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_B,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${SESSION_B}`);

      // Unknown session id (miss) -> fallback
      const missingId = '99999999-9999-4999-8999-999999999999';
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          missingId,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${missingId}`);
      expect(fallbackResolve).toHaveBeenCalledTimes(3);
    });

    it('falls back immediately for partial mock services without directory helpers', async () => {
      const fallbackResolve = vi.fn(async () => SESSION_A);
      const partialMock: RestoreSessionLookupService = {
        findSessionIdIgnoringCase: vi.fn(async () => SESSION_A),
      };

      await expect(
        resolvePersistedSessionIdForRestoreCached(
          partialMock,
          SESSION_A,
          fallbackResolve,
        ),
      ).resolves.toBe(SESSION_A);
      expect(fallbackResolve).toHaveBeenCalledOnce();
    });
  });

  describe('createSessionRestoreDiagnosticProfiler', () => {
    it('stays silent below the 500ms default threshold', () => {
      let now = 1_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();
      const onSlowSummary = vi.fn();

      const profiler = createSessionRestoreDiagnosticProfiler(
        undefined,
        'load',
        { writeStderr, onSlowSummary },
      );
      profiler.setSessionId(SESSION_A);
      profiler.timeSync('settings_load', () => {
        now += 15;
      });
      now += SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS - 16; // total = 499ms
      profiler.finish();

      expect(writeStderr).not.toHaveBeenCalled();
      expect(onSlowSummary).not.toHaveBeenCalled();
    });

    it('emits a single compact stage-breakdown line when total duration meets or exceeds 500ms', async () => {
      let now = 5_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();
      const spanAttributes = new Map<string, string | number | boolean>();
      const span = {
        setAttribute: (name: string, value: string | number | boolean) => {
          spanAttributes.set(name, value);
        },
      };

      const profiler = createSessionRestoreDiagnosticProfiler(span, 'load', {
        writeStderr,
      });
      profiler.setSessionId(SESSION_A);
      profiler.timeSync('settings_load', () => {
        now += 12.5;
      });
      await profiler.time('existence_check', async () => {
        now += 25;
      });
      await profiler.time('config_setup', async () => {
        now += 310;
      });
      await profiler.time('restore_session_model', async () => {
        await profiler.time('auth', async () => {
          now += 90;
        });
      });
      await profiler.time('session_register', async () => {
        await profiler.time('history_replay', async () => {
          now += 85;
        });
        profiler.timeSync('response_build', () => {
          now += 7.5;
        });
      });

      profiler.finish();
      // Calling finish() a second time must be idempotent.
      profiler.finish();

      expect(writeStderr).toHaveBeenCalledTimes(1);
      const line = writeStderr.mock.calls[0]![0] as string;
      expect(line).not.toContain('\n');
      expect(line).toContain('[ACP] Slow session_restore[load]');
      expect(line).toContain('status=ok');
      expect(line).toContain(`sessionId=${SESSION_A}`);
      expect(line).toContain('settings_load=12.5ms');
      expect(line).toContain('existence_check=25.0ms');
      expect(line).toContain('config_setup=310.0ms');
      expect(line).toContain('restore_session_model=90.0ms');
      expect(line).toContain('auth=90.0ms');
      expect(line).toContain('history_replay=85.0ms');
      expect(line).toContain('response_build=7.5ms');
      expect(
        spanAttributes.get('qwen-code.daemon.session_restore.total_ms'),
      ).toBe(530);
    });

    it('tags resume action and failed stage when a slow restore fails', async () => {
      let now = 10_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();

      const profiler = createSessionRestoreDiagnosticProfiler(
        undefined,
        'resume',
        { writeStderr },
      );
      await expect(
        profiler.time('config_setup', async () => {
          now += 620;
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      profiler.finish();

      expect(writeStderr).toHaveBeenCalledTimes(1);
      const line = writeStderr.mock.calls[0]![0] as string;
      expect(line).toContain('[ACP] Slow session_restore[resume]');
      expect(line).toContain('failed=config_setup');
      expect(line).toContain('config_setup=620.0ms');
      expect(line).not.toContain('boom');
    });
  });
});
