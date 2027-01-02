/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Storage } from './storage.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '../services/session-title-sidecar.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import * as titles from '../services/session-title-sidecar.js';
import * as sessionRegistry from '../services/session-registry.js';

vi.mock('node:timers/promises', async (importOriginal) => {
  const timers = await importOriginal<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

/** A promise plus its settle functions, for holding an async step open. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const spyPatch = () => vi.spyOn(sessionRegistry, 'patchSessionRecord');

afterEach(() => {
  vi.restoreAllMocks();
});

/** A Config whose shared session record registration has settled. */
async function registeredConfig(title?: Promise<string | undefined>) {
  const config = makeFakeConfig();
  config.trackSessionRegistration(
    Promise.resolve({
      registered: true,
      slot: sessionRegistry.SHARED_RECORD_SLOT,
    }),
    title,
  );
  await expect(config.whenSessionRegistered()).resolves.toBe(true);
  return config;
}

describe('Config.updateSessionRegistryName', () => {
  it('patches the sanitized display name', async () => {
    const config = await registeredConfig();
    const patchSpy = spyPatch().mockResolvedValue(true);

    config.updateSessionRegistryName('coder-agent-rs');

    await vi.waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(
        { name: 'coder-agent-rs' },
        sessionRegistry.SHARED_RECORD_SLOT,
      ),
    );
  });

  it('flattens and bounds the handle', async () => {
    const config = await registeredConfig();
    const patchSpy = spyPatch().mockResolvedValue(true);

    config.updateSessionRegistryName(`voice bridge\n${'x'.repeat(80)}`);

    await vi.waitFor(() => expect(patchSpy).toHaveBeenCalled());
    const patch = patchSpy.mock.calls[0]?.[0] as { name: string };
    expect(patch.name).not.toContain('\n');
    expect(Array.from(patch.name)).toHaveLength(40);
    expect(patch.name.endsWith('…')).toBe(true);
  });

  it('keeps the current handle when flattening empties', async () => {
    const config = await registeredConfig();
    const patchSpy = spyPatch().mockResolvedValue(true);
    config.updateSessionRegistryName('current');
    await config.whenSessionRegistered();
    patchSpy.mockClear();

    config.updateSessionRegistryName('\u0000\u0007');

    await config.whenSessionRegistered();
    expect(patchSpy).not.toHaveBeenCalled();
    await config.reassertSessionRegistryRecord();
    expect(patchSpy.mock.calls[0]?.[0].name).toBe('current');
  });

  it('is a no-op without an active registration', async () => {
    const config = makeFakeConfig();
    const patchSpy = spyPatch().mockResolvedValue(true);

    config.updateSessionRegistryName('coder-agent-rs');

    await config.whenSessionRegistered();
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it('queues behind pending registration', async () => {
    const config = makeFakeConfig();
    const registration = deferred<sessionRegistry.SessionRegistration>();
    const patchSpy = spyPatch().mockResolvedValue(true);

    config.trackSessionRegistration(registration.promise);
    config.updateSessionRegistryName('coder-agent-rs');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(patchSpy).not.toHaveBeenCalled();

    registration.resolve({
      registered: true,
      slot: sessionRegistry.SHARED_RECORD_SLOT,
    });
    await vi.waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(
        { name: 'coder-agent-rs' },
        sessionRegistry.SHARED_RECORD_SLOT,
      ),
    );
  });
});

describe('session registry on /cd', () => {
  it.each([
    ['manual', 'coder-agent-rs'],
    ['auto', undefined],
    ['prompt', undefined],
  ] as const)(
    'migrates a %s title and updates the directory',
    async (source, name) => {
      const root = mkdtempSync(path.join(tmpdir(), 'qwen-rename-'));
      try {
        const sessionId = '550e8400-e29b-41d4-a716-446655440010';
        const workspace = (dir: string) => {
          const dirPath = path.join(root, dir);
          mkdirSync(dirPath);
          return realpathSync.native(dirPath);
        };
        const cwd = workspace('before');
        const target = workspace('after');
        const config = Storage.runWithResolvedRuntimeBaseDir(
          path.join(root, '.qwen'),
          () =>
            makeFakeConfig({ sessionId, cwd, targetDir: cwd, bareMode: true }),
        );
        const patchSpy = spyPatch().mockResolvedValue(true);
        config.trackSessionRegistration(
          Promise.resolve({
            registered: true,
            slot: sessionRegistry.SHARED_RECORD_SLOT,
          }),
        );
        const file = sessionTitleSidecarPath(
          path.join(config.storage.getProjectDir(), 'chats'),
          sessionId,
        );
        expect(writeSessionTitleSidecar(file, 'coder-agent-rs', source)).toBe(
          true,
        );

        await config.relocateWorkingDirectory(target, target, {
          skipProcessChdir: true,
        });
        await config.whenSessionRegistered();

        expect(patchSpy).toHaveBeenCalledWith(
          expect.objectContaining({ cwd: target, projectRoot: target }),
          sessionRegistry.SHARED_RECORD_SLOT,
        );
        await vi.waitFor(() => {
          expect(patchSpy.mock.calls.at(-1)?.[0]).toMatchObject({
            name: name ?? sessionRegistry.deriveSessionName(target, sessionId),
          });
        });
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );
});

describe('session registry name lifecycle', () => {
  it.each(['early', 'late', 'rejected'])(
    'bounds a pending title read and releases its timer (%s)',
    async (result) => {
      vi.useFakeTimers();
      try {
        // Node's promise timers do not use the global fake clock.
        const timer = vi
          .mocked(delay)
          .mockClear()
          .mockImplementationOnce(
            (ms, value) =>
              new Promise((resolve) => setTimeout(resolve, ms, value)),
          );
        const title = deferred<string>();
        const config = await registeredConfig(title.promise);
        const patch = spyPatch().mockResolvedValue(true);
        const [ms, , options] = timer.mock.calls[0];
        expect(ms).toBe(5000);
        expect(options?.ref).toBe(false);
        expect(options?.signal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(result === 'late' ? 5001 : 4999);
        if (result === 'rejected') title.reject(new Error('read failed'));
        else title.resolve('restored');
        await vi.advanceTimersByTimeAsync(0);
        await config.whenSessionRegistered();
        expect(options?.signal?.aborted).toBe(true);
        expect(patch.mock.calls.map(([p]) => p.name)).toEqual(
          result === 'early' ? ['restored'] : [],
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not hold the HOME record or cleanup behind a /cd title lookup', async () => {
    const config = await registeredConfig();
    const lookup = deferred<string>();
    const title = vi
      .spyOn(titles, 'manualSessionDisplayName')
      .mockReturnValue(lookup.promise);
    const patch = spyPatch().mockResolvedValue(true);
    const remove = vi
      .spyOn(sessionRegistry, 'unregisterSession')
      .mockResolvedValue(undefined);
    try {
      void config['refreshCurrentRuntimeStatus'](config.getTargetDir());
      await vi.waitFor(() => expect(title).toHaveBeenCalledOnce());
      const done = config.unregisterSessionRegistry();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      await done;
      expect(patch).toHaveBeenCalledTimes(1);
      expect(patch.mock.calls[0]?.[0]).toMatchObject({
        cwd: config.getTargetDir(),
      });
    } finally {
      lookup.resolve('after-teardown');
      await new Promise<void>((resolve) => setImmediate(resolve));
      await config.whenSessionRegistered();
    }
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('advertises the inbox while the startup title is pending', async () => {
    const title = deferred<string>();
    const config = await registeredConfig(title.promise);
    const patch = spyPatch().mockResolvedValue(true);
    await config.updateSessionRegistryIpcPath('/inbox');
    expect(patch.mock.calls.map(([p]) => p)).toEqual([{ ipcPath: '/inbox' }]);
    title.resolve('startup title');
    await vi.waitFor(() =>
      expect(patch).toHaveBeenLastCalledWith(
        { name: 'startup title' },
        sessionRegistry.SHARED_RECORD_SLOT,
      ),
    );
  });

  it.each([true, false])(
    'waits for registration before publishing an early title (registered: %s)',
    async (registered) => {
      const config = makeFakeConfig();
      const registration = deferred<sessionRegistry.SessionRegistration>();
      const patch = spyPatch().mockResolvedValue(true);
      config.trackSessionRegistration(
        registration.promise,
        Promise.resolve('first'),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(patch).not.toHaveBeenCalled();
      registration.resolve({
        registered,
        slot: sessionRegistry.SHARED_RECORD_SLOT,
      });
      await expect(config.whenSessionRegistered()).resolves.toBe(registered);
      expect(patch.mock.calls.map(([p]) => p.name)).toEqual(
        registered ? ['first'] : [],
      );
    },
  );

  it.each(['auto', 'manual'] as const)(
    'uses the %s title for live peers but keeps only manual titles across /cd',
    async (source) => {
      const config = await registeredConfig();
      const patch = spyPatch().mockResolvedValue(true);
      const lookup = vi
        .spyOn(titles, 'manualSessionDisplayName')
        .mockResolvedValue('old');
      const cwd = path.join(config.getTargetDir(), 'next');
      config.updateSessionRegistryName('live', source);
      await config['refreshCurrentRuntimeStatus'](cwd);
      await config.whenSessionRegistered();
      expect(patch.mock.calls.map(([p]) => p.name)).toEqual([
        'live',
        source === 'manual'
          ? 'live'
          : sessionRegistry.deriveSessionName(cwd, config.getSessionId()),
      ]);
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('ignores a pending /cd lookup after a live rename', async () => {
    const config = await registeredConfig();
    const patch = spyPatch().mockResolvedValue(true);
    const old = deferred<string>();
    const lookup = vi
      .spyOn(titles, 'manualSessionDisplayName')
      .mockReturnValue(old.promise);
    const cwd = path.join(config.getTargetDir(), 'next');
    await config['refreshCurrentRuntimeStatus'](cwd);
    expect(lookup).toHaveBeenCalledOnce();
    config.updateSessionRegistryName('latest');
    old.resolve('old');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await config.whenSessionRegistered();
    expect(patch.mock.calls.map(([p]) => p.name)).toEqual([
      sessionRegistry.deriveSessionName(cwd, config.getSessionId()),
      'latest',
    ]);
  });

  it('keeps the active registration when starting the same session again', async () => {
    const config = await registeredConfig();
    const patch = spyPatch().mockResolvedValue(true);
    const lookup = vi
      .spyOn(titles, 'manualSessionDisplayName')
      .mockResolvedValue('stale');
    config.updateSessionRegistryName('live');
    config.startNewSession(config.getSessionId());
    await config.whenSessionRegistered();
    expect(lookup).not.toHaveBeenCalled();
    expect(patch.mock.calls.map(([p]) => p)).toEqual([{ name: 'live' }]);
  });

  it('ignores a title from an earlier resume of the same session', async () => {
    const config = await registeredConfig();
    const old = deferred<string>();
    const latest = deferred<string>();
    vi.spyOn(titles, 'manualSessionDisplayName')
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(latest.promise);
    const patch = spyPatch().mockResolvedValue(true);
    const target = '550e8400-e29b-41d4-a716-446655440018';
    config.startNewSession(target);
    config.startNewSession();
    config.startNewSession(target);
    latest.resolve('latest');
    await vi.waitFor(() =>
      expect(patch.mock.calls.at(-1)?.[0].name).toBe('latest'),
    );
    old.resolve('old');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await config.whenSessionRegistered();
    expect(patch.mock.calls.at(-1)?.[0].name).toBe('latest');
  });

  it.each(['rename', 'clear', 'unregister'] as const)(
    'ignores a startup title that arrives after %s',
    async (action) => {
      const title = deferred<string>();
      const config = await registeredConfig(title.promise);
      const patch = spyPatch().mockResolvedValue(true);
      vi.spyOn(sessionRegistry, 'unregisterSession').mockResolvedValue(
        undefined,
      );
      if (action === 'rename') config.updateSessionRegistryName('later');
      if (action === 'clear') config.startNewSession();
      if (action === 'unregister') await config.unregisterSessionRegistry();
      title.resolve('stale');
      await new Promise<void>((resolve) => setImmediate(resolve));
      await config.whenSessionRegistered();
      expect(patch.mock.calls.map(([p]) => p.name)).toEqual(
        action === 'rename' ? ['later'] : action === 'clear' ? [undefined] : [],
      );
    },
  );

  it.each([
    ['manual', 'clear'],
    ['auto', 'clear'],
    ['manual', 'resume'],
    ['auto', 'resume'],
  ] as const)(
    'resets the %s handle only on the first switch (/%s)',
    async (source, action) => {
      const config = await registeredConfig();
      vi.spyOn(titles, 'manualSessionDisplayName').mockResolvedValue(undefined);
      const patch = spyPatch().mockResolvedValue(true);
      config.updateSessionRegistryName('alpha', source);
      const target =
        action === 'resume'
          ? '550e8400-e29b-41d4-a716-446655440011'
          : undefined;
      const first = config.startNewSession(target);
      const next = target ?? first;
      const last = config.startNewSession();
      await config.whenSessionRegistered();
      const cwd = config.getTargetDir();
      expect(patch.mock.calls.map(([p]) => p)).toEqual([
        { name: 'alpha' },
        {
          cwd,
          sessionId: next,
          name: sessionRegistry.deriveSessionName(cwd, next),
        },
        { cwd, sessionId: last },
      ]);
    },
  );

  it.each(['auto', 'manual'] as const)(
    'restores the %s handle on rollback and ignores a late title from the abandoned session',
    async (source) => {
      const config = await registeredConfig();
      const original = config.getSessionId();
      const cwd = config.getTargetDir();
      const abandoned = deferred<string>();
      const lookup = vi
        .spyOn(titles, 'manualSessionDisplayName')
        .mockResolvedValue('stale')
        .mockReturnValueOnce(abandoned.promise);
      const patch = spyPatch().mockResolvedValue(true);
      config.updateSessionRegistryName('alpha', source);
      config.startNewSession('550e8400-e29b-41d4-a716-446655440011');
      config.startNewSession(original, undefined, { rollback: true });
      abandoned.resolve('beta');
      await new Promise<void>((resolve) => setImmediate(resolve));
      await config.whenSessionRegistered();
      const restored = { sessionId: original, cwd, name: 'alpha' };
      expect(patch.mock.calls.at(-1)?.[0]).toEqual(restored);
      expect(lookup).toHaveBeenCalledTimes(1);
      await config.reassertSessionRegistryRecord();
      expect(patch.mock.calls.at(-1)?.[0]).toEqual(restored);

      // Only a manual name survives a directory change.
      const target = path.join(cwd, 'after-rollback');
      await config['refreshCurrentRuntimeStatus'](target);
      await config.whenSessionRegistered();
      expect(patch.mock.calls.at(-1)?.[0].name).toBe(
        source === 'manual'
          ? 'alpha'
          : sessionRegistry.deriveSessionName(target, original),
      );
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('rolls back an already published branch title without reusing the snapshot on a normal return', async () => {
    const config = await registeredConfig();
    const original = config.getSessionId();
    const branch = '550e8400-e29b-41d4-a716-446655440012';
    const patch = spyPatch().mockResolvedValue(true);
    vi.spyOn(titles, 'manualSessionDisplayName').mockResolvedValue(undefined);
    config.updateSessionRegistryName('alpha', 'auto');
    config.startNewSession(branch);
    config.updateSessionRegistryName('beta');
    config.startNewSession(original, undefined, { rollback: true });
    await config.whenSessionRegistered();
    expect(patch.mock.calls.at(-1)?.[0].name).toBe('alpha');

    config.startNewSession(branch);
    config.startNewSession(original);
    await config.whenSessionRegistered();
    expect(patch.mock.calls.at(-1)?.[0]).toEqual({
      sessionId: original,
      cwd: config.getTargetDir(),
    });
  });

  it.each(['other session', 'new registration'])(
    'does not restore a saved name into a different owner (%s)',
    async (change) => {
      const config = await registeredConfig();
      const original = config.getSessionId();
      const patch = spyPatch().mockResolvedValue(true);
      vi.spyOn(titles, 'manualSessionDisplayName').mockResolvedValue(undefined);
      config.updateSessionRegistryName('alpha', 'auto');
      config.startNewSession('550e8400-e29b-41d4-a716-446655440014');
      if (change === 'new registration') {
        config.trackSessionRegistration(
          Promise.resolve({
            registered: true,
            slot: sessionRegistry.SHARED_RECORD_SLOT,
          }),
        );
      }
      const target =
        change === 'new registration'
          ? original
          : '550e8400-e29b-41d4-a716-446655440015';
      config.startNewSession(target, undefined, { rollback: true });
      await config.whenSessionRegistered();
      expect(patch.mock.calls.at(-1)?.[0]).toEqual({
        sessionId: target,
        cwd: config.getTargetDir(),
      });
    },
  );

  it.each(['previous', 'superseded'])(
    'restores only the immediate predecessor after two forward switches (rollback to %s)',
    async (destination) => {
      const config = await registeredConfig();
      const first = config.getSessionId();
      const second = '550e8400-e29b-41d4-a716-446655440021';
      const patch = spyPatch().mockResolvedValue(true);
      vi.spyOn(titles, 'manualSessionDisplayName').mockResolvedValue(undefined);
      config.updateSessionRegistryName('alpha', 'auto');
      config.startNewSession(second);
      config.updateSessionRegistryName('beta', 'auto');
      config.startNewSession('550e8400-e29b-41d4-a716-446655440022');

      const target = destination === 'previous' ? second : first;
      config.startNewSession(target, undefined, { rollback: true });
      await config.whenSessionRegistered();
      expect(patch.mock.calls.at(-1)?.[0]).toEqual({
        sessionId: target,
        cwd: config.getTargetDir(),
        ...(target === second ? { name: 'beta' } : {}),
      });
    },
  );

  it.each(['registration', 'switch'])(
    'restarts a pending manual title lookup on rollback after %s',
    async (origin) => {
      const pending = deferred<string>();
      const config = await registeredConfig(
        origin === 'registration' ? pending.promise : undefined,
      );
      const patch = spyPatch().mockResolvedValue(true);
      const lookup = vi.spyOn(titles, 'manualSessionDisplayName');
      if (origin === 'switch') {
        // A derived handle exists while the sidecar lookup is pending.
        config.updateSessionRegistryName('alpha', 'auto');
        lookup.mockReturnValueOnce(pending.promise);
        config.startNewSession('550e8400-e29b-41d4-a716-446655440023');
      }
      const original = config.getSessionId();
      lookup.mockResolvedValueOnce(undefined).mockResolvedValueOnce('current');
      config.startNewSession('550e8400-e29b-41d4-a716-446655440013');
      config.startNewSession(original, undefined, { rollback: true });
      pending.resolve('stale');
      await new Promise<void>((resolve) => setImmediate(resolve));
      await config.whenSessionRegistered();
      expect(patch.mock.calls.at(-1)?.[0]).toEqual({ name: 'current' });
    },
  );

  it('ignores a stale manual title across repeated /cd after /rename --auto', async () => {
    const config = await registeredConfig();
    const patch = spyPatch().mockResolvedValue(true);
    const lookup = vi
      .spyOn(titles, 'manualSessionDisplayName')
      .mockResolvedValue('old');
    config.updateSessionRegistryName('live', 'auto');
    const cwd = config.getTargetDir();
    const dirs = [path.join(cwd, 'next'), cwd];
    for (const dir of dirs) {
      await config['refreshCurrentRuntimeStatus'](dir);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await config.whenSessionRegistered();
    expect(patch.mock.calls.map(([p]) => p.name)).toEqual([
      'live',
      ...dirs.map((dir) =>
        sessionRegistry.deriveSessionName(dir, config.getSessionId()),
      ),
    ]);

    // /clear keeps the directory handle and allows the next session's own lookup.
    const sessionId = config.startNewSession();
    await config.whenSessionRegistered();
    expect(patch.mock.calls.at(-1)?.[0]).toEqual({ cwd, sessionId });
    lookup.mockResolvedValue('other');
    await config['refreshCurrentRuntimeStatus'](cwd);
    await vi.waitFor(() =>
      expect(patch.mock.calls.at(-1)?.[0].name).toBe('other'),
    );
  });

  it('keeps the manual title seeded by /resume while the sidecar read stalls', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-resume-'));
    const target = '550e8400-e29b-41d4-a716-446655440019';
    const lookup = deferred<string | undefined>();
    try {
      const config = await Storage.runWithResolvedRuntimeBaseDir(
        path.join(root, '.qwen'),
        registeredConfig,
      );
      const filePath = config
        .getSessionService()
        .getSessionTranscriptPath(target);
      vi.spyOn(titles, 'manualSessionDisplayName').mockReturnValue(
        lookup.promise,
      );
      const patch = spyPatch().mockResolvedValue(true);
      const title = {
        uuid: 'resumed-title',
        parentUuid: null,
        sessionId: target,
        timestamp: '2026-01-01T00:00:01.000Z',
        type: 'system',
        subtype: 'custom_title',
        cwd: root,
        version: '1.0.0',
        systemPayload: { customTitle: 'resume-handle', titleSource: 'manual' },
      } as const;
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, JSON.stringify(title) + '\n');
      const sidecar = sessionTitleSidecarPath(path.dirname(filePath), target);
      expect(titles.readSessionTitleSidecar(sidecar)).toBeUndefined();
      config.startNewSession(target, {
        conversation: {
          sessionId: target,
          projectHash: 'project',
          startTime: title.timestamp,
          lastUpdated: title.timestamp,
          messages: [title],
        },
        filePath,
        lastCompletedUuid: title.uuid,
      });
      await config.whenSessionRegistered();
      expect(titles.readSessionTitleSidecar(sidecar)).toMatchObject({
        displayName: 'resume-handle',
        source: 'manual',
      });
      expect(patch.mock.calls.map(([p]) => p)).toEqual([
        { sessionId: target, cwd: config.getTargetDir() },
        { name: 'resume-handle' },
      ]);
    } finally {
      lookup.resolve(undefined);
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('restores a resumed session title from its own sidecar', async () => {
    const config = await registeredConfig();
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-restore-'));
    const target = '550e8400-e29b-41d4-a716-446655440011';
    const chats = path.join(root, 'chats');
    try {
      vi.spyOn(config.storage, 'getProjectDir').mockReturnValue(root);
      mkdirSync(chats);
      expect(
        writeSessionTitleSidecar(
          sessionTitleSidecarPath(chats, target),
          'beta',
          'manual',
        ),
      ).toBe(true);
      const patch = spyPatch().mockResolvedValue(true);
      config.updateSessionRegistryName('alpha');
      config.startNewSession(target);
      await vi.waitFor(() =>
        expect(patch.mock.calls.at(-1)?.[0]).toMatchObject({ name: 'beta' }),
      );
      expect(patch.mock.calls.some(([p]) => p.sessionId === target)).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('reasserts the name even if the earlier name patch never landed', async () => {
    const config = await registeredConfig();
    const patch = spyPatch().mockResolvedValue(false);
    config.updateSessionRegistryName('new-handle');
    await config.whenSessionRegistered();
    expect(patch).toHaveBeenCalledTimes(3);
    patch.mockResolvedValue(true);
    await config.reassertSessionRegistryRecord();
    expect(patch).toHaveBeenLastCalledWith(
      {
        name: 'new-handle',
        cwd: config.getTargetDir(),
        sessionId: config.getSessionId(),
      },
      sessionRegistry.SHARED_RECORD_SLOT,
    );
  });
});
