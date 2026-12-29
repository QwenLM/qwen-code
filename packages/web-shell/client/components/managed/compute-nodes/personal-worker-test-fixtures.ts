/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type {
  PersonalWorkspaceRecord,
  WorkerGatewayNode,
} from './worker-gateway-client';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function makeWorkerNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'node-mac-128',
    displayName: 'MacBook Pro',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    clientVersion: '0.32.0',
    platform: 'darwin',
    capabilities: ['git'],
    allowedRoots: ['/Users/wenshao/git'],
    lastHeartbeatAt: Date.now(),
    revokedAt: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    cpuCores: 12,
    memoryFreeBytes: 16 * 1024 * 1024 * 1024,
    diskFreeBytes: 250 * 1024 * 1024 * 1024,
    activeSessions: 0,
    maxSessions: 8,
    activeTurns: 0,
    maxTurns: 4,
    weight: 100,
    draining: false,
    ...overrides,
  };
}

export function makePersonalWorkspace(
  overrides: Partial<PersonalWorkspaceRecord> = {},
): PersonalWorkspaceRecord {
  return {
    workspaceId: 'pw_e3690eef6ced117d',
    nodeId: 'node-mac-128',
    canonicalRoot: '/Users/wenshao/git/fastjson2',
    virtualMountRoot: '/personal/pw_e3690eef6ced117d',
    aliasPath: '/personal/pw_e3690eef6ced117d',
    displayName: 'fastjson2',
    isolationClass: 'session',
    createdAt: Date.now() - 5_000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

export async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
