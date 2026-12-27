/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';
import { sendBridgeError } from '../server/error-response.js';
import { SkillInstallAttemptStore } from '../skill-install-attempts.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  installWorkspaceSkill,
  type WorkspaceSkillInstallRequest,
} from '../workspace-skill-management.js';
import { createWorkspaceSkill } from '../workspace-skill-files.js';
import {
  registerWorkspaceQualifiedSkillsRoutes,
  registerWorkspaceSkillsRoutes,
} from './workspace-skills.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function buildRuntime(
  workspaceCwd: string,
  trusted: boolean,
  installSkill: (
    ctx: unknown,
    req: WorkspaceSkillInstallRequest,
  ) => ReturnType<typeof installWorkspaceSkill>,
): WorkspaceRuntime {
  return {
    workspaceId: `ws-${path.basename(workspaceCwd)}`,
    workspaceCwd,
    primary: false,
    trusted,
    provenance: 'registered' as const,
    bridge: {
      isLive: () => false,
      getActiveSessionIds: () => [],
      publishWorkspaceEvent: vi.fn(),
      getWorkspaceRuntimeLifecycleSnapshot: () => ({
        state: 'cold' as const,
        runtimeLive: false,
        runtimeEpoch: 0,
        activeWork: false,
      }),
    },
    workspaceService: {
      refreshWorkspaceSkills: vi.fn().mockResolvedValue({
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        configsRefreshed: 0,
        configsFailed: 0,
        reason: 'all',
      }),
      invalidateWorkspaceSkillsStatus: vi.fn(),
      installWorkspaceSkill: vi.fn(installSkill),
      deleteWorkspaceSkill: vi.fn(),
    },
  } as unknown as WorkspaceRuntime;
}

function createRouteHarness(options: {
  primaryCwd: string;
  secondaryCwd: string;
  primaryTrusted?: boolean;
  secondaryTrusted?: boolean;
  exposeUntrustedSkillsInStatus?: boolean;
  skillsByCwd: Record<string, ServeWorkspaceSkillsStatus['skills']>;
}) {
  const primaryInstall = vi.fn(
    (
      cwd: string,
      req: WorkspaceSkillInstallRequest,
      _options?: { beforePublish?: () => void },
    ) => installWorkspaceSkill(cwd, req),
  );
  const secondaryInstall = vi.fn(
    (
      _ctx: unknown,
      req: WorkspaceSkillInstallRequest,
      _options?: { beforePublish?: () => void },
    ) => installWorkspaceSkill(options.secondaryCwd, req),
  );

  const primaryRuntime = buildRuntime(
    options.primaryCwd,
    options.primaryTrusted ?? true,
    (_ctx, req) => primaryInstall(options.primaryCwd, req),
  );
  (primaryRuntime as { primary: boolean }).primary = true;
  const secondaryRuntime = buildRuntime(
    options.secondaryCwd,
    options.secondaryTrusted ?? true,
    secondaryInstall,
  );

  const registry = createWorkspaceRegistry([primaryRuntime, secondaryRuntime]);

  const getSkillsConfigStatus = vi.fn(
    async (workspaceCwd: string, trusted: boolean) => {
      const all = options.skillsByCwd[workspaceCwd] ?? [];
      return {
        v: 1 as const,
        workspaceCwd,
        initialized: true,
        skills:
          trusted || options.exposeUntrustedSkillsInStatus
            ? all
            : all.filter((skill) => skill.level === 'bundled'),
      };
    },
  );
  const invalidateSkillsConfigStatus = vi.fn();
  const mutateCalls: Array<{ strict?: boolean }> = [];
  const mutate = (opts?: { strict?: boolean }) => {
    mutateCalls.push(opts ?? {});
    return (_req: Request, _res: Response, next: NextFunction) => next();
  };
  const safeBody = (req: Request) =>
    req.body && typeof req.body === 'object'
      ? (req.body as Record<string, unknown>)
      : {};
  const archiveInstalls = new SkillInstallAttemptStore();

  const app = express();
  app.use(express.json());
  registerWorkspaceSkillsRoutes(app, {
    archiveInstalls,
    workspaceRuntime: primaryRuntime,
    workspaceRegistry: registry,
    mutate,
    safeBody,
    sendBridgeError,
    getSkillsConfigStatus,
    invalidateSkillsConfigStatus,
    installSkillConfig: primaryInstall,
    deleteSkillConfig: vi.fn(),
    parseAndValidateClientId: () => undefined,
  });
  registerWorkspaceQualifiedSkillsRoutes(app, {
    archiveInstalls,
    workspaceRegistry: registry,
    mutate,
    safeBody,
    sendBridgeError,
    getSkillsConfigStatus,
    invalidateSkillsConfigStatus,
  });

  return {
    app,
    registry,
    primaryRuntime,
    secondaryRuntime,
    primaryInstall,
    secondaryInstall,
    mutateCalls,
  };
}

