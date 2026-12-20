/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type RequestHandler } from 'express';
import { parseJsoncObject } from '@qwen-code/settings/utils/jsonc-editor.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerAutofixCiRoutes,
  registerWorkspaceQualifiedAutofixCiRoutes,
} from './autofix-ci.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ProbeResult } from '../../commands/autofix-ci/types.js';

function createGitDir(remoteUrl?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'autofix-ci-route-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-b', 'main');
  for (const [key, value] of [
    ['core.hooksPath', '/dev/null'],
    ['user.email', 'test@example.com'],
    ['user.name', 'Test'],
  ]) {
    git('config', key, value);
  }
  if (remoteUrl) git('remote', 'add', 'origin', remoteUrl);
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  return dir;
}

async function listen(app: express.Express): Promise<{
  server: Server;
  baseUrl: string;
}> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad address');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

const noopMutate = (): RequestHandler => (_req, _res, next) => next();

function writeSettings(dir: string, content: string | object): void {
  mkdirSync(join(dir, '.qwen'), { recursive: true });
  writeFileSync(
    join(dir, '.qwen', 'settings.json'),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

const prettyJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe('autofix-ci daemon routes', () => {
  let primaryDir: string;
  let secondaryDir: string;
  let plainDir: string;
  let linkedDir: string | undefined;
  let server: Server | undefined;

  const request = (url: string, method: string, body?: string) =>
    fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body,
          }),
    });

  const jsonReq = (url: string, method: string, body: unknown) =>
    request(url, method, JSON.stringify(body));

  const makeApp = () => {
    const app = express();
    app.use(express.json());
    return app;
  };

  async function start(app: express.Express): Promise<string> {
    const listening = await listen(app);
    server = listening.server;
    return listening.baseUrl;
  }

  const closedGuard = () => {
    throw Object.assign(new Error('closed'), {
      code: 'workspace_generation_closed',
    });
  };

  const waitingProbe = (over: Partial<ProbeResult> = {}): ProbeResult => ({
    action: 'waiting',
    actionable: false,
    host: 'github.com',
    owner: 'acme',
    repo: 'primary',
    branch: 'main',
    tipSha: 'aaaa1111bbbb2222cccc3333',
    lastGreenSha: null,
    checkedAt: '2026-12-19T06:00:00.000Z',
    reason: 'waiting',
    ...over,
  });

  function runtime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
    assertOpen: () => void = () => undefined,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      trusted,
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
  }

  function entry(
    workspaceId: string,
    workspaceCwd: string,
    rt: WorkspaceRuntime,
    state = 'active',
  ): [string, Record<string, unknown>] {
    return [
      workspaceId,
      { workspaceId, workspaceCwd, state, current: { runtime: rt } },
    ];
  }

  function makeRegistry(
    entries: Array<[string, Record<string, unknown>]>,
  ): WorkspaceRegistry {
    const map = new Map(entries);
    return {
      getEntryByWorkspaceId: (id: string) => map.get(id),
      getEntryByWorkspaceCwd: () => undefined,
      listEntries: () => [...map.values()],
    } as unknown as WorkspaceRegistry;
  }

  beforeEach(() => {
    primaryDir = createGitDir('https://github.com/acme/primary.git');
    secondaryDir = createGitDir('https://github.com/acme/secondary.git');
    plainDir = mkdtempSync(join(tmpdir(), 'autofix-ci-plain-'));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    for (const dir of [primaryDir, secondaryDir, plainDir, linkedDir]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    linkedDir = undefined;
    vi.restoreAllMocks();
  });

  it('serves status, config update (preserving other settings), and probe on legacy-primary routes', async () => {
    writeSettings(primaryDir, { theme: 'dark' });

    const probeResult = waitingProbe({
      action: 'healthy',
      lastGreenSha: 'aaaa1111bbbb2222cccc3333',
      reason: 'All watched workflows passed.',
    });
    const runProbeImpl = vi.fn(async () => probeResult);

    const app = makeApp();
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
      runProbeImpl,
    });
    const baseUrl = await start(app);

    const statusRes = await fetch(`${baseUrl}/autofix-ci/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      available: boolean;
      owner: string;
      repo: string;
      config: { enabled: boolean; mode: string };
    };
    expect(statusJson.available).toBe(true);
    expect(statusJson.owner).toBe('acme');
    expect(statusJson.repo).toBe('primary');
    expect(statusJson.config.enabled).toBe(false);
    expect(statusJson.config.mode).toBe('draft_pr');

    const putRes = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      enabled: true,
      mode: 'draft_pr_and_watch',
      pollIntervalMinutes: 15,
    });
    expect(putRes.status).toBe(200);
    const updatedJson = (await putRes.json()) as {
      config: { enabled: boolean; mode: string; pollIntervalMinutes: number };
    };
    expect(updatedJson.config.enabled).toBe(true);
    expect(updatedJson.config.mode).toBe('draft_pr_and_watch');
    expect(updatedJson.config.pollIntervalMinutes).toBe(15);

    const rawSettings = JSON.parse(
      readFileSync(join(primaryDir, '.qwen', 'settings.json'), 'utf8'),
    ) as { theme: string; ciGuard: { enabled: boolean } };
    expect(rawSettings.theme).toBe('dark');
    expect(rawSettings.ciGuard.enabled).toBe(true);

    const badPut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      protectedPaths: [],
    });
    expect(badPut.status).toBe(400);

    const probeRes = await jsonReq(`${baseUrl}/autofix-ci/probe`, 'POST', {
      branch: 'main',
      applyRerun: true,
    });
    expect(probeRes.status).toBe(200);
    expect(runProbeImpl).toHaveBeenCalledWith({
      cwd: primaryDir,
      branch: 'main',
      applyRerun: true,
      force: undefined,
    });
  });

  it('keeps a trusted linked worktree config and state inside that worktree, never the primary checkout', async () => {
    linkedDir = `${primaryDir}-linked`;
    execFileSync('git', ['worktree', 'add', '-b', 'release', linkedDir], {
      cwd: primaryDir,
      stdio: 'ignore',
    });
    const primarySettingsPath = join(primaryDir, '.qwen', 'settings.json');
    const primarySettingsRaw = prettyJson({
      ciGuard: {
        enabled: true,
        branch: 'main',
        mode: 'triage_only',
        maxChangedFiles: 3,
      },
    });
    writeSettings(primaryDir, primarySettingsRaw);
    writeSettings(linkedDir, {
      ciGuard: {
        enabled: true,
        branch: 'release',
        mode: 'draft_pr',
        maxChangedFiles: 7,
      },
    });

    const linkedRuntime = runtime('ws-linked', linkedDir, true);
    const untrustedPrimaryRuntime = runtime('ws-primary', primaryDir, false);
    const registry = makeRegistry([
      entry('ws-linked', linkedDir, linkedRuntime),
      entry('ws-primary', primaryDir, untrustedPrimaryRuntime),
    ]);
    const runProbeImpl = vi.fn(
      async (options: { cwd?: string; branch?: string }) =>
        waitingProbe({ branch: options.branch ?? 'release' }),
    );

    const app = makeApp();
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
      runProbeImpl,
    });
    const baseUrl = await start(app);

    const primaryRes = await fetch(
      `${baseUrl}/workspaces/ws-primary/autofix-ci/status`,
    );
    expect(primaryRes.status).toBe(403);

    const linkedRes = await fetch(
      `${baseUrl}/workspaces/ws-linked/autofix-ci/status`,
    );
    expect(linkedRes.status).toBe(200);
    const linkedJson = (await linkedRes.json()) as {
      owner: string;
      repo: string;
      branch: string;
      config: {
        enabled: boolean;
        mode: string;
        maxChangedFiles: number;
      };
    };
    expect(linkedJson.owner).toBe('acme');
    expect(linkedJson.repo).toBe('primary');
    expect(linkedJson.branch).toBe('release');
    expect(linkedJson.config.enabled).toBe(true);
    expect(linkedJson.config.mode).toBe('draft_pr');
    expect(linkedJson.config.maxChangedFiles).toBe(7);

    const putRes = await jsonReq(
      `${baseUrl}/workspaces/ws-linked/autofix-ci/config`,
      'PUT',
      { mode: 'draft_pr_and_watch' },
    );
    expect(putRes.status).toBe(200);
    const updatedJson = (await putRes.json()) as {
      config: { mode: string; branch: string };
    };
    expect(updatedJson.config.mode).toBe('draft_pr_and_watch');
    expect(updatedJson.config.branch).toBe('release');
    const linkedSettings = JSON.parse(
      readFileSync(join(linkedDir, '.qwen', 'settings.json'), 'utf8'),
    ) as { ciGuard: { mode: string; branch: string } };
    expect(linkedSettings.ciGuard.mode).toBe('draft_pr_and_watch');
    expect(linkedSettings.ciGuard.branch).toBe('release');
    expect(readFileSync(primarySettingsPath, 'utf8')).toBe(primarySettingsRaw);

    const probeRes = await jsonReq(
      `${baseUrl}/workspaces/ws-linked/autofix-ci/probe`,
      'POST',
      { branch: 'release' },
    );
    expect(probeRes.status).toBe(200);
    expect(runProbeImpl).toHaveBeenCalledWith({
      cwd: linkedDir,
      branch: 'release',
      applyRerun: undefined,
      force: undefined,
    });
  });

  it('enforces trust, draining, and workspace isolation on workspace-qualified routes without falling back to primary', async () => {
    const trustedRuntime = runtime('ws-sec', secondaryDir, true);
    const untrustedRuntime = runtime('ws-untrusted', plainDir, false);
    const registry = makeRegistry([
      entry('ws-sec', secondaryDir, trustedRuntime),
      entry('ws-untrusted', plainDir, untrustedRuntime),
      entry('ws-draining', secondaryDir, trustedRuntime, 'draining'),
    ]);

    const app = makeApp();
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
    });
    const baseUrl = await start(app);

    const secRes = await fetch(
      `${baseUrl}/workspaces/ws-sec/autofix-ci/status`,
    );
    expect(secRes.status).toBe(200);
    const secJson = (await secRes.json()) as { owner: string; repo: string };
    expect(secJson.owner).toBe('acme');
    expect(secJson.repo).toBe('secondary');

    for (const [ws, expected] of [
      ['ws-untrusted', 403],
      ['ws-draining', 503],
      ['ws-unknown', 0],
    ] as const) {
      const res = await fetch(`${baseUrl}/workspaces/${ws}/autofix-ci/status`);
      if (expected === 0) expect(res.status).toBeGreaterThanOrEqual(400);
      else expect(res.status).toBe(expected);
    }
  });

  it('enforces trust and generation guards on workspace-qualified mutating routes and legacy routes', async () => {
    const trustedRuntime = runtime('ws-trusted', secondaryDir, true);
    const untrustedRuntime = runtime('ws-untrusted', plainDir, false);
    const closedRuntime = runtime('ws-closed', secondaryDir, true, closedGuard);
    const drainingRuntime = runtime('ws-draining', secondaryDir, true);
    const registry = makeRegistry([
      entry('ws-trusted', secondaryDir, trustedRuntime),
      entry('ws-untrusted', plainDir, untrustedRuntime),
      entry('ws-closed', secondaryDir, closedRuntime),
      entry('ws-draining', secondaryDir, drainingRuntime, 'draining'),
    ]);

    const app = makeApp();
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
      runProbeImpl: vi.fn(async () =>
        waitingProbe({
          repo: 'secondary',
          tipSha: 'aaaa',
          checkedAt: '2026-12-19T06:00:00Z',
        }),
      ),
    });
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => false,
      captureGenerationAssertion: () => closedGuard,
    });
    const baseUrl = await start(app);

    for (const [method, suffix, body] of [
      ['POST', 'probe', '{}'],
      ['PUT', 'config', '{"enabled":true}'],
    ] as const) {
      for (const [ws, expected] of [
        ['ws-untrusted', 403],
        ['ws-draining', 503],
        ['ws-closed', 503],
      ] as const) {
        const res = await request(
          `${baseUrl}/workspaces/${ws}/autofix-ci/${suffix}`,
          method,
          body,
        );
        expect(res.status).toBe(expected);
      }
    }

    for (const [method, suffix, body] of [
      ['GET', 'status', undefined],
      ['POST', 'probe', '{}'],
      ['PUT', 'config', '{"enabled":true}'],
    ] as const) {
      const res = await request(
        `${baseUrl}/autofix-ci/${suffix}`,
        method,
        body,
      );
      expect(res.status).toBe(403);
    }
  });

  it('returns available:false cleanly for a non-git workspace', async () => {
    const app = makeApp();
    registerAutofixCiRoutes(app, {
      boundWorkspace: plainDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
    });
    const baseUrl = await start(app);

    const res = await fetch(`${baseUrl}/autofix-ci/status`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      available: boolean;
      reason?: string;
    };
    expect(json.available).toBe(false);
    expect(json.reason).toBe('not-a-repository');
  });

  it('rejects flag-like branch, ReDoS regexes, malformed settings.json overwrite, and symlinked settings.json', async () => {
    const app = makeApp();
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
    });
    const baseUrl = await start(app);

    const badQuery = await fetch(`${baseUrl}/autofix-ci/status?branch=--evil`);
    expect(badQuery.status).toBe(400);

    const redosPut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      infraFailurePatterns: ['(a+)+$'],
    });
    expect(redosPut.status).toBe(400);

    const badRemotePut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      pushRemote: '--upload-pack=evil',
    });
    expect(badRemotePut.status).toBe(400);

    mkdirSync(join(primaryDir, '.qwen'), { recursive: true });
    const settingsPath = join(primaryDir, '.qwen', 'settings.json');
    writeFileSync(
      settingsPath,
      '\uFEFF{ // jsonc comment\n  "theme": "dark" }\n',
    );
    const jsoncPut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      enabled: true,
    });
    expect(jsoncPut.status).toBe(200);
    const savedJsonc = readFileSync(settingsPath, 'utf8');
    expect(savedJsonc).toContain('// jsonc comment');
    expect(parseJsoncObject(savedJsonc)).toMatchObject({
      theme: 'dark',
      ciGuard: { enabled: true },
    });
    const brokenContent = '{ "theme": ';
    writeFileSync(settingsPath, brokenContent);
    const malformedPut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      enabled: true,
    });
    expect(malformedPut.status).toBe(422);
    expect(readFileSync(settingsPath, 'utf8')).toBe(brokenContent);

    const targetFile = join(plainDir, 'real-settings.json');
    writeFileSync(targetFile, '{"keep":true}\n');
    rmSync(settingsPath, { force: true });
    symlinkSync(targetFile, settingsPath);
    const symlinkPut = await jsonReq(`${baseUrl}/autofix-ci/config`, 'PUT', {
      enabled: true,
    });
    expect(symlinkPut.status).toBe(400);
    expect(readFileSync(targetFile, 'utf8')).toBe('{"keep":true}\n');
  });
});
