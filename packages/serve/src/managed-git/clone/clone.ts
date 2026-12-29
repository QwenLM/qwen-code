/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { openTunnel } from './tunnel.js';
import { setTimeout as delay } from 'node:timers/promises';

export type Context = {
  root: string;
  signal: AbortSignal;
  progress: (percent: number) => void;
  reservation: { device: string; inode: string; socket: string };
  authFd?: never;
};
export type Input = { operation: 'cloneStart'; url: string };
export type Output = {
  operation: 'cloneStart';
  data: { v: 1; head: string };
};

const repository =
  /^https:\/\/github\.com\/([a-zA-Z0-9](?:-?[a-zA-Z0-9]){0,38})\/([a-zA-Z0-9._-]{1,100}?)(?:\.git)?$/;

function alive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function git(root: string, signal: AbortSignal, ...args: string[]) {
  signal.throwIfAborted();
  const child = spawn(
    '/usr/bin/git',
    [
      '-c',
      'http.followRedirects=false',
      '-c',
      'http.sslVerify=true',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'credential.helper=',
      '-c',
      'fetch.fsckObjects=true',
      '-c',
      'submodule.recurse=false',
      ...args,
    ],
    {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/dev/null',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_CEILING_DIRECTORIES: dirname(root),
      },
    },
  );
  let bytes = 0;
  const chunks: Buffer[] = [];
  const stop = () => {
    if (child.pid && alive(child.pid)) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Confirm below. */
      }
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) stop();
      else if (stream === child.stdout) chunks.push(chunk);
    });
  }
  const code = await new Promise<number | null>((done) => {
    child.on('error', () => done(null));
    child.on('close', done);
  });
  signal.removeEventListener('abort', stop);
  if (child.pid && alive(child.pid)) {
    stop();
    for (let i = 0; i < 100 && alive(child.pid); i++) await delay(20);
    if (alive(child.pid)) throw new Error('Clone stop unconfirmed');
    throw new Error('Unexpected clone process');
  }
  if (code !== 0 || signal.aborted || bytes > 8 * 1024 * 1024)
    throw new Error('Clone failed');
  return Buffer.concat(chunks).toString().replace(/\n$/, '');
}

export async function run(ctx: Context, input: Input): Promise<Output> {
  const { root, progress } = ctx;
  const match = typeof input?.url === 'string' && repository.exec(input.url);
  if (
    !match ||
    match[1].length > 39 ||
    ['.', '..', '.git'].includes(match[2].toLowerCase()) ||
    input.operation !== 'cloneStart' ||
    Object.keys(input).length !== 2
  )
    throw new Error('Invalid clone request');
  if ('authFd' in ctx || !ctx.reservation || process.platform === 'win32')
    throw new Error('Clone unavailable');
  const signal = AbortSignal.any([
    ctx.signal,
    AbortSignal.timeout(15 * 60_000),
  ]);
  try {
    signal.throwIfAborted();
    if (
      resolve(root) !== root ||
      (await realpath(dirname(root))) !== dirname(root)
    )
      throw new Error();
    const { device, inode, socket } = ctx.reservation;
    if (!(await lstat(socket)).isSocket() || (await readdir(root)).length)
      throw new Error();
    async function verify() {
      const now = await lstat(root, { bigint: true });
      if (
        !now.isDirectory() ||
        String(now.dev) !== device ||
        String(now.ino) !== inode ||
        (await realpath(root)) !== root
      )
        throw new Error();
    }
    async function command(...args: string[]) {
      await verify();
      return git(root, signal, ...args);
    }
    await verify();
    progress(0);
    await command('init', '--template=', '--quiet');
    await command('remote', 'add', 'origin', input.url);
    progress(10);
    if ((await command('remote', 'get-url', '--all', 'origin')) !== input.url)
      throw new Error();
    const tunnel = await openTunnel(socket);
    let branch: string;
    try {
      // `followRemoteHEAD` needs git 2.48; the sandbox image ships 2.39.
      const remote = await command(
        '-c',
        `http.proxy=${tunnel.proxy}`,
        'ls-remote',
        '--symref',
        'origin',
        'HEAD',
      );
      const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remote)?.[1];
      if (!symref) throw new Error();
      branch = symref;
      await command('check-ref-format', '--branch', branch);
      await command('remote', 'set-branches', 'origin', '--', branch);
      await command(
        '-c',
        `http.proxy=${tunnel.proxy}`,
        'fetch',
        '--no-auto-maintenance',
        '--no-recurse-submodules',
        'origin',
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      );
    } finally {
      tunnel.close();
    }
    progress(75);
    const ref = `refs/remotes/origin/${branch}`;
    await command('symbolic-ref', 'refs/remotes/origin/HEAD', ref);
    const head = await command('rev-parse', '--verify', `${ref}^{commit}`);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error();
    const tree = await command('ls-tree', '-rz', head);
    if (
      tree.split('\0').some((row) => {
        const mode = parseInt(row.slice(0, 6), 8);
        return (
          (mode & 0o170000) === 0o120000 ||
          (mode & 0o170000) === 0o160000 ||
          /\t(?:.*\/)?\.gitmodules$/is.test(row)
        );
      })
    )
      throw new Error();
    progress(90);
    await command(
      'checkout',
      '--no-recurse-submodules',
      '-b',
      branch,
      '--track',
      ref,
    );
    if (
      (await command('rev-parse', '--verify', 'HEAD^{commit}')) !== head ||
      (await command('rev-parse', '--show-toplevel')) !== root ||
      (await command('remote', 'get-url', '--all', 'origin')) !== input.url
    )
      throw new Error();
    await verify();
    signal.throwIfAborted();
    progress(100);
    signal.throwIfAborted();
    return { operation: 'cloneStart', data: { v: 1, head } };
  } catch (error) {
    throw new Error(ctx.signal.aborted ? 'Clone cancelled' : 'Clone failed', {
      cause: error,
    });
  }
}
