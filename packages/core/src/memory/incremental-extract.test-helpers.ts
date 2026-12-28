/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { extractIncrementally } from './incremental-extract.js';

const mocks = vi.hoisted(() => ({
  predict: vi.fn(),
  run: vi.fn(),
  permission: vi.fn(),
  user: vi.fn(),
  load: vi.fn(),
  reread: vi.fn(),
  cleanup: vi.fn(),
}));
export { mocks };
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: mocks.predict }));
vi.mock('../core/nonInteractiveToolExecutor.js', () => ({
  executeToolCall: mocks.run,
}));
vi.mock('../tools/agent/agent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/agent/agent.js')>()),
  createApprovalModeOverride: async (config: Config) => ({
    config,
    cleanup: mocks.cleanup,
  }),
}));
vi.mock('./structured-scan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./structured-scan.js')>()),
  rereadAutoMemoryDocument: mocks.reread,
  scanAutoMemoryTopicDocuments: mocks.load,
  scanUserAutoMemoryTopicDocuments: mocks.user,
}));

export const root = process.cwd();
export const config = {
  getSessionId: () => 'session',
  getProjectMemoryOwner: () => undefined,
  getProjectRoot: () => root,
  getManagedAutoMemoryEnabled: () => true,
  getMemoryAgentTimeoutMinutes: () => 1,
  getPermissionManager: () => ({
    hasRelevantRules: () => true,
    evaluate: mocks.permission,
  }),
} as unknown as Config;
export const change = {
  kind: 'standalone',
  scope: 'project',
  target: 0,
  type: 'project',
  name: 'Release checklist',
  fact: 'For every release use the blue checklist.',
  evidence: 'For every release',
  category: 'practice_standard',
  keywords: ['release', 'checklist'],
};
export const ask = (text = change.fact, signal?: AbortSignal) =>
  extractIncrementally(
    config,
    root,
    'session',
    [{ role: 'user', parts: [{ text }] }],
    undefined,
    signal,
  );
beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue([]);
  mocks.load.mockResolvedValue([]);
  mocks.reread.mockImplementation(async (doc) => doc);
  mocks.permission.mockResolvedValue('allow');
  mocks.predict.mockResolvedValue({ changes: [change] });
  mocks.run.mockResolvedValue({ executionStatus: 'success' });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
