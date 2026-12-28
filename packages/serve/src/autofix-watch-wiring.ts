/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeOptions } from '@qwen-code/acp-bridge/bridgeOptions';
import { isSessionPrRefreshEnabledByEnv } from './capabilities.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';
import type { AutofixPrFleetController } from './server/autofix-concurrency-gate.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

type AutofixWatchHandler = NonNullable<BridgeOptions['onUpdateAutofixWatch']>;

interface AutofixWatchWiringOptions {
  hostedHarness: boolean;
  runtimeBaseEnv: Readonly<Record<string, string | undefined>>;
  getWorkspaceRegistry: () => WorkspaceRegistry | undefined;
  getArchive: () => SessionArchiveCoordinator | undefined;
}

export function createAutofixWatchWiring(options: AutofixWatchWiringOptions) {
  let refresh: (() => Promise<void>) | undefined;
  let refreshModuleAvailable = true;
  let getSessionPrRefreshTimer:
    | (() => { isRefreshAvailable(): boolean; intervalMs?: number } | undefined)
    | undefined;
  return {
    bind(
      getBridge: () => AcpSessionBridge | undefined,
      generationGuard: { assertOpen(): void },
    ): AutofixWatchHandler {
      return async ({
        callerSessionId: sessionId,
        action,
        prUrl,
        task,
        autonomous,
        takeOver,
        assertCallerPromptActive,
      }) => {
        if (options.hostedHarness) {
          throw new Error('Watch and Fix is unavailable in hosted-harness');
        }
        if (
          action === 'register' &&
          (!isSessionPrRefreshEnabledByEnv(options.runtimeBaseEnv) ||
            !refreshModuleAvailable ||
            getSessionPrRefreshTimer?.()?.isRefreshAvailable() === false)
        ) {
          throw new Error('Watch and Fix requires daemon PR refresh');
        }
        const workspaceRegistry = options.getWorkspaceRegistry();
        const archive = options.getArchive();
        const { registerAutofixWatch, disableAutofixWatch } = await import(
          './server/autofix-watch-ownership.js'
        );
        if (!workspaceRegistry || !archive) {
          throw new Error('Watch and Fix unavailable');
        }
        await archive.runSharedMany([sessionId], async () => {
          generationGuard.assertOpen();
          const owner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
          if (
            owner.kind !== 'found' ||
            owner.runtime.bridge !== getBridge() ||
            !owner.runtime.trusted
          ) {
            throw new Error('Watch and Fix requires its trusted live session');
          }
          const input = {
            workspaceRegistry,
            runtime: owner.runtime,
            sessionId,
            prUrl,
            task,
            autonomous,
            ...(takeOver === true ? { takeOver: true } : {}),
            assertCallerPromptActive,
          };
          generationGuard.assertOpen();
          assertCallerPromptActive();
          await (
            action === 'register' ? registerAutofixWatch : disableAutofixWatch
          )(input);
        });
        void refresh?.();
      };
    },
    async startReconciler({
      workspaceRegistry,
      fleet,
      getSessionPrRefreshTimer: readSessionPrRefreshTimer,
      runtimeReady,
      addAppDrain,
    }: {
      workspaceRegistry: WorkspaceRegistry;
      fleet: Pick<AutofixPrFleetController, 'getSnapshot'>;
      getSessionPrRefreshTimer?: () =>
        | { isRefreshAvailable(): boolean; intervalMs?: number }
        | undefined;
      runtimeReady: Promise<void>;
      addAppDrain: (drain: () => Promise<void>) => void;
    }) {
      const [{ createAutofixWatchReconciler }, sessionPrRefresh] =
        await Promise.all([
          import('./server/autofix-watch-reconciler.js'),
          import('./server/session-pr-refresh.js').catch(() => undefined),
        ]);
      let resolveInterval:
        | ((
            env: Readonly<Record<string, string | undefined>>,
          ) => number | undefined)
        | undefined;
      try {
        const candidate = sessionPrRefresh?.resolveSessionPrRefreshIntervalMs;
        if (typeof candidate === 'function') resolveInterval = candidate;
      } catch {
        // A partial module mock in tests may expose only the timer factory.
      }
      refreshModuleAvailable = resolveInterval !== undefined;
      getSessionPrRefreshTimer = readSessionPrRefreshTimer;
      const configuredNativeIntervalMs =
        options.hostedHarness || !resolveInterval
          ? undefined
          : resolveInterval(options.runtimeBaseEnv);
      const reconciler = createAutofixWatchReconciler(
        workspaceRegistry,
        fleet,
        undefined,
        () => {
          const timer = getSessionPrRefreshTimer?.();
          return {
            enabled:
              configuredNativeIntervalMs !== undefined &&
              refreshModuleAvailable &&
              (timer?.isRefreshAvailable() ?? true),
            intervalMs: timer?.intervalMs ?? configuredNativeIntervalMs,
          };
        },
      );
      refresh = reconciler.notifyChange;
      addAppDrain(reconciler.stop);
      void runtimeReady.then(reconciler.start, () => undefined);
      return { reconciler };
    },
  };
}
