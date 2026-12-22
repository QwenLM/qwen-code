/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Argv } from 'yargs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  writeDaemonDiscovery,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '@qwen-code/serve/daemon-discovery.js';
import {
  DaemonWorkspaceCommandError,
  daemonWorkspaceCommand,
  formatWorkspaceListLines,
  handleDaemonWorkspaceAdd,
  handleDaemonWorkspaceList,
  handleDaemonWorkspaceRemove,
  resolveDaemonWorkspaceToken,
  resolveWorkspacePathInput,
  resolveWorkspaceRemoveSelector,
  selectWorkspaceDaemon,
} from './daemon-workspace.js';

const RECORD_STARTED_AT = '2026-12-13T00:00:00.000Z';
// The default record names this live test process, so the alive filter needs a
// start time that matches its fixed `startedAt`. Tests that exercise identity
// override this seam deliberately.
const LIVE_PROCESS_DEPS = {
  processStartedAt: () => Date.parse(RECORD_STARTED_AT),
};

function makeRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
  return {
    v: 1,
    pid: process.pid,
    port: 4170,
    hostname: '127.0.0.1',
    url: 'http://127.0.0.1:4170',
    workspaces: ['/tmp/primary'],
    startupWorkspaces: ['/tmp/primary'],
    primaryWorkspace: '/tmp/primary',
    startedAt: RECORD_STARTED_AT,
    auth: 'none',
    ...overrides,
  };
}

