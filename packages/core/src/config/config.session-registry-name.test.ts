/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

    await Promise.resolve();
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it('is a no-op without an active registration', async () => {
    const config = makeFakeConfig();
    const patchSpy = spyPatch().mockResolvedValue(true);

    config.updateSessionRegistryName('coder-agent-rs');

    await Promise.resolve();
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
