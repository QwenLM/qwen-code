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
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir });
  }
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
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

describe('autofix-ci daemon routes', () => {
  let primaryDir: string;
  let secondaryDir: string;
  let plainDir: string;
  let linkedDir: string | undefined;
  let server: Server | undefined;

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
    mkdirSync(join(primaryDir, '.qwen'), { recursive: true });
    writeFileSync(
      join(primaryDir, '.qwen', 'settings.json'),
      JSON.stringify({ theme: 'dark' }),
    );

    const probeResult: ProbeResult = {
      action: 'healthy',
      actionable: false,
      host: 'github.com',
      owner: 'acme',
      repo: 'primary',
      branch: 'main',
      tipSha: 'aaaa1111bbbb2222cccc3333',
      lastGreenSha: 'aaaa1111bbbb2222cccc3333',
      checkedAt: '2026-12-19T06:00:00.000Z',
      reason: 'All watched workflows passed.',
    };
    const runProbeImpl = vi.fn(async () => probeResult);

    const app = express();
    app.use(express.json());
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
      runProbeImpl,
    });
    const listening = await listen(app);
    server = listening.server;

    const statusRes = await fetch(`${listening.baseUrl}/autofix-ci/status`);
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

    // Update config and verify unrelated settings are preserved.
    const putRes = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        mode: 'draft_pr_and_watch',
        pollIntervalMinutes: 15,
      }),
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

    // Reject attempts to overwrite protectedPaths through the workspace HTTP route.
    const badPut = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protectedPaths: [] }),
    });
    expect(badPut.status).toBe(400);

    // Trigger manual probe.
    const probeRes = await fetch(`${listening.baseUrl}/autofix-ci/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', applyRerun: true }),
    });
    expect(probeRes.status).toBe(200);
    expect(runProbeImpl).toHaveBeenCalledWith({
      cwd: primaryDir,
      branch: 'main',
      applyRerun: true,
      force: undefined,
      workspaceScoped: true,
    });
  });

  it('keeps a trusted linked worktree config and state inside that worktree, never the primary checkout', async () => {
    linkedDir = `${primaryDir}-linked`;
    execFileSync('git', ['worktree', 'add', '-b', 'release', linkedDir], {
      cwd: primaryDir,
      stdio: 'ignore',
    });
    mkdirSync(join(primaryDir, '.qwen'), { recursive: true });
    const primarySettingsPath = join(primaryDir, '.qwen', 'settings.json');
    const primarySettingsRaw = `${JSON.stringify(
      {
        ciGuard: {
          enabled: true,
          branch: 'main',
          mode: 'triage_only',
          maxChangedFiles: 3,
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(primarySettingsPath, primarySettingsRaw);
    mkdirSync(join(linkedDir, '.qwen'), { recursive: true });
    writeFileSync(
      join(linkedDir, '.qwen', 'settings.json'),
      JSON.stringify({
        ciGuard: {
          enabled: true,
          branch: 'release',
          mode: 'draft_pr',
          maxChangedFiles: 7,
        },
      }),
    );

    const linkedRuntime = {
      workspaceId: 'ws-linked',
      workspaceCwd: linkedDir,
      trusted: true,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;
    const untrustedPrimaryRuntime = {
      workspaceId: 'ws-primary',
      workspaceCwd: primaryDir,
      trusted: false,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;
    const entries = new Map<string, Record<string, unknown>>([
      [
        'ws-linked',
        {
          workspaceId: 'ws-linked',
          workspaceCwd: linkedDir,
          state: 'active',
          current: { runtime: linkedRuntime },
        },
      ],
      [
        'ws-primary',
        {
          workspaceId: 'ws-primary',
          workspaceCwd: primaryDir,
          state: 'active',
          current: { runtime: untrustedPrimaryRuntime },
        },
      ],
    ]);
    const registry = {
      getEntryByWorkspaceId: (id: string) => entries.get(id),
      getEntryByWorkspaceCwd: () => undefined,
      listEntries: () => [...entries.values()],
    } as unknown as WorkspaceRegistry;
    const runProbeImpl = vi.fn(
      async (options: { cwd?: string; branch?: string }) => ({
        action: 'waiting' as const,
        actionable: false,
        host: 'github.com',
        owner: 'acme',
        repo: 'primary',
        branch: options.branch ?? 'release',
        tipSha: 'aaaa1111bbbb2222cccc3333',
        lastGreenSha: null,
        checkedAt: '2026-12-19T06:00:00.000Z',
        reason: 'waiting',
      }),
    );

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
      runProbeImpl,
    });
    const listening = await listen(app);
    server = listening.server;

    // Untrusted primary remains denied.
    const primaryRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-primary/autofix-ci/status`,
    );
    expect(primaryRes.status).toBe(403);

    // GET on the trusted linked worktree returns B's own branch and config.
    const linkedRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-linked/autofix-ci/status`,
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

    // PUT on the linked worktree patches B's settings and leaves A byte-identical.
    const putRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-linked/autofix-ci/config`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'draft_pr_and_watch' }),
      },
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

    // Probe on the linked worktree stays workspace-scoped.
    const probeRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-linked/autofix-ci/probe`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branch: 'release' }),
      },
    );
    expect(probeRes.status).toBe(200);
    expect(runProbeImpl).toHaveBeenCalledWith({
      cwd: linkedDir,
      branch: 'release',
      applyRerun: undefined,
      force: undefined,
      workspaceScoped: true,
    });
  });

  it('enforces trust, draining, and workspace isolation on workspace-qualified routes without falling back to primary', async () => {
    const trustedRuntime = {
      workspaceId: 'ws-sec',
      workspaceCwd: secondaryDir,
      trusted: true,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;

    const untrustedRuntime = {
      workspaceId: 'ws-untrusted',
      workspaceCwd: plainDir,
      trusted: false,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;

    const entries = new Map<string, Record<string, unknown>>([
      [
        'ws-sec',
        {
          workspaceId: 'ws-sec',
          workspaceCwd: secondaryDir,
          state: 'active',
          current: { runtime: trustedRuntime },
        },
      ],
      [
        'ws-untrusted',
        {
          workspaceId: 'ws-untrusted',
          workspaceCwd: plainDir,
          state: 'active',
          current: { runtime: untrustedRuntime },
        },
      ],
      [
        'ws-draining',
        {
          workspaceId: 'ws-draining',
          workspaceCwd: secondaryDir,
          state: 'draining',
          current: { runtime: trustedRuntime },
        },
      ],
    ]);

    const registry = {
      getEntryByWorkspaceId: (id: string) => entries.get(id),
      getEntryByWorkspaceCwd: () => undefined,
      listEntries: () => [...entries.values()],
    } as unknown as WorkspaceRegistry;

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
    });
    const listening = await listen(app);
    server = listening.server;

    // Trusted secondary workspace returns its OWN repository, never primary.
    const secRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-sec/autofix-ci/status`,
    );
    expect(secRes.status).toBe(200);
    const secJson = (await secRes.json()) as { owner: string; repo: string };
    expect(secJson.owner).toBe('acme');
    expect(secJson.repo).toBe('secondary');

    // Untrusted workspace fails closed with 403.
    const untrustedRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-untrusted/autofix-ci/status`,
    );
    expect(untrustedRes.status).toBe(403);

    // Draining workspace fails closed with 503.
    const drainingRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-draining/autofix-ci/status`,
    );
    expect(drainingRes.status).toBe(503);

    // Unknown workspace fails closed (never falls back to primary).
    const unknownRes = await fetch(
      `${listening.baseUrl}/workspaces/ws-unknown/autofix-ci/status`,
    );
    expect(unknownRes.status).toBeGreaterThanOrEqual(400);
  });

  it('enforces trust and generation guards on workspace-qualified mutating routes and legacy routes', async () => {
    const trustedRuntime = {
      workspaceId: 'ws-trusted',
      workspaceCwd: secondaryDir,
      trusted: true,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;
    const untrustedRuntime = {
      workspaceId: 'ws-untrusted',
      workspaceCwd: plainDir,
      trusted: false,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;
    const closedRuntime = {
      workspaceId: 'ws-closed',
      workspaceCwd: secondaryDir,
      trusted: true,
      generationGuard: {
        assertOpen: () => {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        },
      },
    } as unknown as WorkspaceRuntime;
    const drainingRuntime = {
      workspaceId: 'ws-draining',
      workspaceCwd: secondaryDir,
      trusted: true,
      generationGuard: { assertOpen: () => undefined },
    } as unknown as WorkspaceRuntime;

    const entries = new Map<string, Record<string, unknown>>([
      [
        'ws-trusted',
        {
          workspaceId: 'ws-trusted',
          workspaceCwd: secondaryDir,
          state: 'active',
          current: { runtime: trustedRuntime },
        },
      ],
      [
        'ws-untrusted',
        {
          workspaceId: 'ws-untrusted',
          workspaceCwd: plainDir,
          state: 'active',
          current: { runtime: untrustedRuntime },
        },
      ],
      [
        'ws-closed',
        {
          workspaceId: 'ws-closed',
          workspaceCwd: secondaryDir,
          state: 'active',
          current: { runtime: closedRuntime },
        },
      ],
      [
        'ws-draining',
        {
          workspaceId: 'ws-draining',
          workspaceCwd: secondaryDir,
          state: 'draining',
          current: { runtime: drainingRuntime },
        },
      ],
    ]);
    const registry = {
      getEntryByWorkspaceId: (id: string) => entries.get(id),
      getEntryByWorkspaceCwd: () => undefined,
      listEntries: () => [...entries.values()],
    } as unknown as WorkspaceRegistry;

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedAutofixCiRoutes(app, {
      workspaceRegistry: registry,
      mutate: noopMutate,
      runProbeImpl: vi.fn(async () => ({
        action: 'waiting' as const,
        actionable: false,
        host: 'github.com',
        owner: 'acme',
        repo: 'secondary',
        branch: 'main',
        tipSha: 'aaaa',
        lastGreenSha: null,
        checkedAt: '2026-12-19T06:00:00Z',
        reason: 'waiting',
      })),
    });
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => false,
      captureGenerationAssertion: () => () => {
        throw Object.assign(new Error('closed'), {
          code: 'workspace_generation_closed',
        });
      },
    });
    const listening = await listen(app);
    server = listening.server;

    for (const [method, suffix, body] of [
      ['POST', 'probe', '{}'],
      ['PUT', 'config', '{"enabled":true}'],
    ] as const) {
      const untrusted = await fetch(
        `${listening.baseUrl}/workspaces/ws-untrusted/autofix-ci/${suffix}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body,
        },
      );
      expect(untrusted.status).toBe(403);

      const draining = await fetch(
        `${listening.baseUrl}/workspaces/ws-draining/autofix-ci/${suffix}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body,
        },
      );
      expect(draining.status).toBe(503);

      const closed = await fetch(
        `${listening.baseUrl}/workspaces/ws-closed/autofix-ci/${suffix}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body,
        },
      );
      expect(closed.status).toBe(503);
    }

    // Legacy routes fail closed on an untrusted workspace.
    for (const [method, suffix, body] of [
      ['GET', 'status', undefined],
      ['POST', 'probe', '{}'],
      ['PUT', 'config', '{"enabled":true}'],
    ] as const) {
      const res = await fetch(`${listening.baseUrl}/autofix-ci/${suffix}`, {
        method,
        ...(body
          ? {
              headers: { 'content-type': 'application/json' },
              body,
            }
          : {}),
      });
      expect(res.status).toBe(403);
    }
  });

  it('returns available:false cleanly for a non-git workspace', async () => {
    const app = express();
    app.use(express.json());
    registerAutofixCiRoutes(app, {
      boundWorkspace: plainDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
    });
    const listening = await listen(app);
    server = listening.server;

    const res = await fetch(`${listening.baseUrl}/autofix-ci/status`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      available: boolean;
      reason?: string;
    };
    expect(json.available).toBe(false);
    expect(json.reason).toBe('not-a-repository');
  });

  it('rejects flag-like branch, ReDoS regexes, malformed settings.json overwrite, and symlinked settings.json', async () => {
    const app = express();
    app.use(express.json());
    registerAutofixCiRoutes(app, {
      boundWorkspace: primaryDir,
      mutate: noopMutate,
      isWorkspaceTrusted: () => true,
    });
    const listening = await listen(app);
    server = listening.server;

    // Invalid branch query param must return 400 (never swallowed as 200 unconfigured-remote).
    const badQuery = await fetch(
      `${listening.baseUrl}/autofix-ci/status?branch=--evil`,
    );
    expect(badQuery.status).toBe(400);

    // Unsafe ReDoS regex pattern rejected with 400.
    const redosPut = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ infraFailurePatterns: ['(a+)+$'] }),
    });
    expect(redosPut.status).toBe(400);

    // Invalid git remote name rejected with 400.
    const badRemotePut = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pushRemote: '--upload-pack=evil' }),
    });
    expect(badRemotePut.status).toBe(400);

    // Malformed existing .qwen/settings.json returns 422 and is NEVER wiped.
    mkdirSync(join(primaryDir, '.qwen'), { recursive: true });
    const settingsPath = join(primaryDir, '.qwen', 'settings.json');
    const brokenContent =
      '{ // jsonc comment not valid strict json\n  "theme": "dark" }\n';
    writeFileSync(settingsPath, brokenContent);
    const malformedPut = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(malformedPut.status).toBe(422);
    expect(readFileSync(settingsPath, 'utf8')).toBe(brokenContent);

    // Symlinked .qwen/settings.json returns 400 and is NEVER replaced or followed.
    const targetFile = join(plainDir, 'real-settings.json');
    writeFileSync(targetFile, '{"keep":true}\n');
    rmSync(settingsPath, { force: true });
    symlinkSync(targetFile, settingsPath);
    const symlinkPut = await fetch(`${listening.baseUrl}/autofix-ci/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(symlinkPut.status).toBe(400);
    expect(readFileSync(targetFile, 'utf8')).toBe('{"keep":true}\n');
  });
});
