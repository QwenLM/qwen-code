/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';

describe('managed runtime bootstrap bundled capabilities', () => {
  let tmp: string;

  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  it('advertises workspaceGitHubListIdentity only with its esbuild define', async () => {
    tmp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-bootstrap-cap-')),
    );
    const bootstrapPath = fileURLToPath(
      new URL('./managed-runtime-bootstrap.ts', import.meta.url),
    );
    const wrapper = path.join(tmp, 'wrapper.ts');
    await fs.writeFile(
      wrapper,
      `import { runManagedRuntimeBootstrap } from ${JSON.stringify(bootstrapPath)};\nawait runManagedRuntimeBootstrap(process.argv.includes('--help'), false);\n`,
    );
    const nonHelpImports = new Set([
      './host.js',
      './managed-workspace-files.js',
      './managed-workspace-upload.js',
      './managed-context-envelope.js',
      './managed/ssh-worktree.js',
      './managed-workspace-github.js',
      './managed-workspace-git.js',
      './workspace-git-read.js',
    ]);
    const stubPlugin: Plugin = {
      name: 'stub-non-help-bootstrap-deps',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^\./ }, (args) =>
          nonHelpImports.has(args.path)
            ? { path: 'non-help-stub', namespace: 'capability-stub' }
            : undefined,
        );
        buildApi.onLoad({ filter: /.*/, namespace: 'capability-stub' }, () => ({
          contents: 'module.exports = new Proxy({}, { get: () => class {} });',
          loader: 'js',
        }));
      },
    };

    for (const enabled of [false, true]) {
      const outfile = path.join(tmp, `bundle-${enabled}.mjs`);
      await build({
        entryPoints: [wrapper],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        outfile,
        logLevel: 'silent',
        plugins: [stubPlugin],
        define: enabled ? { __QWEN_GITHUB_IDENTITY_WORKER__: 'true' } : {},
      });
      const doc = JSON.parse(
        execFileSync(process.execPath, [outfile, '--help'], {
          encoding: 'utf8',
          timeout: 10_000,
        }),
      ) as { protocolVersion: number; capabilities: Record<string, unknown> };
      expect(doc.protocolVersion).toBe(1);
      expect(doc.capabilities).toEqual({
        workspaceFiles: 1,
        workspaceFileUpload: 1,
        workspaceGitHub: 1,
        workspaceGit: 1,
        workspaceGitInspect: 1,
        workspaceGitIndex: 1,
        workspaceGitPlan: 1,
        workspaceGitRefs: 1,
        workspaceGitRefsPlan: 1,
        workspaceGitSwitchPlan: 1,
        workspaceGitHubCiPreview: 1,
        workspaceFileSave: 1,
        ...(enabled
          ? { workspaceGitHubListIdentity: 1, workspaceGitHubListCache: 1 }
          : {}),
      });
    }
  });
});
