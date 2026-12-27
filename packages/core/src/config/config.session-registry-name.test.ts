/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Storage } from './storage.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '../services/session-title-sidecar.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import * as sessionRegistry from '../services/session-registry.js';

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
async function registeredConfig() {
  const config = makeFakeConfig();
  config.trackSessionRegistration(
    Promise.resolve({
      registered: true,
      slot: sessionRegistry.SHARED_RECORD_SLOT,
    }),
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

    config.updateSessionRegistryName('\u0000\u0007');

    await config.whenSessionRegistered();
    expect(patchSpy).not.toHaveBeenCalled();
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
        const workspace = (dir: string) =>
          realpathSync(mkdirSync(path.join(root, dir), { recursive: true })!);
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
          {
            cwd: target,
            projectRoot: target,
            name: name ?? sessionRegistry.deriveSessionName(target, sessionId),
          },
          sessionRegistry.SHARED_RECORD_SLOT,
        );
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );
});
