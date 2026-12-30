/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import type { SseAdmissionCaps } from '../daemon-status.js';
import type { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { mountLazyRoutes } from './lazy-route.js';

export function createGeneratedUiPolicyNotifier() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Policy subscribers must not break cache invalidation.
        }
      }
    },
  };
}

export function mountGeneratedUiRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    trustedLoopbackMode: boolean;
    daemonEnv: Readonly<NodeJS.ProcessEnv>;
    modelEnv: Readonly<NodeJS.ProcessEnv>;
    runtimeToken?: string;
    strictGate: RequestHandler;
    subscribePolicyChange: (listener: () => void) => () => void;
    sseAdmissionCaps?: SseAdmissionCaps;
    serveAppLifecycle?: Pick<ServeAppLifecycleController, 'addAppDrain'>;
  },
) {
  mountLazyRoutes(app, {
    match: (req) =>
      /^\/workspaces\/[^/]+\/generated-ui\/(?:runtime|usage|events)\/?$/i.test(
        req.path,
      ),
    register: async (router) =>
      (
        await import('../routes/workspace-generated-ui.js')
      ).registerWorkspaceGeneratedUi(router, deps),
  });
}
