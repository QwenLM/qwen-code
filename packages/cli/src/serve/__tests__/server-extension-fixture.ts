/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type {
  Extension,
  CommittedExtensionMutation,
  PrepareExtensionInstallOptions,
  PreparedExtensionMutation,
} from '@qwen-code/qwen-code-core';
import {
  ExtensionManager,
  ExtensionUpdateState,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import * as extensionGithub from '@qwen-code/qwen-code-core/extension/github.js';

export const testExtension = (name = 'test-ext'): Extension =>
  ({
    name,
    config: { version: '1.2.3' },
    installMetadata: { source: `https://example.com/${name}` },
    contextFiles: [],
    commands: [],
  }) as unknown as Extension;

export const mockExtensionManagerMethods = (overrides?: {
  refreshCache?: () => Promise<void>;
  prepareExtensionInstall?: (
    options: PrepareExtensionInstallOptions,
  ) => Promise<Extension>;
  prepareExtensionUpdate?: (extension: Extension) => Promise<Extension>;
  commitPreparedExtension?: (
    prepared: PreparedExtensionMutation,
  ) => Promise<CommittedExtensionMutation>;
  disposePreparedExtension?: (
    prepared: PreparedExtensionMutation,
  ) => Promise<void>;
  getLoadedExtensions?: () => Extension[];
  enableExtension?: () => Promise<unknown>;
  disableExtension?: () => Promise<unknown>;
  uninstallExtension?: () => Promise<unknown>;
  checkForAllExtensionUpdates?: (
    cb: (name: string, state: ExtensionUpdateState) => void,
    signal?: AbortSignal,
    schedule?: <T>(task: () => Promise<T>) => Promise<T>,
  ) => Promise<void>;
  updateExtension?: ExtensionManager['updateExtension'];
}) => {
  const preparedExtensions = new Map<PreparedExtensionMutation, Extension>();
  let generation = 0;
  const createPrepared = (
    extension: Extension,
    operation: 'install' | 'update',
  ): PreparedExtensionMutation => {
    const prepared = {
      operation,
      identity: {
        id: extension.id ?? 'a'.repeat(64),
        name: extension.name,
      },
      version: extension.version ?? extension.config.version ?? '1.0.0',
    } as PreparedExtensionMutation;
    preparedExtensions.set(prepared, extension);
    return prepared;
  };
  const spies = [
    vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockImplementation(overrides?.refreshCache ?? (async () => undefined)),
    vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
      .mockImplementation(async function (this: ExtensionManager, options) {
        const extension = overrides?.prepareExtensionInstall
          ? await overrides.prepareExtensionInstall.call(this, options)
          : testExtension('installed-ext');
        return createPrepared(extension, 'install');
      }),
    vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionUpdate')
      .mockImplementation(async function (
        this: ExtensionManager,
        { extension, signal },
      ) {
        const state = await extensionGithub.checkForExtensionUpdate(
          extension,
          this,
          signal,
        );
        if (state === ExtensionUpdateState.UP_TO_DATE) {
          return { upToDate: true, extension };
        }
        if (state !== ExtensionUpdateState.UPDATE_AVAILABLE) {
          throw new Error(
            `Extension "${extension.name}" update check returned ${state}.`,
          );
        }
        const updated = overrides?.prepareExtensionUpdate
          ? await overrides.prepareExtensionUpdate.call(this, extension)
          : ({
              ...extension,
              config: { ...extension.config, version: '1.2.4' },
              version: '1.2.4',
            } as Extension);
        return {
          upToDate: false,
          prepared: createPrepared(updated, 'update'),
        };
      }),
    vi
      .spyOn(ExtensionManager.prototype, 'commitPreparedExtension')
      .mockImplementation(async (prepared) =>
        overrides?.commitPreparedExtension
          ? await overrides.commitPreparedExtension(prepared)
          : {
              identity: prepared.identity,
              version: prepared.version,
              generation: ++generation,
              extension: preparedExtensions.get(prepared),
            },
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'disposePreparedExtension')
      .mockImplementation(
        overrides?.disposePreparedExtension ?? (async () => undefined),
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'getLoadedExtensions')
      .mockImplementation(
        overrides?.getLoadedExtensions ?? (() => [testExtension('test-ext')]),
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'enableExtension')
      .mockImplementation(
        (overrides?.enableExtension ??
          (async () => ({ generation: ++generation }))) as never,
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'disableExtension')
      .mockImplementation(
        (overrides?.disableExtension ??
          (async () => ({ generation: ++generation }))) as never,
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'uninstallExtension')
      .mockImplementation(
        (overrides?.uninstallExtension ??
          (async () => ({ generation: ++generation }))) as never,
      ),
    vi
      .spyOn(ExtensionManager.prototype, 'checkForAllExtensionUpdates')
      .mockImplementation(
        overrides?.checkForAllExtensionUpdates ??
          (async (cb) => {
            cb('test-ext', ExtensionUpdateState.UPDATE_AVAILABLE);
          }),
      ),
    vi.spyOn(ExtensionManager.prototype, 'updateExtension').mockImplementation(
      overrides?.updateExtension ??
        (async () => ({
          name: 'test-ext',
          originalVersion: '1.2.3',
          updatedVersion: '1.2.4',
        })),
    ),
  ];
  return () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
  };
};
