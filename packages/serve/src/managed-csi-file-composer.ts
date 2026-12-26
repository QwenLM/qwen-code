/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { unregisterSessionModel } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { ManagedCsiFileBackend } from './managed-csi-file-backend.js';
import { matchesCsiFilesProfile } from './managed-csi-file-profile.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';
import { ManagedWorkerToolConfig } from './managed-worker-tool-config.js';

export async function composeManagedCsiFiles(options: {
  mount: ManagedCsiMount;
  ownerSessionId: string;
  runtimeSessionId: string;
  profile: string;
  capabilityDigest: string;
}): Promise<{
  tools: ManagedToolSet;
  history: ManagedRuntimeFileHistory;
  observe: () => Promise<{
    history: ReturnType<ManagedRuntimeFileHistory['state']>;
    storage: Awaited<ReturnType<ManagedCsiFileBackend['observeRetained']>>;
  }>;
  close: () => Promise<void>;
  retirementInventory: () => Promise<{
    history: ReturnType<ManagedRuntimeFileHistory['state']>;
    backend: Awaited<ReturnType<ManagedCsiFileBackend['retirementInventory']>>;
    mount: Awaited<ReturnType<ManagedCsiMount['retirementInspection']>>;
  }>;
  retirementCloseInspection: () => Promise<{
    compositionClosed: boolean;
    backend: ReturnType<ManagedCsiFileBackend['retirementCloseInspection']>;
    mount: Awaited<ReturnType<ManagedCsiMount['retirementInspection']>>;
  }>;
}> {
  if (
    options.ownerSessionId !== options.runtimeSessionId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      options.ownerSessionId,
    ) ||
    !matchesCsiFilesProfile(options.profile, options.capabilityDigest)
  )
    throw new Error('Managed CSI file composition identity is unavailable.');

  let backend: ManagedCsiFileBackend | undefined;
  let modelRegistered = false;
  try {
    return await options.mount.withVerifiedRoot(async () => {
      backend = await ManagedCsiFileBackend.open(
        options.mount,
        options.ownerSessionId,
      );
      const storage = backend;
      const directory = storage.directory;
      const workerConfig = new ManagedWorkerToolConfig(
        directory,
        options.runtimeSessionId,
        directory,
      );
      modelRegistered = true;
      workerConfig.setFileSystemService(storage);
      const config = workerConfig as unknown as Config;
      const history = new ManagedRuntimeFileHistory(
        options.ownerSessionId,
        directory,
        null,
        storage,
      );
      await history.ready();
      let closed = false;
      let closing: Promise<void> | undefined;
      return {
        tools: {
          sessionId: options.runtimeSessionId,
          directory,
          workspaceRoot: directory,
          retainedFileHistory: storage,
          fileHistory: history,
          admitsDirectory: (candidate) => candidate === directory,
          isActive: () =>
            !closed &&
            !storage.getDrainInspection().blocked &&
            !storage.getDrainInspection().closed,
          tools: new Map(
            [
              new ReadFileTool(config),
              new WriteFileTool(config),
              new EditTool(config),
            ].map((tool): [string, AnyDeclarativeTool] => [tool.name, tool]),
          ),
        },
        history,
        observe: async () => {
          if (closed)
            throw new Error('Managed CSI file composition is closed.');
          await history.history.drain();
          const result = history.state();
          const observation = await storage.observeRetained();
          if (closed || !isDeepStrictEqual(result, history.state()))
            throw new Error('Managed CSI history changed during observation.');
          return { history: result, storage: observation };
        },
        retirementInventory: async () => {
          if (closed)
            throw new Error('Managed CSI file composition is closed.');
          await history.history.drain();
          const state = history.state();
          const backendInventory = await storage.retirementInventory(
            Object.keys(state.files),
          );
          for (const file of backendInventory.files) {
            const expected = state.files[file.path];
            if (
              !isDeepStrictEqual(
                expected,
                file.pin
                  ? { digest: file.pin.digest, mode: file.pin.mode }
                  : null,
              )
            )
              throw new Error(
                'Managed CSI working file changed before retirement.',
              );
          }
          const mountInventory = await options.mount.retirementInspection();
          if (closed || !isDeepStrictEqual(state, history.state()))
            throw new Error('Managed CSI history changed before retirement.');
          return {
            history: state,
            backend: backendInventory,
            mount: mountInventory,
          };
        },
        retirementCloseInspection: async () => ({
          compositionClosed: closed,
          backend: storage.retirementCloseInspection(),
          mount: await options.mount.retirementInspection(),
        }),
        close: () => {
          closed = true;
          unregisterSessionModel(options.runtimeSessionId);
          closing ??= (async () => {
            const joined = await Promise.allSettled([
              history.history.drain(),
              storage.close(),
            ]);
            const mountResult = await Promise.allSettled([
              options.mount.close(),
            ]);
            const errors = [...joined, ...mountResult].flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            );
            if (errors.length)
              throw new AggregateError(
                errors,
                'Managed CSI file composition close failed.',
              );
          })();
          return closing;
        },
      };
    });
  } catch (error) {
    if (modelRegistered) unregisterSessionModel(options.runtimeSessionId);
    const joined = await Promise.allSettled([backend?.close()]);
    const mountResult = await Promise.allSettled([options.mount.close()]);
    const errors = [
      error,
      ...[...joined, ...mountResult].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      ),
    ];
    throw new AggregateError(errors, 'Managed CSI file composition failed.');
  }
}
