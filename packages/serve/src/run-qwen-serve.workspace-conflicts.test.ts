/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { runQwenServe } from './run-qwen-serve.js';

// Simulate an early resolver pass (e.g., a symlink swapped between checks) so
// the post-canonicalization guard in runQwenServe is exercised directly.
vi.mock('./workspace-inputs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspace-inputs.js')>();
  return {
    ...actual,
    resolveWorkspaceInputs: (workspace: unknown) => {
      if (Array.isArray(workspace)) {
        return workspace.map((value) => String(value));
      }
      if (workspace === undefined) return [process.cwd()];
      return [String(workspace)];
    },
  };
});

describe('runQwenServe post-canonicalization --workspace conflict guard', () => {
  let scratch: string;
  let workspace: string;
  let sibling: string;
  let dotPrefixedSibling: string;
  let nestedChild: string;
  let workspaceAlias: string;
  let nestedAlias: string;

  beforeEach(() => {
    scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-workspace-conflicts-')),
    );
    workspace = path.join(scratch, 'ws-alpha');
    sibling = path.join(scratch, 'ws-alpha-sibling');
    dotPrefixedSibling = path.join(scratch, '..config');
    nestedChild = path.join(workspace, 'nested-child');
    workspaceAlias = path.join(scratch, 'ws-alpha-link');
    nestedAlias = path.join(scratch, 'ws-nested-link');
    for (const directory of [
      workspace,
      sibling,
      dotPrefixedSibling,
      nestedChild,
    ]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.symlinkSync(workspace, workspaceAlias, 'junction');
    fs.symlinkSync(nestedChild, nestedAlias, 'junction');
    vi.stubEnv('HOME', scratch);
    vi.stubEnv('USERPROFILE', scratch);
    vi.stubEnv('QWEN_HOME', path.join(scratch, '.qwen'));
    vi.stubEnv('QWEN_CONVERSATIONS_DIR', undefined);
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
    for (const alias of [workspaceAlias, nestedAlias]) {
      try {
        fs.unlinkSync(alias);
      } catch {
        // The scratch cleanup below handles remaining entries.
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  async function bootError(
    workspaces: readonly string[],
    maxRegisteredWorkspaces: number,
  ): Promise<string> {
    try {
      await runQwenServe({
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [...workspaces],
        maxRegisteredWorkspaces,
        serveWebShell: false,
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected runQwenServe to reject during startup');
  }

  it('rejects exact duplicate workspaces after canonicalization', async () => {
    expect(await bootError([workspace, workspace], 1)).toBe(
      `Duplicate --workspace value resolves to ${JSON.stringify(workspace)}.`,
    );
  });

  it('rejects a symlink alias resolving to the same canonical workspace', async () => {
    expect(await bootError([workspace, workspaceAlias], 1)).toBe(
      `Duplicate --workspace value resolves to ${JSON.stringify(workspace)}.`,
    );
  });

  it.each([
    ['parent then child', () => [workspace, nestedChild]],
    ['child then parent', () => [nestedChild, workspace]],
    ['parent then symlinked child', () => [workspace, nestedAlias]],
    ['symlinked child then parent', () => [nestedAlias, workspace]],
  ] as const)(
    'rejects nested workspaces (%s) after canonicalization',
    async (_label, build) => {
      expect(await bootError(build(), 1)).toBe(
        `Nested --workspace values are not supported: ` +
          `${JSON.stringify(nestedChild)} is inside ${JSON.stringify(workspace)}.`,
      );
    },
  );

  it('allows distinct sibling-prefix and dot-prefixed workspaces past the conflict guard', async () => {
    expect(await bootError([workspace, sibling, dotPrefixedSibling], 2)).toBe(
      'At most 2 --workspace values may be registered.',
    );
  });
});
