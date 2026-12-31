/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpServerParams } from '@qwen-code/cli/acp';
import { vi } from 'vitest';
import { QwenAcpServer, type QwenAcpServerOptions } from './qwen-acp-server.js';

export const createdQwenAcpServers: QwenAcpServer[] = [];

export interface SetupQwenAcpServerOptions
  extends Partial<QwenAcpServerOptions> {
  readonly getLiveConfig?: (sessionId: string) => unknown;
}

export function setupQwenAcpServer(options: SetupQwenAcpServerOptions = {}) {
  const { getLiveConfig, ...serverOptions } = options;
  const live = new Set<string>();
  const persistSessionCheckpoint = vi.fn(async () => {});
  const extNotification = vi.fn(async () => {});
  const sessionUpdate = vi.fn(async () => {});
  const observers: Array<(event: Record<string, unknown>) => void> = [];
  const manager: Record<string, unknown> = {
    provideHost: vi.fn(),
    subscribe: vi.fn((fn: (event: Record<string, unknown>) => void) => {
      observers.push(fn);
      return () => {};
    }),
    isLive: (id: string) => live.has(id),
    ...(getLiveConfig
      ? {
          get: (id: string) => {
            const config = getLiveConfig(id);
            return config !== undefined
              ? { requireConfig: () => config }
              : undefined;
          },
        }
      : {}),
    requireSession: () => ({ persistSessionCheckpoint }),
    close: vi.fn(async (id: string) => void live.delete(id)),
    shutdown: vi.fn(async () => {}),
  };
  const server = new QwenAcpServer(
    {
      argv: {},
      connection: { extNotification, sessionUpdate },
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    {
      parentCapability: undefined,
      toolGuardInstalled: false,
      ...serverOptions,
    },
  );
  createdQwenAcpServers.push(server);
  return {
    server,
    live,
    manager,
    persistSessionCheckpoint,
    extNotification,
    sessionUpdate,
    emitManagerEvent: (event: Record<string, unknown>) => {
      for (const observer of observers) observer(event);
    },
  };
}

export async function disposeCreatedQwenAcpServers(): Promise<void> {
  while (createdQwenAcpServers.length > 0) {
    await createdQwenAcpServers.pop()?.dispose();
  }
}
