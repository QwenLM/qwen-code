/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invalidateUpdateSettings: vi.fn() }));
vi.mock('../routes/daemon-update.js', () => ({
  invalidateDaemonUpdateSettingsCache: mocks.invalidateUpdateSettings,
}));

import { getServeHost, setServeHost } from '../host.js';
import { currentServeFeaturesForRunQwenServe } from '../run-qwen-serve.js';
import { createServeFeatures } from './serve-features.js';

// Only the invalidation path is exercised here, so the capability inputs the
// advertisement path needs are left out.
const features = () =>
  createServeFeatures({} as Parameters<typeof createServeFeatures>[0]);

const makeRuntimeFeatures = (executionSandboxEnabled = false) =>
  createServeFeatures({
    opts: {
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
    } as Parameters<typeof createServeFeatures>[0]['opts'],
    boundWorkspace: '/tmp/ws',
    persistSettingAvailable: false,
    sessionArtifactsPersistenceAvailable: false,
    sessionGenerationAvailable: () => false,
    sessionBtwStreamAvailable: () => false,
    currentSessionSchedulingAvailable: false,
    workspaceGenerationAvailable: () => false,
    workspaceGenerationOptionsAvailable: () => false,
    reloadAvailable: false,
    channelReloadAvailable: () => false,
    channelControlAvailable: false,
    channelManagementAvailable: false,
    sessionShellCommandEnabled: false,
    multiWorkspaceSessionsEnabled: () => false,
    agentCollaborationEnabled: () => false,
    dynamicWorkspaceRegistrationAvailable: false,
    persistentWorkspaceRegistrationAvailable: false,
    scratchWorkspaceRegistrationAvailable: () => false,
    workspaceRuntimeAvailable: () => false,
    executionSandboxEnabled,
    env: {},
  });

const makeBootstrapFeatures = (executionSandboxEnabled = false) =>
  currentServeFeaturesForRunQwenServe(
    { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
    false,
    false,
    false,
    false,
    false,
    {},
    {
      localPathOpenAvailable: false,
      localTerminalOpenAvailable: false,
      nativeDirectoryPickerAvailable: false,
      worktreeArtifactReleaseAvailable: false,
    },
    false,
    executionSandboxEnabled ? { executionSandboxEnabled: true } : {},
  );

describe('serve features cache invalidation', () => {
  it('invalidates the daemon update settings cache', () => {
    features().invalidateServeFeaturesCache();
    expect(mocks.invalidateUpdateSettings).toHaveBeenCalledTimes(1);
  });

  it.each([
    { item: false, messages: false },
    { item: true, messages: false },
    { item: false, messages: true },
    { item: true, messages: true },
  ])(
    'wires each context inspection capability tag from its own host flag (item=$item, messages=$messages)',
    ({ item, messages }) => {
      const host = getServeHost();
      try {
        setServeHost({
          ...host,
          supportsContextUsageItem: item,
          supportsContextUsageMessages: messages,
        });
        const advertised = makeRuntimeFeatures().currentServeFeatures();
        expect(advertised.includes('session_context_usage_content')).toBe(item);
        expect(advertised.includes('session_context_usage_messages')).toBe(
          messages,
        );
        const sandboxed = makeRuntimeFeatures(true).currentServeFeatures();
        expect(sandboxed).not.toContain('session_context_usage_content');
        expect(sandboxed).not.toContain('session_context_usage_messages');
        const bootstrap = makeBootstrapFeatures();
        expect(bootstrap.includes('session_context_usage_content')).toBe(item);
        expect(bootstrap.includes('session_context_usage_messages')).toBe(
          messages,
        );
        const sandboxedBootstrap = makeBootstrapFeatures(true);
        expect(sandboxedBootstrap).not.toContain(
          'session_context_usage_content',
        );
        expect(sandboxedBootstrap).not.toContain(
          'session_context_usage_messages',
        );
      } finally {
        setServeHost(host);
      }
    },
  );
});
