/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import { readDaemonDiscoveries } from './daemon-discovery.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { makeRuntimeBridge } from './runtime-bridge-test-fixture.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';

describe('runQwenServe scratch root configuration', () => {
  let temporary: string;
  let workspace: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-scratch-root-')),
    );
    workspace = path.join(temporary, 'project');
    fs.mkdirSync(workspace);
    vi.stubEnv('HOME', temporary);
    vi.stubEnv('USERPROFILE', temporary);
    vi.stubEnv('QWEN_HOME', path.join(temporary, '.qwen'));
    vi.stubEnv('QWEN_CONVERSATIONS_DIR', undefined);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(temporary, 'runtime'));
    resetServeFastPathHomeEnvBootstrapForTesting();
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServeFastPathHomeEnvBootstrapForTesting();
    resetHomeEnvBootstrapForTesting();
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it.each(['default', 'explicit'])(
    'protects only the %s scratch root during workspace registration',
    async (source) => {
      const home = path.join(temporary, 'home');
      fs.mkdirSync(home);
      vi.stubEnv('QWEN_HOME', path.join(home, '.qwen'));
      const defaultRoot = path.join(home, '.qwen', 'scratch-workspaces');
      const selected = path.join(temporary, 'separate scratch');
      const root = source === 'explicit' ? selected : defaultRoot;
      vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
        makeRuntimeBridge(),
      );
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          token: 'scratch-test',
          workspace,
          serveWebShell: false,
          ...(source === 'explicit' ? { scratchRoot: selected } : {}),
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(temporary, 'debug'),
        },
      );
      const port = Number(new URL(handle.url).port);
      const discovery = readDaemonDiscoveries().entries.find(
        (entry) => entry.record.port === port,
      );
      expect(discovery).toBeDefined();
      expect(discovery?.record.scratchRoot).toBe(
        source === 'explicit' ? fs.realpathSync.native(selected) : undefined,
      );
      const endpoint = `${handle.url}/workspaces`;
      const register = (body: { cwd: string } | { kind: 'scratch' }) =>
        fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer scratch-test',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      const existing = await register({ cwd: home });
      expect(existing.status).toBe(source === 'explicit' ? 201 : 409);
      expect(await existing.json()).toMatchObject(
        source === 'explicit'
          ? { cwd: home }
          : { code: 'scratch_root_conflict' },
      );
      const response = await register({ kind: 'scratch' });
      expect(response.status).toBe(201);
      const result = (await response.json()) as { cwd: string };
      expect(result).toMatchObject({ trusted: true, persisted: false });
      expect(path.dirname(result.cwd)).toBe(fs.realpathSync.native(root));
      expect(path.basename(result.cwd)).toMatch(/^scratch-/);
      expect(
        fs.existsSync(source === 'explicit' ? defaultRoot : selected),
      ).toBe(false);
    },
  );

  it.each([
    'relative',
    'empty',
    'nul',
    'file',
    'symlink',
    'startup',
    'startup-alias',
    'restored',
    'reserved',
  ] as const)(
    'rejects the %s scratch root before listening without using the default',
    async (kind) => {
      const directory = path.join(temporary, 'private');
      const link = path.join(temporary, 'link');
      const store = new WorkspaceRegistrationStore(
        workspace,
        path.join(temporary, 'store'),
      );
      fs.mkdirSync(directory, { mode: 0o700 });
      if (kind === 'file') fs.writeFileSync(link, 'file');
      if (kind === 'symlink') fs.symlinkSync(directory, link, 'junction');
      if (kind === 'startup-alias') fs.symlinkSync(workspace, link, 'junction');
      if (kind === 'restored') await store.add(directory, 'Retained');
      const roots = {
        relative: 'relative',
        empty: '',
        nul: path.join(temporary, 'invalid\0name'),
        file: link,
        symlink: link + path.sep,
        startup: path.join(workspace, 'nested'),
        'startup-alias': path.join(link, 'nested'),
        restored: path.join(directory, 'nested'),
        reserved: path.join(temporary, 'conversations', 'nested'),
      };
      const listen = vi.spyOn(net.Server.prototype, 'listen');
      await expect(
        runQwenServe(
          {
            port: 0,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace,
            scratchRoot: roots[kind],
            conversationsDir: path.join(temporary, 'conversations'),
          },
          {
            workspaceRegistrationStore: store,
            httpServerFactory: () => {
              throw new Error('listener created');
            },
          },
        ),
      ).rejects.toThrow(/--scratch-root/);
      expect(listen).not.toHaveBeenCalled();
      if (
        kind === 'startup' ||
        kind === 'startup-alias' ||
        kind === 'restored' ||
        kind === 'reserved'
      ) {
        expect(fs.existsSync(roots[kind])).toBe(false);
      }
      expect(
        fs.existsSync(path.join(temporary, '.qwen', 'scratch-workspaces')),
      ).toBe(false);
    },
  );
});
