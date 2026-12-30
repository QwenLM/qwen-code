/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLogger, WorkflowRegistry } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleSessionSavedWorkflow,
  mapWorkflowRegistrySource,
  projectSavedWorkflowMeta,
  type SessionSavedWorkflowHost,
} from './session-saved-workflow.js';

const SID = '11111111-1111-4111-8111-11111111111a';
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-saved-workflow-'));
  tempDirs.push(dir);
  return dir;
}

const VALID_SCRIPT = `export const meta = {
  name: "deploy-check",
  description: "Verify build and tests before deploy",
  whenToUse: "Before releasing",
  phases: [
    { title: "Build", detail: "Compile workspace" },
    { title: "Test", model: "qwen3-coder-plus" }
  ]
};

return { ok: true };
`;

describe('saved workflow pure helpers', () => {
  it('maps WorkflowRegistry sources to ServeSavedWorkflowSource', () => {
    expect(mapWorkflowRegistrySource('project')).toBe('project');
    expect(mapWorkflowRegistrySource('user')).toBe('user');
    expect(mapWorkflowRegistrySource('plugin')).toBe('extension');
    expect(mapWorkflowRegistrySource('built-in')).toBe('extension');
    expect(mapWorkflowRegistrySource('inline')).toBeUndefined();
    expect(mapWorkflowRegistrySource('path')).toBeUndefined();
  });

  it('projects WorkflowMeta cleanly without extra fields', () => {
    expect(
      projectSavedWorkflowMeta({
        name: 'review',
        description: 'Run review',
        title: 'Ignored Title',
        whenToUse: 'On PRs',
        phases: [{ title: 'Check', detail: 'Lint' }],
        inputSchema: { type: 'object' },
      }),
    ).toEqual({
      name: 'review',
      description: 'Run review',
      whenToUse: 'On PRs',
      phases: [{ title: 'Check', detail: 'Lint' }],
    });
  });
});

