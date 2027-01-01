/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runManagedWorkspaceGitHub } from './managed-workspace-github.js';
import { workspaceFileDirectories } from './managed-workspace-files.js';
import { readGitHubRepoIdentity } from './managed-workspace-github-repo.js';

vi.mock('./routes/workspace-github-prs.js', () => {
  throw new Error('Managed PR operations must not load HTTP routes');
});
vi.mock('./server/pr-watch-observation.js', () => {
  throw new Error('Managed PR operations must not load PR watch observation');
});

const hooks = vi.hoisted(() => ({
  duringFetch: undefined as undefined | (() => void),
}));

vi.mock('./managed-workspace-github-preview.js', async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import('./managed-workspace-github-preview.js')
    >();
  return {
    ...original,
    fetchManagedGitHubGraphQL: vi.fn(async () => {
      hooks.duringFetch?.();
      return { kind: 'preview', rows: [], hasMore: false };
    }),
  };
});

const roots: string[] = [];
function workspace() {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'qwen-pr-anchors-'),
  );
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'https://github.com/org/repo.git'],
    { cwd: root },
  );
  const stat = fs.statSync(root);
  const identity = { device: String(stat.dev), inode: String(stat.ino) };
  return { root, identity };
}
const preview = {
  protocolVersion: 1,
  operation: 'preview',
  auth: { mode: 'token', host: 'github.com', token: 'test-token' },
};
afterEach(() => {
  hooks.duringFetch = undefined;
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

describe('PR preview directory anchors', () => {
  it('accepts ordinary workspace root writes during a read and matches the identity probe key', async () => {
    const { root, identity } = workspace();
    hooks.duringFetch = () => {
      fs.writeFileSync(path.join(root, 'touched.txt'), 'ordinary change');
    };
    const result = await runManagedWorkspaceGitHub(
      root,
      '.',
      preview,
      identity,
    );
    expect(result['kind']).toBe('preview');
    const dirs = await workspaceFileDirectories(
      root,
      '.',
      identity,
      undefined,
      false,
    );
    const expected = await readGitHubRepoIdentity(root, dirs, process.env);
    expect(result['gitIdentity']).toBe(expected.key);
  });

  it('agrees with the real identity worker process after a directory signature changes', async () => {
    const { root, identity } = workspace();
    const result = await runManagedWorkspaceGitHub(
      root,
      '.',
      preview,
      identity,
    );
    fs.writeFileSync(path.join(root, 'after-preview.txt'), 'x');
    const probeScript = path.resolve(
      'src/managed-workspace-github-identity.ts',
    );
    const payload = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'local-files',
      root,
      stateDirectory: path.join(path.dirname(root), 'state'),
      allowedRoots: [root],
      cwdRelative: '.',
      localRootIdentity: identity,
      github: { protocolVersion: 1, operation: 'listIdentity' },
    };
    const out = execFileSync(
      process.execPath,
      ['--import', 'tsx', probeScript],
      {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: {
          PATH: process.env['PATH'],
          HOME: process.env['HOME'],
          TSX_TSCONFIG_PATH: path.resolve('../serve/tsconfig.json'),
        },
      },
    );
    const probe = JSON.parse(out) as {
      ok: boolean;
      result?: { github?: { key?: string } };
    };
    expect(probe.ok).toBe(true);
    expect(probe.result?.github?.key).toBe(result['gitIdentity']);
  });

  it('still refuses when the working directory itself is replaced mid-read', async () => {
    const { root, identity } = workspace();
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    hooks.duringFetch = () => {
      fs.renameSync(sub, sub + '-old');
      fs.mkdirSync(sub);
    };
    const result = await runManagedWorkspaceGitHub(
      root,
      'sub',
      preview,
      identity,
    );
    expect(result['kind']).toBe('previewUnavailable');
  });
});