function makeEntry(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryEntry {
  const record = makeRecord(overrides);
  return { record, path: `/tmp/daemon-${record.port}.json` };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('qwen daemon workspace command', () => {
  let tmpDir: string;
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-ws-cmd-'));
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutLines.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers list, add, and remove subcommands', () => {
    const mockYargs = {
      option: vi.fn().mockReturnThis(),
      command: vi.fn().mockReturnThis(),
      demandCommand: vi.fn().mockReturnThis(),
      version: vi.fn().mockReturnThis(),
    };
    const builder = daemonWorkspaceCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('daemon workspace builder must be a function');
    }
    builder(mockYargs as unknown as Argv);

    expect(mockYargs.command.mock.calls.map((call) => call[0].command)).toEqual(
      ['list', 'add <path>', 'remove <workspace>'],
    );
  });

  describe('selectWorkspaceDaemon', () => {
    it('filters stale same-namespace records when --port is omitted', () => {
      const stale = makeEntry({
        port: 4170,
        pid: 999999,
        pidNamespace: 'pid:[1]',
      });
      const live = makeEntry({
        port: 4171,
        pid: 12345,
        pidNamespace: 'pid:[1]',
      });

      const selected = selectWorkspaceDaemon([stale, live], {
        isAlive: (pid) => pid === 12345,
        pidNamespace: 'pid:[1]',
      });
      expect(selected.record.port).toBe(4171);
    });

    it('requires --port when multiple running daemons are registered', () => {
      const first = makeEntry({ port: 4170, pid: 100 });
      const second = makeEntry({ port: 4171, pid: 101 });

      expect(() =>
        selectWorkspaceDaemon([first, second], {
          isAlive: () => true,
          processStartedAt: () => Date.parse(RECORD_STARTED_AT),
        }),
      ).toThrow(/More than one running daemon.*4170, 4171/);
    });

    it('keeps a foreign-namespace record when this process cannot resolve its own namespace', () => {
      const foreign = makeEntry({
        port: 4170,
        pid: 999999,
        pidNamespace: 'pid:[1]',
      });
      // A pid we cannot address proves neither life nor death: the record must
      // survive selection instead of being read as a dead local pid.
      expect(
        selectWorkspaceDaemon([foreign], {
          isAlive: () => false,
          pidNamespace: undefined,
        }).record.port,
      ).toBe(4170);
    });

    it('rejects out-of-range --port values', () => {
      expect(() =>
        selectWorkspaceDaemon([makeEntry()], { port: 70_000 }),
      ).toThrow(/--port must be an integer/);
    });
  });

  describe('resolveDaemonWorkspaceToken', () => {
    it('prefers explicit --token over QWEN_SERVER_TOKEN and persisted token', () => {
      const bearer = makeRecord({ auth: 'bearer' });
      const readToken = vi.fn(() => 'stored-token');
      expect(
        resolveDaemonWorkspaceToken(bearer, {
          token: 'cli-token',
          env: { QWEN_SERVER_TOKEN: 'env-token' },
          readToken,
        }),
      ).toBe('cli-token');
      expect(
        resolveDaemonWorkspaceToken(bearer, {
          env: { QWEN_SERVER_TOKEN: 'env-token' },
          readToken,
          identityVerified: () => true,
        }),
      ).toBe('env-token');
      expect(
        resolveDaemonWorkspaceToken(bearer, {
          env: {},
          readToken,
          identityVerified: () => true,
        }),
      ).toBe('stored-token');
      expect(readToken).toHaveBeenCalledTimes(1);
    });

    it('withholds ambient tokens when the listener identity is unverified, and keeps --token unconditional', () => {
      const bearer = makeRecord({ auth: 'bearer' });
      const readToken = vi.fn(() => 'stored-token');
      // A dead pid / mismatched start time means an unrelated process may own
      // the recorded port; the ambient credential must not be sent to it.
      expect(
        resolveDaemonWorkspaceToken(bearer, {
          env: { QWEN_SERVER_TOKEN: 'env-token' },
          readToken,
          identityVerified: () => false,
        }),
      ).toBeUndefined();
      expect(readToken).not.toHaveBeenCalled();
      expect(
        resolveDaemonWorkspaceToken(bearer, {
          token: 'explicit-token',
          env: { QWEN_SERVER_TOKEN: 'env-token' },
          identityVerified: () => false,
        }),
      ).toBe('explicit-token');
    });

    it('never sends an ambient token to an auth=none record', () => {
      const readToken = vi.fn(() => 'stored-token');
      expect(
        resolveDaemonWorkspaceToken(makeRecord({ auth: 'none' }), {
          env: { QWEN_SERVER_TOKEN: 'env-secret' },
          readToken,
          identityVerified: () => true,
        }),
      ).toBeUndefined();
      expect(readToken).not.toHaveBeenCalled();
    });

    it('skips persisted token lookup for auth=none records', () => {
      const readToken = vi.fn(() => 'stored-token');
      expect(
        resolveDaemonWorkspaceToken(makeRecord({ auth: 'none' }), {
          env: {},
          readToken,
        }),
      ).toBeUndefined();
      expect(readToken).not.toHaveBeenCalled();
    });
  });

  describe('path and selector resolution', () => {
    it('resolves relative paths and passes ssh:// targets verbatim', () => {
      expect(resolveWorkspacePathInput('./sub', '/base/root')).toBe(
        path.resolve('/base/root', 'sub'),
      );
      expect(resolveWorkspacePathInput('ssh://host/srv/repo', '/base')).toBe(
        'ssh://host/srv/repo',
      );
    });

    it('preserves bare workspace IDs and canonicalizes existing symlinked paths for remove', () => {
      expect(resolveWorkspaceRemoveSelector('a1b2c3d4e5f60718', tmpDir)).toBe(
        'a1b2c3d4e5f60718',
      );
      const realDir = path.join(tmpDir, 'real-repo');
      const linkDir = path.join(tmpDir, 'link-repo');
      fs.mkdirSync(realDir);
      fs.symlinkSync(realDir, linkDir);

      expect(resolveWorkspaceRemoveSelector('./link-repo', tmpDir)).toBe(
        fs.realpathSync.native(realDir),
      );
    });

    it('refuses an ssh:// removal selector and names the selectors that work', () => {
      expect(() =>
        resolveWorkspaceRemoveSelector('ssh://host/srv/repo', tmpDir),
      ).toThrow(/qwen daemon workspace list/);
    });

    it('resolves a bare existing directory name as a path, and keeps a bare non-directory as an id', () => {
      const bareDir = path.join(tmpDir, 'alpha-repo');
      fs.mkdirSync(bareDir);
      // Positive arm: `remove alpha-repo` from the parent resolves the directory.
      expect(resolveWorkspaceRemoveSelector('alpha-repo', tmpDir)).toBe(
        fs.realpathSync.native(bareDir),
      );
      // Negative control: an unknown bare token stays a workspace id, so id
      // removal is not silently reinterpreted as a relative path.
      expect(resolveWorkspaceRemoveSelector('f233df9fb0a74896', tmpDir)).toBe(
        'f233df9fb0a74896',
      );
      // A bare name that names a file (not a directory) also stays an id.
      const bareFile = path.join(tmpDir, 'not-a-dir');
      fs.writeFileSync(bareFile, 'x');
      expect(resolveWorkspaceRemoveSelector('not-a-dir', tmpDir)).toBe(
        'not-a-dir',
      );
    });
  });

  describe('list / add / remove handlers', () => {
    it('lists user workspaces, omitting internal live-conversation runtimes', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          workspaces: [
            {
              id: 'primary-id',
              cwd: '/tmp/primary',
              primary: true,
              trusted: true,
              removable: false,
              startup: true,
            },
            {
              id: 'startup-id',
              cwd: '/tmp/startup-sec',
              displayName: 'API',
              primary: false,
              trusted: true,
              removable: true,
              startup: true,
            },
            {
              id: 'live-id',
              cwd: '/tmp/conversations',
              primary: false,
              trusted: true,
              removable: false,
              kind: 'live',
            },
          ],
        }),
      );

      await handleDaemonWorkspaceList(
        { port: 4170 },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      // Pin the request itself, like the sibling add/remove tests: a wrong path
      // or method would otherwise stay green while the real CLI 404s.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [listUrl, listInit] = fetchImpl.mock.calls[0]!;
      expect(String(listUrl)).toBe('http://127.0.0.1:4170/capabilities');
      expect(listInit?.method).toBe('GET');

      const output = stdoutLines.join('');
      expect(output).toContain('primary-id  /tmp/primary [primary, startup]');
      expect(output).toContain(
        'startup-id  /tmp/startup-sec "API" [startup, removable]',
      );
      expect(output).not.toContain('live-id');
    });

    it('emits JSON for list when --json is set', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          workspaces: [
            {
              id: 'primary-id',
              cwd: '/tmp/primary',
              primary: true,
              trusted: true,
              removable: false,
              startup: true,
            },
          ],
        }),
      );

      await handleDaemonWorkspaceList(
        { port: 4170, json: true },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [jsonUrl, jsonInit] = fetchImpl.mock.calls[0]!;
      expect(String(jsonUrl)).toBe('http://127.0.0.1:4170/capabilities');
      expect(jsonInit?.method).toBe('GET');

      const parsed = JSON.parse(stdoutLines.join('')) as {
        port: number;
        workspaces: Array<{ id: string }>;
      };
      expect(parsed.port).toBe(4170);
      expect(parsed.workspaces).toHaveLength(1);
      expect(parsed.workspaces[0]?.id).toBe('primary-id');
    });

    it('adds a workspace with persist, displayName, and bearer auth', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170, auth: 'bearer' }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'ws-new',
            cwd: path.resolve(tmpDir, 'repo'),
            displayName: 'New Repo',
            primary: false,
            trusted: false,
            removable: true,
            // The daemon omits `persisted` when it did not persist; it never
            // sends `false`. Mirror that real wire shape.
          },
          201,
        ),
      );

      await handleDaemonWorkspaceAdd(
        {
          port: 4170,
          path: './repo',
          name: 'New Repo',
          persist: false,
          token: 'secret-tok',
        },
        {
          discoveryDir: tmpDir,
          ...LIVE_PROCESS_DEPS,
          cwd: tmpDir,
          fetchImpl,
          env: {},
        },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe('http://127.0.0.1:4170/workspaces');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(
        'Bearer secret-tok',
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        cwd: path.resolve(tmpDir, 'repo'),
        persist: false,
        displayName: 'New Repo',
      });
      expect(stdoutLines.join('')).toContain(
        `Added workspace ws-new (${path.resolve(tmpDir, 'repo')}) (untrusted, ephemeral) on port 4170.`,
      );
    });

    it('omits the ephemeral note when the add persists (negative control)', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'ws-per',
            cwd: path.resolve(tmpDir, 'repo'),
            primary: false,
            trusted: true,
            removable: true,
            persisted: true,
          },
          201,
        ),
      );

      await handleDaemonWorkspaceAdd(
        { port: 4170, path: './repo' },
        {
          discoveryDir: tmpDir,
          ...LIVE_PROCESS_DEPS,
          cwd: tmpDir,
          fetchImpl,
          env: {},
        },
      );

      const out = stdoutLines.join('');
      expect(out).toContain('Added workspace ws-per');
      expect(out).not.toContain('ephemeral');
      expect(
        JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)),
      ).toMatchObject({ persist: true });
    });

    it('removes a startup workspace and prints a launch-script note to stderr', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-startup',
          workspaceCwd: '/tmp/startup-sec',
          startup: true,
          forced: false,
          persistedRegistrationRemoved: true,
        }),
      );

      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-startup', force: false },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe('http://127.0.0.1:4170/workspaces/ws-startup');
      expect(init?.method).toBe('DELETE');
      expect(JSON.parse(String(init?.body))).toEqual({ force: false });
      expect(stdoutLines.join('')).toContain(
        'Removed workspace ws-startup (/tmp/startup-sec) from port 4170.',
      );
      expect(stderrLines.join('')).toContain('--workspace');
      expect(stderrLines.join('')).toContain('qwen daemon restart');
    });

    it('does not promise omission when the discovery record write failed', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-startup',
          workspaceCwd: '/tmp/startup-sec',
          startup: true,
          discoveryRecordWarning: true,
          forced: false,
          persistedRegistrationRemoved: true,
        }),
      );

      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-startup', force: false },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      const stderr = stderrLines.join('');
      expect(stderr).toContain('could not update its discovery record');
      expect(stderr).not.toContain('It has been omitted');
      expect(stderr).toContain('may still replay it');
      expect(stderr).toContain('external launch script');
    });

    it('refuses a bootstrap capabilities body that carries no workspace list', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({ v: 1, workspaceCwd: '/tmp/primary', features: [] }),
        );

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170, json: true },
          { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
        ),
      ).rejects.toThrow(/no workspace list/);
      expect(stdoutLines.join('')).toBe('');
    });

    it('surfaces busy counts and a --force hint on 409 workspace_busy', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity: {
              sessions: 2,
              activePrompts: 1,
              channelWorkers: 1,
            },
          },
          409,
        ),
      );

      await expect(
        handleDaemonWorkspaceRemove(
          { port: 4170, workspace: 'ws-busy' },
          { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
        ),
      ).rejects.toMatchObject({
        name: DaemonWorkspaceCommandError.name,
        code: 'workspace_busy',
        message: expect.stringMatching(
          /sessions=2, activePrompts=1, channelWorkers=1.*--force/,
        ),
      });
    });

    it('names workspaceRuntime when it is the only busy counter', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity: { workspaceRuntime: 1 },
          },
          409,
        ),
      );

      await expect(
        handleDaemonWorkspaceRemove(
          { port: 4170, workspace: 'ws-mgmt' },
          { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
        ),
      ).rejects.toThrow(/workspaceRuntime=1/);
    });

    it('diagnoses a non-JSON success body instead of a TypeError', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('<html>', { status: 200 }));

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
        ),
      ).rejects.toThrow(
        /returned a non-JSON response \(HTTP 200\); is it still a qwen daemon\?/,
      );
    });

    it('rejects a hostile 200 payload on add instead of reporting success', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const payloads: unknown[] = [
        { ok: true },
        { id: 'ws-new', cwd: '' },
        { id: '   ', cwd: '/tmp/repo' },
        { id: 7, cwd: '/tmp/repo' },
      ];
      for (const body of payloads) {
        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(jsonResponse(body, 201));
        await expect(
          handleDaemonWorkspaceAdd(
            { port: 4170, path: './repo' },
            { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
          ),
        ).rejects.toThrow(
          /returned an unexpected workspace payload; is it still a qwen daemon\?/,
        );
      }
      expect(stdoutLines.join('')).not.toContain('Added workspace');
    });

    it('rejects a hostile 200 payload on remove instead of reporting success', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const payloads: unknown[] = [
        { ok: true },
        { removed: false, workspaceId: 'ws-x', workspaceCwd: '/tmp/x' },
        { removed: 'yes', workspaceId: 'ws-x', workspaceCwd: '/tmp/x' },
        { removed: true, workspaceId: '', workspaceCwd: '/tmp/x' },
        { removed: true, workspaceId: 'ws-x', workspaceCwd: '' },
      ];
      for (const body of payloads) {
        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(jsonResponse(body));
        await expect(
          handleDaemonWorkspaceRemove(
            { port: 4170, workspace: 'ws-x' },
            { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
          ),
        ).rejects.toThrow(
          /did not confirm the removal; is it still a qwen daemon\?/,
        );
      }
      expect(stdoutLines.join('')).not.toContain('Removed workspace');
      expect(stderrLines.join('')).not.toContain('--workspace');
    });

    it('names the unverified listener identity instead of blaming an env token the operator already set', async () => {
      writeDaemonDiscovery(
        makeRecord({ port: 4170, auth: 'bearer', pid: process.pid }),
        tmpDir,
      );
      const fetchImpl = vi.fn<typeof fetch>();

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl,
            env: { QWEN_SERVER_TOKEN: 'env-secret' },
            identityVerified: () => false,
          },
        ),
      ).rejects.toThrow(/listener identity unverified.*Pass --token/s);
      // The request is never made, so no credential can reach the listener.
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('keeps the generic 401 guidance when no ambient token exists to withhold', async () => {
      writeDaemonDiscovery(
        makeRecord({ port: 4170, auth: 'bearer', pid: process.pid }),
        tmpDir,
      );
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl,
            env: {},
            readToken: () => undefined,
            identityVerified: () => false,
          },
        ),
      ).rejects.toThrow(/Authentication required/);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('withholds the ambient token through the DEFAULT identity verifier (no injected override)', async () => {
      // The process is alive and addressable, but its start time cannot be
      // established: selection keeps the record (matchesRecord tolerates an
      // unknown start) while the identity verifier refuses it. Nothing here
      // stubs identityVerified, so this pins the production default wiring.
      writeDaemonDiscovery(
        makeRecord({ port: 4170, auth: 'bearer', pid: process.pid }),
        tmpDir,
      );
      const fetchImpl = vi.fn<typeof fetch>();

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          {
            discoveryDir: tmpDir,
            fetchImpl,
            env: { QWEN_SERVER_TOKEN: 'env-secret' },
            pidNamespace: () => undefined,
            processStartedAt: () => undefined,
          },
        ),
      ).rejects.toThrow(/listener identity unverified/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses a stale record on --port even with an explicit --token, and never sends a token to an auth=none record', async () => {
      writeDaemonDiscovery(
        makeRecord({ port: 4170, auth: 'bearer', pid: 999999 }),
        tmpDir,
      );
      const fetchImpl = vi.fn<typeof fetch>();

      await expect(
        handleDaemonWorkspaceRemove(
          { port: 4170, workspace: 'ws-x', token: 'operator-token' },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl,
            env: {},
            isAlive: () => false,
            pidNamespace: () => 'pid:[1]',
          },
        ),
      ).rejects.toThrow(/No running daemon is registered on port 4170/);
      expect(fetchImpl).not.toHaveBeenCalled();

      // auth=none: an explicit token is not forwarded either (attach parity).
      expect(
        resolveDaemonWorkspaceToken(makeRecord({ auth: 'none' }), {
          token: 'operator-token',
          env: {},
        }),
      ).toBeUndefined();
    });

    it('scrubs ANSI/OSC sequences from daemon-supplied list text', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          workspaces: [
            {
              id: 'ws-1',
              cwd: '/tmp/\u001b[31mred\u001b[0m',
              displayName: 'evil\u001b]0;pwned\u0007name',
              primary: false,
              trusted: true,
              removable: true,
            },
          ],
        }),
      );

      await handleDaemonWorkspaceList(
        { port: 4170 },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      const out = stdoutLines.join('');
      expect(out).not.toContain('\u001b');
      expect(out).not.toContain('\u0007');
      expect(out).toContain('ws-1');
    });

    it('forwards --force in the DELETE body and prints the forced suffix', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-forced',
          workspaceCwd: '/tmp/forced',
          forced: true,
          persistedRegistrationRemoved: false,
        }),
      );

      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-forced', force: true },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );

      const [, init] = fetchImpl.mock.calls[0]!;
      expect(JSON.parse(String(init?.body))).toEqual({ force: true });
      expect(stdoutLines.join('')).toContain('(forced)');
    });

    it('never renders a non-numeric busy counter, so escapes cannot reach stderr', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity: {
              sessions: '\u001b]52;c;ZXZpbA==\u0007',
              activePrompts: 1,
              memoryTasks: { toString: 'nope' },
              channelWorkers: Number.NaN,
            },
          },
          409,
        ),
      );

      const thrown = await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-busy' },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      ).catch((error: unknown) => error as Error);

      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).not.toContain('\u001b');
      expect(message).not.toContain('\u0007');
      expect(message).not.toContain('[object Object]');
      expect(message).not.toContain('NaN');
      // The legitimate numeric counter still renders byte-identically.
      expect(message).toContain('activePrompts=1');
      expect(message).not.toContain('sessions=');
    });

    it('surfaces a token read failure instead of generic 401 advice', async () => {
      writeDaemonDiscovery(
        makeRecord({ port: 4170, auth: 'bearer', pid: process.pid }),
        tmpDir,
      );
      const fetchImpl = vi.fn<typeof fetch>();

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl,
            env: {},
            identityVerified: () => true,
            readToken: () => {
              throw new Error('EACCES: permission denied');
            },
          },
        ),
      ).rejects.toThrow(/could not read the daemon token: EACCES/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('reports malformed 2xx entries instead of throwing a TypeError', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const listFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({ workspaces: [{ name: 'x' }, null] }),
        );
      await handleDaemonWorkspaceList(
        { port: 4170 },
        {
          discoveryDir: tmpDir,
          ...LIVE_PROCESS_DEPS,
          fetchImpl: listFetch,
          env: {},
        },
      );
      // A field-less entry is reported (empty id/cwd), not thrown on.
      expect(stdoutLines.join('')).toContain('[untrusted]');

      // A field-less body is not a registration: it must fail with the
      // command's own diagnostic rather than report a success that never
      // happened.
      const addFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({}, 201));
      await expect(
        handleDaemonWorkspaceAdd(
          { port: 4170, path: './repo' },
          {
            discoveryDir: tmpDir,
            cwd: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl: addFetch,
            env: {},
          },
        ),
      ).rejects.toThrow(DaemonWorkspaceCommandError);

      const removeFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse([]));
      await expect(
        handleDaemonWorkspaceRemove(
          { port: 4170, workspace: 'ws-x' },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl: removeFetch,
            env: {},
          },
        ),
      ).rejects.toThrow(/non-JSON response/);
    });

    it('prints the startup note to stderr for --json removals, and stays silent otherwise', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const startupFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-startup',
          workspaceCwd: '/tmp/startup',
          startup: true,
        }),
      );
      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-startup', json: true },
        {
          discoveryDir: tmpDir,
          ...LIVE_PROCESS_DEPS,
          fetchImpl: startupFetch,
          env: {},
        },
      );
      expect(JSON.parse(stdoutLines.join(''))).toMatchObject({ startup: true });
      expect(stderrLines.join('')).toContain('--workspace');

      stdoutLines.length = 0;
      stderrLines.length = 0;
      const dynamicFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-dynamic',
          workspaceCwd: '/tmp/dynamic',
        }),
      );
      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-dynamic', json: true },
        {
          discoveryDir: tmpDir,
          ...LIVE_PROCESS_DEPS,
          fetchImpl: dynamicFetch,
          env: {},
        },
      );
      expect(stderrLines.join('')).toBe('');
    });

    it('warns when the daemon could not update its discovery record', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170 }), tmpDir);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          workspaceId: 'ws-warn',
          workspaceCwd: '/tmp/warn',
          discoveryRecordWarning: true,
        }),
      );
      await handleDaemonWorkspaceRemove(
        { port: 4170, workspace: 'ws-warn' },
        { discoveryDir: tmpDir, ...LIVE_PROCESS_DEPS, fetchImpl, env: {} },
      );
      expect(stderrLines.join('')).toContain(
        'could not update its discovery record',
      );
    });

    it('reports authentication guidance on HTTP 401', async () => {
      writeDaemonDiscovery(makeRecord({ port: 4170, auth: 'bearer' }), tmpDir);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));

      await expect(
        handleDaemonWorkspaceList(
          { port: 4170 },
          {
            discoveryDir: tmpDir,
            ...LIVE_PROCESS_DEPS,
            fetchImpl,
            env: {},
            readToken: () => undefined,
          },
        ),
      ).rejects.toThrow(/QWEN_SERVER_TOKEN/);
    });
  });

  it('formats empty and non-removable list lines cleanly', () => {
    expect(formatWorkspaceListLines([])).toEqual(['No workspaces registered.']);
    expect(
      formatWorkspaceListLines([
        {
          id: 'ws-pinned',
          cwd: '/tmp/pinned',
          primary: false,
          trusted: false,
          removable: false,
        },
      ]),
    ).toEqual(['ws-pinned  /tmp/pinned [untrusted, pinned]']);
  });
});
