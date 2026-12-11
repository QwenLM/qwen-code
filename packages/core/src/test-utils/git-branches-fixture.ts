/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect } from 'vitest';
import { gitPull } from '../utils/git-branches.js';

const tmpRoots: string[] = [];
export type Env = Record<string, string | undefined>;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

export function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

export function makeRepo(): string {
  const dir = tmpDir('qwen-gitbranches-');
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  commitFile(dir, 'a.txt', 'one\n', 'init');
  return dir;
}

function makeBareRemote(): string {
  const remote = tmpDir('qwen-gitremote-');
  git(remote, 'init', '-q', '--bare');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  return remote;
}

/** Adds a fresh bare remote as `name`; pushes with `push` args if given. */
export function addRemote(
  dir: string,
  name: string,
  ...push: string[]
): string {
  const remote = makeBareRemote();
  git(dir, 'remote', 'add', name, remote);
  if (push.length > 0) git(dir, 'push', '-q', ...push);
  return remote;
}

/** A clone of `remote` standing in for another developer. */
function cloneOf(remote: string): string {
  const clone = tmpDir('qwen-gitclone-');
  git(clone, 'clone', '-q', remote, '.');
  git(clone, 'config', 'user.email', 'other@example.com');
  git(clone, 'config', 'user.name', 'Other');
  git(clone, 'config', 'commit.gpgsign', 'false');
  return clone;
}

/** Commits `file` in a fresh clone of `remote` and pushes; returns its SHA. */
export function advanceRemote(
  remote: string,
  file: string,
  content = 'remote\n',
  message = `advance ${file}`,
): string {
  const clone = cloneOf(remote);
  commitFile(clone, file, content, message);
  git(clone, 'push', '-q', 'origin', 'HEAD');
  return headSha(clone);
}

export function headSha(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

// Workspace `dir` tracking a bare remote, plus a second clone standing in
// for another developer. Both repositories pin `pull.rebase` so a diverged
// pull merges instead of depending on whatever the host's git policy is.
export function makeUpstream(): { dir: string; clone: string } {
  const dir = makeRepo();
  const remote = addRemote(dir, 'origin');
  git(dir, 'config', 'pull.rebase', 'false');
  git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
  const clone = cloneOf(remote);
  git(clone, 'config', 'core.autocrlf', 'false');
  return { dir, clone };
}

/** makeUpstream plus a remote commit of `file` the workspace has not pulled. */
export function upstreamAhead(file = 'remote-only.txt') {
  const repos = makeUpstream();
  remoteCommit(repos.clone, file, 'remote\n');
  return repos;
}

export function commitFile(
  cwd: string,
  file: string,
  content: string,
  message = `edit ${file}`,
): string {
  write(cwd, { [file]: content });
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', message);
  return headSha(cwd);
}

export function remoteCommit(
  clone: string,
  file: string,
  content: string,
): void {
  // The workspace may have pushed since the clone was made.
  git(clone, 'pull', '-q', '--ff-only');
  commitFile(clone, file, content);
  git(clone, 'push', '-q', 'origin', 'HEAD');
}

export function stashList(cwd: string): string[] {
  return git(cwd, 'stash', 'list')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/** Writes each file (creating parent directories) in insertion order. */
export function write(cwd: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  }
}

export function read(cwd: string, file: string): string {
  return fs.readFileSync(path.join(cwd, file), 'utf8');
}

// The code under test honors HOME/XDG config (gitEnv only strips the
// GIT_CONFIG_* overrides), so point both at an empty directory: the host's
// `~/.gitconfig` must not decide how these merges behave.
export function hermeticEnv(): Env {
  const home = tmpDir('qwen-githome-');
  return { ...process.env, HOME: home, XDG_CONFIG_HOME: home };
}

/** A pull that must succeed. */
export async function pullOk(
  dir: string,
  options: Parameters<typeof gitPull>[1],
  env: Env = hermeticEnv(),
) {
  const result = await gitPull(dir, options, env);
  expect(result.success).toBe(true);
  return result;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