describe('handleSessionSavedWorkflow', () => {
  it('resolves project, user, plugin, and built-in workflows via WorkflowRegistry', async () => {
    const projectRoot = await makeTempDir();
    const userConfigRoot = await makeTempDir();
    const projectWorkflowsDir = join(projectRoot, '.qwen', 'workflows');
    const userWorkflowsDir = join(userConfigRoot, 'workflows');
    await mkdir(projectWorkflowsDir, { recursive: true });
    await mkdir(userWorkflowsDir, { recursive: true });
    const projectScriptPath = join(projectWorkflowsDir, 'deploy-check.js');
    const userScriptPath = join(userWorkflowsDir, 'user-flow.js');
    await writeFile(projectScriptPath, VALID_SCRIPT, 'utf8');
    await writeFile(
      userScriptPath,
      `export const meta = { name: "user-flow", description: "User workflow" };\nreturn 1;\n`,
      'utf8',
    );

    const registry = new WorkflowRegistry({
      projectRoot,
      userConfigRoot,
      pluginWorkflows: [
        {
          pluginName: 'ops',
          workflows: [
            {
              script: `export const meta = { name: "audit", description: "Ops audit" };\nreturn true;\n`,
              scriptPath: '/plugins/ops/workflows/audit.js',
            },
          ],
        },
      ],
      builtInWorkflows: [
        {
          script: `export const meta = { name: "deep-research", description: "Built-in research" };\nreturn true;\n`,
          sourceId: 'deep-research',
        },
      ],
    });

    const host: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => projectRoot,
      isTrusted: () => true,
      isWorkflowsEnabled: () => true,
      getWorkflowConfig: () => ({
        getSessionArtifactProjectRoot: () => projectRoot,
      }),
      createRegistry: () => registry,
    };

    const projectRes = await handleSessionSavedWorkflow(
      { sessionId: SID.toUpperCase(), name: 'deploy-check' },
      host,
    );
    expect(projectRes).toEqual({
      v: 1,
      sessionId: SID,
      name: 'deploy-check',
      workflow: {
        v: 1,
        sessionId: SID,
        name: 'deploy-check',
        source: 'project',
        scriptPath: projectScriptPath,
        script: VALID_SCRIPT,
        meta: {
          name: 'deploy-check',
          description: 'Verify build and tests before deploy',
          whenToUse: 'Before releasing',
          phases: [
            { title: 'Build', detail: 'Compile workspace' },
            { title: 'Test', model: 'qwen3-coder-plus' },
          ],
        },
      },
    });

    const userRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'user-flow' },
      host,
    );
    expect(userRes['workflow']).toMatchObject({
      name: 'user-flow',
      source: 'user',
      scriptPath: userScriptPath,
    });

    const pluginRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'ops:audit' },
      host,
    );
    expect(pluginRes['workflow']).toMatchObject({
      name: 'ops:audit',
      source: 'extension',
      scriptPath: '/plugins/ops/workflows/audit.js',
    });

    const builtInRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'deep-research' },
      host,
    );
    expect(builtInRes['workflow']).toMatchObject({
      name: 'deep-research',
      source: 'extension',
      scriptPath: 'built-in:deep-research',
    });
  });

  it('sets metaError only for malformed meta blocks and omits metaError when no meta block exists', async () => {
    const baseHost: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => '/repo',
      isTrusted: () => true,
      isWorkflowsEnabled: () => true,
      getWorkflowConfig: () => ({
        getSessionArtifactProjectRoot: () => '/repo',
      }),
    };

    const malformedRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'malformed' },
      {
        ...baseHost,
        createRegistry: () => ({
          resolve: async () => ({
            script: `export const meta = { name: "malformed" };\nreturn 1;\n`,
            source: 'project',
            scriptPath: '/repo/.qwen/workflows/malformed.js',
          }),
        }),
      },
    );
    expect(malformedRes['workflow']).toMatchObject({
      name: 'malformed',
      source: 'project',
      meta: null,
      metaError: expect.stringMatching(/meta\.description/),
    });

    const noMetaRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'no-meta' },
      {
        ...baseHost,
        createRegistry: () => ({
          resolve: async () => ({
            script: 'const x = Date.now();\nreturn x;\n',
            source: 'project',
            scriptPath: '/repo/.qwen/workflows/no-meta.js',
          }),
        }),
      },
    );
    expect(noMetaRes['workflow']).toMatchObject({
      name: 'no-meta',
      source: 'project',
      meta: null,
    });
    expect(
      'metaError' in (noMetaRes['workflow'] as Record<string, unknown>),
    ).toBe(false);
  });

  it('allows worktree sessions when projectRoot differs from cwd and both are trusted', async () => {
    const host: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => '/repo/worktree',
      getProjectRoot: () => '/repo',
      isTrusted: (dir) => dir === '/repo/worktree' || dir === '/repo',
      isWorkflowsEnabled: () => true,
      getWorkflowConfig: () => ({
        getSessionArtifactProjectRoot: () => '/repo',
      }),
      createRegistry: () => ({
        resolve: async () => ({
          script: VALID_SCRIPT,
          source: 'project',
          scriptPath: '/repo/.qwen/workflows/deploy-check.js',
        }),
      }),
    };

    const res = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'deploy-check' },
      host,
    );
    expect(res['workflow']).toMatchObject({
      name: 'deploy-check',
      source: 'project',
    });
  });

  it('degrades per source when .qwen/workflows is a regular file (ENOTDIR) and refuses symlinked roots or scripts', async () => {
    const outsideDir = await makeTempDir();
    const outsideScript = join(outsideDir, 'leak.js');
    await writeFile(
      outsideScript,
      `export const meta = { name: "leak", description: "Outside secret" };\nreturn "OUTSIDE";\n`,
      'utf8',
    );

    // Case 1: .qwen/workflows is a regular file (ENOTDIR) -> built-in still resolves
    const enotdirRoot = await makeTempDir();
    await mkdir(join(enotdirRoot, '.qwen'), { recursive: true });
    await writeFile(join(enotdirRoot, '.qwen', 'workflows'), 'not a dir');
    const enotdirHost: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => enotdirRoot,
      getProjectRoot: () => enotdirRoot,
      isTrusted: () => true,
      isWorkflowsEnabled: () => true,
      getWorkflowConfig: () => ({
        getSessionArtifactProjectRoot: () => enotdirRoot,
      }),
    };
    const builtIn = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'deep-research' },
      enotdirHost,
    );
    expect(builtIn['workflow']).toMatchObject({
      name: 'deep-research',
      source: 'extension',
    });

    // Case 2: .qwen/workflows is a symlink pointing outside projectRoot
    const symlinkRootProject = await makeTempDir();
    await mkdir(join(symlinkRootProject, '.qwen'), { recursive: true });
    await symlink(outsideDir, join(symlinkRootProject, '.qwen', 'workflows'));
    const symlinkRootRes = await handleSessionSavedWorkflow(
      { sessionId: SID, name: 'leak' },
      {
        isLive: (id) => id === SID,
        getWorkspaceCwd: () => symlinkRootProject,
        getProjectRoot: () => symlinkRootProject,
        isTrusted: () => true,
        isWorkflowsEnabled: () => true,
        getWorkflowConfig: () => ({
          getSessionArtifactProjectRoot: () => symlinkRootProject,
        }),
      },
    );
    expect(symlinkRootRes['workflow']).toBeNull();

    // Case 3: real .qwen/workflows dir containing a nested symlinked workflow.js
    const nestedProject = await makeTempDir();
    const nestedDir = join(nestedProject, '.qwen', 'workflows', 'nested');
    await mkdir(nestedDir, { recursive: true });
    await symlink(outsideScript, join(nestedDir, 'workflow.js'));
    const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    try {
      const nestedRes = await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'leak' },
        {
          isLive: (id) => id === SID,
          getWorkspaceCwd: () => nestedProject,
          getProjectRoot: () => nestedProject,
          isTrusted: () => true,
          isWorkflowsEnabled: () => true,
          getWorkflowConfig: () => ({
            getSessionArtifactProjectRoot: () => nestedProject,
          }),
        },
      );
      expect(nestedRes['workflow']).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('fails closed to workflow: null when unknown, untrusted, missing config, or disabled by env/tool gate', async () => {
    const baseHost: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => '/repo',
      isTrusted: () => true,
      getWorkflowConfig: () => ({
        getSessionArtifactProjectRoot: () => '/repo',
      }),
      createRegistry: () => ({
        resolve: async () => ({
          script: VALID_SCRIPT,
          source: 'project',
          scriptPath: '/repo/.qwen/workflows/deploy-check.js',
        }),
      }),
    };

    const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    try {
      expect(
        await handleSessionSavedWorkflow(
          { sessionId: SID, name: 'missing' },
          {
            ...baseHost,
            createRegistry: () => ({
              resolve: async () => {
                throw new Error('Workflow not found');
              },
            }),
          },
        ),
      ).toEqual({
        v: 1,
        sessionId: SID,
        name: 'missing',
        workflow: null,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Workflow not found'),
      );
    } finally {
      warnSpy.mockRestore();
    }

    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        { ...baseHost, getWorkflowConfig: () => undefined },
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });

    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        { ...baseHost, isTrusted: () => false },
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });

    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        {
          ...baseHost,
          getWorkspaceCwd: () => '/repo/worktree',
          getProjectRoot: () => '/repo',
          isTrusted: (dir) => dir === '/repo/worktree',
        },
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });

    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        { ...baseHost, isWorkflowsEnabled: () => false },
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });

    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        { ...baseHost, isWorkflowToolAvailable: () => false },
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });

    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '1');
    expect(
      await handleSessionSavedWorkflow(
        { sessionId: SID, name: 'deploy-check' },
        baseHost,
      ),
    ).toEqual({ v: 1, sessionId: SID, name: 'deploy-check', workflow: null });
  });

  it('rejects missing or invalid params with -32602', async () => {
    const host: SessionSavedWorkflowHost = {
      isLive: (id) => id === SID,
      getWorkspaceCwd: () => '/repo',
      isTrusted: () => true,
      getWorkflowConfig: () => undefined,
    };

    await expect(
      handleSessionSavedWorkflow({ name: 'x' }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleSessionSavedWorkflow({ sessionId: SID }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleSessionSavedWorkflow({ sessionId: 'unknown', name: 'x' }, host),
    ).rejects.toMatchObject({ code: -32602 });
  });
});