describe('workspace-skill-files routes & ownership', () => {
  it('supports create, list, read, write, delete, and refresh on selected-runtime workspace routes without touching primary', async () => {
    const primaryCwd = await makeTempDir('qwen-primary-ws-');
    const secondaryCwd = await makeTempDir('qwen-secondary-ws-');
    const skillsByCwd: Record<string, ServeWorkspaceSkillsStatus['skills']> = {
      [primaryCwd]: [],
      [secondaryCwd]: [],
    };
    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd,
    });
    const encodedSecondary = encodeURIComponent(secondaryCwd);

    const created = await request(harness.app)
      .post(`/workspaces/${encodedSecondary}/config/skills/create`)
      .send({
        name: 'sec-skill',
        description: 'Secondary workspace skill',
        scope: 'workspace',
      });
    expect(created.status).toBe(200);
    expect(created.body.skillName).toBe('sec-skill');

    const manifestPath = path.join(
      secondaryCwd,
      '.qwen',
      'skills',
      'sec-skill',
      'SKILL.md',
    );
    skillsByCwd[secondaryCwd]!.push({
      kind: 'skill',
      status: 'ok',
      name: 'sec-skill',
      description: 'Secondary workspace skill',
      level: 'project',
      modelInvocable: true,
      installedPath: manifestPath,
    });

    const filesRes = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sec-skill/files`,
    );
    expect(filesRes.status).toBe(200);
    expect(filesRes.body.writable).toBe(true);
    expect(filesRes.body.files.map((f: { path: string }) => f.path)).toEqual([
      'SKILL.md',
    ]);

    const writeRes = await request(harness.app)
      .put(`/workspaces/${encodedSecondary}/config/skills/sec-skill/file`)
      .send({
        scope: 'workspace',
        path: 'notes/readme.md',
        content: 'Hello secondary',
      });
    expect(writeRes.status).toBe(200);
    expect(writeRes.body.created).toBe(true);

    const readRes = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sec-skill/file?path=${encodeURIComponent('notes/readme.md')}`,
    );
    expect(readRes.status).toBe(200);
    expect(readRes.body.content).toBe('Hello secondary');

    const deleteRes = await request(harness.app).delete(
      `/workspaces/${encodedSecondary}/config/skills/sec-skill/file?scope=workspace&path=${encodeURIComponent('notes/readme.md')}`,
    );
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);

    // Primary workspace directory was never written to.
    await expect(
      fs.access(path.join(primaryCwd, '.qwen', 'skills', 'sec-skill')),
    ).rejects.toThrow();
    expect(harness.mutateCalls.length).toBeGreaterThan(0);
    expect(harness.mutateCalls.every((call) => call.strict === true)).toBe(
      true,
    );
  });

  it('enforces scope ownership, rejects bundled writes with 403, and never falls back to primary runtime', async () => {
    const primaryCwd = await makeTempDir('qwen-primary-iso-');
    const secondaryCwd = await makeTempDir('qwen-secondary-iso-');
    const bundledDir = path.join(secondaryCwd, 'bundled', 'sys-skill');
    await fs.mkdir(bundledDir, { recursive: true });
    const bundledManifest = path.join(bundledDir, 'SKILL.md');
    await fs.writeFile(
      bundledManifest,
      '---\nname: sys-skill\ndescription: Bundled\n---\n\nSystem\n',
      'utf8',
    );

    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd: {
        [primaryCwd]: [],
        [secondaryCwd]: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'sys-skill',
            description: 'Bundled',
            level: 'bundled',
            modelInvocable: true,
            installedPath: bundledManifest,
          },
        ],
      },
    });
    const encodedSecondary = encodeURIComponent(secondaryCwd);

    // Singular route rejects workspace scope.
    const singularWrongScope = await request(harness.app)
      .post('/workspace/config/skills/create')
      .send({ name: 'foo', description: 'desc', scope: 'workspace' });
    expect(singularWrongScope.status).toBe(400);
    expect(singularWrongScope.body.code).toBe(
      'workspace_scope_requires_qualified_workspace',
    );

    // Qualified route rejects global scope.
    const qualifiedWrongScope = await request(harness.app)
      .post(`/workspaces/${encodedSecondary}/config/skills/create`)
      .send({ name: 'foo', description: 'desc', scope: 'global' });
    expect(qualifiedWrongScope.status).toBe(400);
    expect(qualifiedWrongScope.body.code).toBe(
      'global_scope_requires_singular_owner',
    );
    const qualifiedPutGlobal = await request(harness.app)
      .put(`/workspaces/${encodedSecondary}/config/skills/sys-skill/file`)
      .send({ scope: 'global', path: 'x.md', content: 'no' });
    expect(qualifiedPutGlobal.status).toBe(400);
    expect(qualifiedPutGlobal.body.code).toBe(
      'global_scope_requires_singular_owner',
    );
    const qualifiedDeleteGlobal = await request(harness.app).delete(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/file?scope=global&path=x.md`,
    );
    expect(qualifiedDeleteGlobal.status).toBe(400);
    expect(qualifiedDeleteGlobal.body.code).toBe(
      'global_scope_requires_singular_owner',
    );
    const qualifiedRefreshGlobal = await request(harness.app)
      .post(
        `/workspaces/${encodedSecondary}/config/skills/sys-skill/refresh-source`,
      )
      .send({ scope: 'global' });
    expect(qualifiedRefreshGlobal.status).toBe(400);
    expect(qualifiedRefreshGlobal.body.code).toBe(
      'global_scope_requires_singular_owner',
    );
    const singularPutWorkspace = await request(harness.app)
      .put('/workspace/config/skills/foo/file')
      .send({ scope: 'workspace', path: 'x.md', content: 'no' });
    expect(singularPutWorkspace.status).toBe(400);
    expect(singularPutWorkspace.body.code).toBe(
      'workspace_scope_requires_qualified_workspace',
    );
    const singularRefreshWorkspace = await request(harness.app)
      .post('/workspace/config/skills/foo/refresh-source')
      .send({ scope: 'workspace' });
    expect(singularRefreshWorkspace.status).toBe(400);
    expect(singularRefreshWorkspace.body.code).toBe(
      'workspace_scope_requires_qualified_workspace',
    );
    const singularDeleteWorkspace = await request(harness.app).delete(
      '/workspace/config/skills/foo/file?scope=workspace&path=x.md',
    );
    expect(singularDeleteWorkspace.status).toBe(400);
    expect(singularDeleteWorkspace.body.code).toBe(
      'workspace_scope_requires_qualified_workspace',
    );

    // Bundled skill is readable but rejects edits with 403 skill_read_only.
    const bundledRead = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/files`,
    );
    expect(bundledRead.status).toBe(200);
    expect(bundledRead.body.writable).toBe(false);

    const bundledWrite = await request(harness.app)
      .put(`/workspaces/${encodedSecondary}/config/skills/sys-skill/file`)
      .send({ scope: 'workspace', path: 'extra.md', content: 'nope' });
    expect(bundledWrite.status).toBe(403);
    expect(bundledWrite.body.code).toBe('skill_read_only');

    // Unknown workspace never falls back to primary runtime.
    const unknownWs = encodeURIComponent('/nonexistent/workspace');
    const unknownFiles = await request(harness.app).get(
      `/workspaces/${unknownWs}/config/skills/sys-skill/files`,
    );
    expect(unknownFiles.status).toBe(400);
    expect(unknownFiles.body.code).toBe('workspace_mismatch');

    // Untrusted secondary workspace fails closed on write and hides project skills.
    const projectSkillDir = path.join(
      secondaryCwd,
      '.qwen',
      'skills',
      'proj-only',
    );
    await fs.mkdir(projectSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(projectSkillDir, 'SKILL.md'),
      '---\nname: proj-only\ndescription: Hidden when untrusted\n---\n\nBody\n',
      'utf8',
    );
    const untrustedHarness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      secondaryTrusted: false,
      exposeUntrustedSkillsInStatus: true,
      skillsByCwd: {
        [primaryCwd]: [],
        [secondaryCwd]: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'proj-only',
            description: 'Hidden when untrusted',
            level: 'project',
            modelInvocable: true,
            installedPath: path.join(projectSkillDir, 'SKILL.md'),
          },
          {
            kind: 'skill',
            status: 'ok',
            name: 'sys-skill',
            description: 'Bundled',
            level: 'bundled',
            modelInvocable: true,
            installedPath: bundledManifest,
          },
        ],
      },
    });
    const untrustedRead = await request(untrustedHarness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/proj-only/files`,
    );
    expect(untrustedRead.status).toBe(404);
    const untrustedFileRead = await request(untrustedHarness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/proj-only/file?path=SKILL.md`,
    );
    expect(untrustedFileRead.status).toBe(404);
    const untrustedBundledRead = await request(untrustedHarness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/files`,
    );
    expect(untrustedBundledRead.status).toBe(200);
    expect(untrustedBundledRead.body.writable).toBe(false);
    const untrustedCreate = await request(untrustedHarness.app)
      .post(`/workspaces/${encodedSecondary}/config/skills/create`)
      .send({ name: 'new-one', description: 'desc', scope: 'workspace' });
    expect(untrustedCreate.status).toBe(403);
    expect(untrustedCreate.body.code).toBe('untrusted_workspace');
    const untrustedPut = await request(untrustedHarness.app)
      .put(`/workspaces/${encodedSecondary}/config/skills/sys-skill/file`)
      .send({ scope: 'workspace', path: 'extra.md', content: 'no' });
    expect(untrustedPut.status).toBe(403);
    expect(untrustedPut.body.code).toBe('untrusted_workspace');
    const untrustedDelete = await request(untrustedHarness.app).delete(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/file?scope=workspace&path=SKILL.md`,
    );
    expect(untrustedDelete.status).toBe(403);
    expect(untrustedDelete.body.code).toBe('untrusted_workspace');
    const untrustedRefresh = await request(untrustedHarness.app)
      .post(
        `/workspaces/${encodedSecondary}/config/skills/sys-skill/refresh-source`,
      )
      .send({ scope: 'workspace' });
    expect(untrustedRefresh.status).toBe(403);
    expect(untrustedRefresh.body.code).toBe('untrusted_workspace');

    // Draining and removed workspaces fail closed and never fall back to primary.
    expect(harness.registry.beginDrain(harness.secondaryRuntime)).toBe(true);
    const drainingRes = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/files`,
    );
    expect(drainingRes.status).toBe(503);
    expect(drainingRes.headers['retry-after']).toBe('1');
    expect(drainingRes.body.code).toBe('workspace_runtime_unavailable');

    harness.registry.completeDrain(harness.secondaryRuntime);
    const removedRes = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/sys-skill/files`,
    );
    expect(removedRes.status).toBe(400);
    expect(removedRes.body.code).toBe('workspace_mismatch');
  });

  it('refreshes a GitHub-installed skill on the selected workspace runtime', async () => {
    const primaryCwd = await makeTempDir('qwen-primary-ref-');
    const secondaryCwd = await makeTempDir('qwen-secondary-ref-');
    const rawUrl =
      'https://raw.githubusercontent.com/example/skills/main/ref-skill/SKILL.md';
    let bodyText = '---\nname: ref-skill\ndescription: Initial\n---\n\nOne\n';
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(bodyText, { status: 200 }),
    );

    const installed = await installWorkspaceSkill(secondaryCwd, {
      name: 'ref-skill',
      scope: 'workspace',
      source: { type: 'github', url: rawUrl },
    });

    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd: {
        [primaryCwd]: [],
        [secondaryCwd]: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'ref-skill',
            description: 'Initial',
            level: 'project',
            modelInvocable: true,
            installedPath: installed.installedPath,
          },
        ],
      },
    });

    bodyText = '---\nname: ref-skill\ndescription: Updated\n---\n\nTwo\n';
    const res = await request(harness.app)
      .post(
        `/workspaces/${encodeURIComponent(secondaryCwd)}/config/skills/ref-skill/refresh-source`,
      )
      .send({ scope: 'workspace' });
    expect(res.status).toBe(200);
    expect(res.body.changes).toEqual({
      added: [],
      updated: ['SKILL.md'],
      removed: [],
      unchanged: 0,
    });
    expect(harness.secondaryInstall).toHaveBeenCalledTimes(1);
    expect(
      typeof harness.secondaryInstall.mock.calls[0]?.[2]?.beforePublish,
    ).toBe('function');
    expect(harness.primaryInstall).not.toHaveBeenCalled();
  });

  it('supports singular global create, files, write, create-only conflict, delete, and refresh', async () => {
    const qwenHome = await makeTempDir('qwen-global-home-');
    const primaryCwd = await makeTempDir('qwen-primary-global-');
    const secondaryCwd = await makeTempDir('qwen-secondary-global-');
    vi.stubEnv('QWEN_HOME', qwenHome);
    const rawUrl =
      'https://raw.githubusercontent.com/example/skills/main/global-skill/SKILL.md';
    let bodyText = '---\nname: global-skill\ndescription: Global\n---\n\nOne\n';
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(bodyText, { status: 200 }),
    );
    const skillsByCwd: Record<string, ServeWorkspaceSkillsStatus['skills']> = {
      [primaryCwd]: [],
      [secondaryCwd]: [],
    };
    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd,
    });

    const created = await request(harness.app)
      .post('/workspace/config/skills/create')
      .send({
        name: 'global-skill',
        description: 'Global skill',
        scope: 'global',
      });
    expect(created.status).toBe(200);
    const globalSkillDir = path.join(qwenHome, 'skills', 'global-skill');
    const manifestPath = path.join(globalSkillDir, 'SKILL.md');
    expect(await fs.readFile(manifestPath, 'utf8')).toContain(
      'name: "global-skill"',
    );

    skillsByCwd[primaryCwd]!.push({
      kind: 'skill',
      status: 'ok',
      name: 'global-skill',
      description: 'Global skill',
      level: 'user',
      modelInvocable: true,
      installedPath: manifestPath,
    });

    const listed = await request(harness.app).get(
      '/workspace/config/skills/global-skill/files?level=user',
    );
    expect(listed.status).toBe(200);
    expect(listed.body.writable).toBe(true);
    expect(listed.body.files.map((f: { path: string }) => f.path)).toContain(
      'SKILL.md',
    );

    const written = await request(harness.app)
      .put('/workspace/config/skills/global-skill/file')
      .send({
        scope: 'global',
        path: 'references/guide.md',
        content: 'hello',
      });
    expect(written.status).toBe(200);
    expect(written.body.created).toBe(true);

    const conflict = await request(harness.app)
      .put('/workspace/config/skills/global-skill/file')
      .send({
        scope: 'global',
        path: 'references/guide.md',
        content: '',
        createOnly: true,
      });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('skill_file_exists');

    const read = await request(harness.app).get(
      '/workspace/config/skills/global-skill/file?level=user&path=references%2Fguide.md',
    );
    expect(read.status).toBe(200);
    expect(read.body.content).toBe('hello');

    const removed = await request(harness.app).delete(
      '/workspace/config/skills/global-skill/file?scope=global&path=references%2Fguide.md',
    );
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(true);

    await fs.writeFile(
      path.join(globalSkillDir, '.qwen-skill-source.json'),
      JSON.stringify({
        type: 'github',
        url: rawUrl,
        installedAt: '2026-12-22T00:00:00.000Z',
      }),
      'utf8',
    );
    bodyText = '---\nname: global-skill\ndescription: Updated\n---\n\nTwo\n';
    const refreshed = await request(harness.app)
      .post('/workspace/config/skills/global-skill/refresh-source')
      .send({ scope: 'global' });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.changes.updated).toEqual(['SKILL.md']);
    expect(
      typeof harness.primaryInstall.mock.calls[0]?.[2]?.beforePublish,
    ).toBe('function');
    expect(await fs.readFile(manifestPath, 'utf8')).toContain('Two');
  });

  it('fails closed on singular writes while only bundled skills remain readable when the primary workspace is untrusted', async () => {
    const primaryCwd = await makeTempDir('qwen-primary-untrusted-');
    const secondaryCwd = await makeTempDir('qwen-secondary-untrusted-');
    const bundledDir = path.join(primaryCwd, 'bundled', 'global-sys');
    await fs.mkdir(bundledDir, { recursive: true });
    const bundledManifest = path.join(bundledDir, 'SKILL.md');
    await fs.writeFile(
      bundledManifest,
      '---\nname: global-sys\ndescription: Global bundled\n---\n\nBuiltin\n',
      'utf8',
    );
    const projectDir = path.join(primaryCwd, '.qwen', 'skills', 'proj-only');
    await fs.mkdir(projectDir, { recursive: true });
    const projectManifest = path.join(projectDir, 'SKILL.md');
    await fs.writeFile(
      projectManifest,
      '---\nname: proj-only\ndescription: Project\n---\n\nHidden\n',
      'utf8',
    );
    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      primaryTrusted: false,
      exposeUntrustedSkillsInStatus: true,
      skillsByCwd: {
        [primaryCwd]: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'global-sys',
            description: 'Global bundled',
            level: 'bundled',
            modelInvocable: true,
            installedPath: bundledManifest,
          },
          {
            kind: 'skill',
            status: 'ok',
            name: 'proj-only',
            description: 'Project',
            level: 'project',
            modelInvocable: true,
            installedPath: projectManifest,
          },
        ],
        [secondaryCwd]: [],
      },
    });

    const createRes = await request(harness.app)
      .post('/workspace/config/skills/create')
      .send({ name: 'blocked', description: 'desc', scope: 'global' });
    expect(createRes.status).toBe(403);
    expect(createRes.body.code).toBe('untrusted_workspace');
    const putRes = await request(harness.app)
      .put('/workspace/config/skills/global-sys/file')
      .send({ scope: 'global', path: 'x.md', content: 'no' });
    expect(putRes.status).toBe(403);
    expect(putRes.body.code).toBe('untrusted_workspace');
    const deleteRes = await request(harness.app).delete(
      '/workspace/config/skills/global-sys/file?scope=global&path=SKILL.md',
    );
    expect(deleteRes.status).toBe(403);
    expect(deleteRes.body.code).toBe('untrusted_workspace');
    const refreshRes = await request(harness.app)
      .post('/workspace/config/skills/global-sys/refresh-source')
      .send({ scope: 'global' });
    expect(refreshRes.status).toBe(403);
    expect(refreshRes.body.code).toBe('untrusted_workspace');

    const bundledRead = await request(harness.app).get(
      '/workspace/config/skills/global-sys/files',
    );
    expect(bundledRead.status).toBe(200);
    expect(bundledRead.body.writable).toBe(false);
    const projectRead = await request(harness.app).get(
      '/workspace/config/skills/proj-only/files',
    );
    expect(projectRead.status).toBe(404);
    expect(projectRead.body.code).toBe('skill_not_found');
  });

  it('falls back to the managed user-level skill when a singular level lookup only has a project match', async () => {
    const qwenHome = await makeTempDir('qwen-fallback-home-');
    vi.stubEnv('QWEN_HOME', qwenHome);
    const primaryCwd = await makeTempDir('qwen-fallback-primary-');
    const secondaryCwd = await makeTempDir('qwen-fallback-secondary-');
    const createdProject = await createWorkspaceSkill(primaryCwd, {
      name: 'shared-skill',
      description: 'Project override',
      scope: 'workspace',
    });
    const userDir = path.join(qwenHome, 'skills', 'shared-skill');
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(
      path.join(userDir, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: User copy\n---\n\nUser\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(userDir, 'user-only.md'),
      'User file\n',
      'utf8',
    );
    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd: {
        [primaryCwd]: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'shared-skill',
            description: 'Project override',
            level: 'project',
            modelInvocable: true,
            installedPath: createdProject.installedPath,
          },
        ],
        [secondaryCwd]: [],
      },
    });

    const res = await request(harness.app).get(
      '/workspace/config/skills/shared-skill/files?level=user',
    );
    expect(res.status).toBe(200);
    expect(res.body.level).toBe('user');
    expect(res.body.files.map((file: { path: string }) => file.path)).toContain(
      'user-only.md',
    );
  });

  it('matches skill file routes ahead of install-attempts on both owners', async () => {
    vi.stubEnv('QWEN_HOME', await makeTempDir('qwen-order-home-'));
    const primaryCwd = await makeTempDir('qwen-order-primary-');
    const secondaryCwd = await makeTempDir('qwen-order-secondary-');
    const skillsByCwd: Record<string, ServeWorkspaceSkillsStatus['skills']> = {
      [primaryCwd]: [],
      [secondaryCwd]: [],
    };
    const harness = createRouteHarness({
      primaryCwd,
      secondaryCwd,
      skillsByCwd,
    });

    const globalCreated = await request(harness.app)
      .post('/workspace/config/skills/create')
      .send({
        name: 'install-attempts',
        description: 'Looks like an archive route segment',
        scope: 'global',
      });
    expect(globalCreated.status).toBe(200);
    skillsByCwd[primaryCwd]!.push({
      kind: 'skill',
      status: 'ok',
      name: 'install-attempts',
      description: 'Looks like an archive route segment',
      level: 'user',
      modelInvocable: true,
      installedPath: globalCreated.body.installedPath,
    });
    const globalFiles = await request(harness.app).get(
      '/workspace/config/skills/install-attempts/files?level=user',
    );
    expect(globalFiles.status).toBe(200);
    expect(
      globalFiles.body.files.map((file: { path: string }) => file.path),
    ).toContain('SKILL.md');

    const encodedSecondary = encodeURIComponent(secondaryCwd);
    const workspaceCreated = await request(harness.app)
      .post(`/workspaces/${encodedSecondary}/config/skills/create`)
      .send({
        name: 'install-attempts',
        description: 'Workspace archive-name skill',
        scope: 'workspace',
      });
    expect(workspaceCreated.status).toBe(200);
    skillsByCwd[secondaryCwd]!.push({
      kind: 'skill',
      status: 'ok',
      name: 'install-attempts',
      description: 'Workspace archive-name skill',
      level: 'project',
      modelInvocable: true,
      installedPath: workspaceCreated.body.installedPath,
    });
    const workspaceFiles = await request(harness.app).get(
      `/workspaces/${encodedSecondary}/config/skills/install-attempts/files?level=project`,
    );
    expect(workspaceFiles.status).toBe(200);
    expect(
      workspaceFiles.body.files.map((file: { path: string }) => file.path),
    ).toContain('SKILL.md');
  });
});
