/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import { QWEN_CODE_DESKTOP_ENV } from '@qwen-code/settings/config/acp-channel-fallback.js';
import {
  createWorkspaceGenerationGuard,
  WorkspaceGenerationClosedError,
} from './workspace-registry.js';

const sshMocks = vi.hoisted(() => ({
  readSshWorkspace: vi.fn(),
}));

vi.mock('./support/serve/ssh-workspace-store.js', () => ({
  readSshWorkspace: sshMocks.readSshWorkspace,
}));

const { createDesktopProjectBridgeOptions } = await import(
  './desktop-project-bridge-options.js'
);

function makeFakeApp(management?: {
  previewDesktopProject: ReturnType<typeof vi.fn>;
}): Application {
  return {
    locals: management ? { workspaceManagementHandle: management } : {},
  } as unknown as Application;
}

describe('createDesktopProjectBridgeOptions', () => {
  beforeEach(() => {
    sshMocks.readSshWorkspace.mockReset();
    sshMocks.readSshWorkspace.mockReturnValue(undefined);
  });

  it.each([
    ['feature disabled', false, '127.0.0.1', { [QWEN_CODE_DESKTOP_ENV]: '1' }],
    ['Desktop env missing', true, '127.0.0.1', {}],
    ['Desktop env not 1', true, '127.0.0.1', { [QWEN_CODE_DESKTOP_ENV]: '0' }],
    ['non-loopback host', true, '0.0.0.0', { [QWEN_CODE_DESKTOP_ENV]: '1' }],
  ] as const)(
    'returns empty options when %s',
    (_name, enabled, hostname, env) => {
      const app = makeFakeApp();
      const build = createDesktopProjectBridgeOptions(
        enabled,
        hostname,
        env,
        () => app,
        () => app,
      );
      expect(build('/tmp/workspace', createWorkspaceGenerationGuard())).toEqual(
        {},
      );
    },
  );

  it('returns empty options for SSH workspaces', () => {
    sshMocks.readSshWorkspace.mockReturnValue({
      host: 'example.com',
      path: '/remote',
    });
    const app = makeFakeApp();
    const build = createDesktopProjectBridgeOptions(
      true,
      '127.0.0.1',
      { [QWEN_CODE_DESKTOP_ENV]: '1' },
      () => app,
      () => app,
    );
    expect(build('/tmp/ssh', createWorkspaceGenerationGuard())).toEqual({});
  });

  it('forwards preview and guards generation, active app, and missing handle', async () => {
    const commit = vi.fn(async (assertActive: () => void) => {
      assertActive();
      return { cwd: '/tmp/demo' };
    });
    const previewDesktopProject = vi.fn(() => ({
      request: { kind: 'empty' as const, path: '/tmp/demo' },
      commit,
    }));
    const app = makeFakeApp({ previewDesktopProject });
    let activeApp: Application | undefined = app;
    const generation = createWorkspaceGenerationGuard();
    const build = createDesktopProjectBridgeOptions(
      true,
      'localhost',
      { [QWEN_CODE_DESKTOP_ENV]: '1' },
      () => app,
      () => activeApp,
    );

    const options = build('/tmp/workspace', generation);
    expect(options.previewDesktopProject).toBeDefined();

    const proposal = options.previewDesktopProject!({
      kind: 'empty',
      path: '/tmp/demo',
    });
    expect(proposal.request).toEqual({ kind: 'empty', path: '/tmp/demo' });
    const assertPromptActive = vi.fn();
    await expect(proposal.commit(assertPromptActive)).resolves.toEqual({
      cwd: '/tmp/demo',
    });
    expect(assertPromptActive).toHaveBeenCalledTimes(1);

    // Active app change aborts commit and future previews.
    activeApp = makeFakeApp();
    await expect(proposal.commit(() => undefined)).rejects.toThrow(
      'The Desktop runtime has changed.',
    );
    expect(() =>
      options.previewDesktopProject!({ kind: 'empty', path: '/tmp/demo' }),
    ).toThrow('The Desktop runtime has changed.');

    // Closing the generation aborts commit and future previews.
    activeApp = app;
    generation.close();
    await expect(proposal.commit(() => undefined)).rejects.toThrow(
      WorkspaceGenerationClosedError,
    );
    expect(() =>
      options.previewDesktopProject!({ kind: 'empty', path: '/tmp/demo' }),
    ).toThrow(WorkspaceGenerationClosedError);

    // Missing management handle rejects preview.
    const appWithoutHandle = makeFakeApp();
    const openGeneration = createWorkspaceGenerationGuard();
    const withoutHandleOptions = createDesktopProjectBridgeOptions(
      true,
      '127.0.0.1',
      { [QWEN_CODE_DESKTOP_ENV]: '1' },
      () => appWithoutHandle,
      () => appWithoutHandle,
    )('/tmp/workspace', openGeneration);
    expect(() =>
      withoutHandleOptions.previewDesktopProject!({
        kind: 'empty',
        path: '/tmp/demo',
      }),
    ).toThrow('Desktop project registration is not available.');
  });
});
