/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import {
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { run, type Context } from './clone.js';
import { exchange } from './transport.js';

const url = 'https://github.com/example/sample.git';
const input = { operation: 'cloneStart', url } as const;
let dir: string;
let root: string;
let endpoint: string;
let trusted: boolean;
let mode: 'public' | 'private' | 'redirect' | 'stall';
let controller: AbortController;
let fetchPid: number | undefined;
let server: ReturnType<typeof createServer>;
const requests = vi.fn();
const progress = vi.fn();
let reservation: Context['reservation'];
const ctx = () => ({ root, signal: controller.signal, progress, reservation });
async function reserve() {
  await mkdir(root);
  const stat = await lstat(root, { bigint: true });
  reservation = {
    device: String(stat.dev),
    inode: String(stat.ino),
    socket: endpoint,
  };
}
const frame = JSON.stringify({
  gitClone: { operation: 'cloneStart', protocolVersion: 1, url },
  protocolVersion: 1,
});
function send(text = frame) {
  return exchange(Readable.from([Buffer.from(text)]), ctx(), 'fixture');
}

vi.mock('node:child_process', async (load) => {
  const real = await load<typeof import('node:child_process')>();
  return {
    ...real,
    spawn(
      file: string,
      args: string[],
      options: import('node:child_process').SpawnOptions,
    ) {
      expect(options.env).not.toHaveProperty('GIT_SSL_NO_VERIFY');
      expect(options.env).not.toHaveProperty('GITHUB_TOKEN');
      expect(args).toContain('http.sslVerify=true');
      if (args.includes('fetch') || args.includes('ls-remote')) {
        expect(args).toContainEqual(
          expect.stringMatching(/^http\.proxy=http:\/\/127\.0\.0\.1:\d+$/),
        );
        if (trusted) args.unshift('-c', `http.sslCAInfo=${dir}/cert`);
      }
      const child = real.spawn(file, args, options);
      if (args.includes('fetch')) fetchPid = child.pid;
      return child;
    },
  };
});

function git(...args: string[]) {
  return execFileSync('/usr/bin/git', args, {
    cwd: dir,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  requests.mockReset();
  fetchPid = 0;
  dir = await realpath(await mkdtemp(join(tmpdir(), 'g7-')));
  root = join(dir, 'new');
  controller = new AbortController();
  trusted = true;
  mode = 'public';
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:github.com',
      '-keyout',
      'key',
      '-out',
      'cert',
    ],
    {
      cwd: dir,
      stdio: 'ignore',
      env: { PATH: process.env['PATH'], HOME: dir },
    },
  );
  git('init', '--template=', '-q', '-b', 'develop', 'source');
  await writeFile(join(dir, 'source/file'), 'synthetic');
  git('-C', 'source', 'add', 'file');
  commit();
  server = createServer(
    {
      key: await readFile(join(dir, 'key')),
      cert: await readFile(join(dir, 'cert')),
    },
    (req, res) => {
      requests(req.method, req.url, req.headers.authorization);
      if (mode === 'stall' && req.method === 'POST') return;
      if (mode === 'private') {
        res
          .writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' })
          .end('synthetic-private');
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(302, { Location: `${endpoint}/other` }).end();
        return;
      }
      if (req.method === 'GET') {
        res.setHeader(
          'Content-Type',
          'application/x-git-upload-pack-advertisement',
        );
        res.write('001e# service=git-upload-pack\n0000');
        res.end(
          git('upload-pack', '--stateless-rpc', '--advertise-refs', 'source'),
        );
      } else {
        res.setHeader('Content-Type', 'application/x-git-upload-pack-result');
        const body: Buffer[] = [];
        req.on('data', (chunk) => body.push(chunk));
        req.on('end', () => {
          const pack = execFileSync(
            '/usr/bin/git',
            ['upload-pack', '--stateless-rpc', 'source'],
            {
              cwd: dir,
              env: {
                HOME: dir,
                PATH: '/usr/bin:/bin',
                GIT_CONFIG_NOSYSTEM: '1',
              },
              input: Buffer.concat(body),
            },
          );
          res.end(pack);
        });
      }
    },
  );
  endpoint = join(dir, 's');
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  await reserve();
});

function commit() {
  git(
    '-C',
    'source',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'fixture',
  );
}

function rawTree(mode: string, path: string, oid: string) {
  const tree = execFileSync(
    '/usr/bin/git',
    [
      '-C',
      'source',
      'hash-object',
      '-w',
      '--literally',
      '-t',
      'tree',
      '--stdin',
    ],
    {
      cwd: dir,
      input: Buffer.concat([
        Buffer.from(`${mode} ${path}\0`),
        Buffer.from(oid, 'hex'),
      ]),
    },
  )
    .toString()
    .trim();
  const commit = execFileSync(
    '/usr/bin/git',
    [
      '-C',
      'source',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      tree,
      '-m',
      'raw',
    ],
    { cwd: dir },
  )
    .toString()
    .trim();
  git('-C', 'source', 'update-ref', 'refs/heads/develop', commit);
}

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const itPosix = it.runIf(process.platform !== 'win32');

itPosix(
  'checks out the default branch anonymously and reports only numeric milestones',
  async () => {
    vi.stubEnv('GITHUB_TOKEN', 'synthetic-secret');
    try {
      expect(JSON.parse(await send())).toEqual({
        protocolVersion: 1,
        ok: true,
        result: {
          qwenVersion: 'fixture',
          gitClone: {
            protocolVersion: 1,
            operation: 'cloneStart',
            data: {
              v: 1,
              head: git('-C', 'source', 'rev-parse', 'HEAD').toString().trim(),
            },
          },
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('synthetic');
    expect(
      git('-C', root, 'remote', 'get-url', 'origin').toString().trim(),
    ).toBe(url);
    expect(git('-C', root, 'symbolic-ref', 'HEAD').toString().trim()).toBe(
      'refs/heads/develop',
    );
    expect(
      git('-C', root, 'symbolic-ref', 'refs/remotes/origin/HEAD')
        .toString()
        .trim(),
    ).toBe('refs/remotes/origin/develop');
    expect(
      git('-C', root, 'config', '--get-all', 'remote.origin.fetch')
        .toString()
        .trim(),
    ).toBe('+refs/heads/develop:refs/remotes/origin/develop');
    expect(requests.mock.calls.every((call) => call[2] === undefined)).toBe(
      true,
    );
    expect(requests).toHaveBeenCalledTimes(3);
    expect(progress.mock.calls.flat()).toEqual([0, 10, 75, 90, 100]);
  },
);

itPosix(
  'rejects malformed, credentialed and noncanonical requests before reservation',
  async () => {
    for (const invalid of [
      'http://github.com/a/b',
      'https://x@github.com/a/b',
      'https://github.com:443/a/b',
      'https://github.com/a/..',
      url + '?q',
      url + '#x',
      url + '/',
      url + '%20',
    ])
      await expect(run(ctx(), { ...input, url: invalid })).rejects.toThrow(
        'Invalid',
      );
    const credentials = { ...ctx(), authFd: 3 };
    await expect(run(credentials as unknown as Context, input)).rejects.toThrow(
      'unavailable',
    );
    for (const text of [
      frame.replace('1', '2'),
      frame.replace('{', '{"root":"/",'),
      frame.replace('{', '{"protocolVersion":1,'),
      frame.replace('"url"', '"authFd":3,"url"'),
      frame + ' '.repeat(65536),
    ])
      await expect(send(text)).rejects.toThrow('Invalid frame');
    expect(progress).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
  },
);

itPosix(
  'rejects missing, mismatched, occupied or aliased targets',
  async () => {
    const missing = join(dir, 'absent');
    await expect(run({ ...ctx(), root: missing }, input)).rejects.toThrow();
    await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      run({ ...ctx(), reservation: { ...reservation, inode: '0' } }, input),
    ).rejects.toThrow('Clone failed');
    await expect(
      run(
        {
          ...ctx(),
          reservation: { ...reservation, socket: join(dir, 'missing') },
        },
        input,
      ),
    ).rejects.toThrow('Clone failed');
    await writeFile(join(root, 'keep'), 'keep');
    await expect(run(ctx(), input)).rejects.toThrow();
    const alias = join(dir, 'alias');
    await symlink(root, alias);
    for (const target of [alias, join(alias, 'child')])
      await expect(run({ ...ctx(), root: target }, input)).rejects.toThrow();
    expect(await readFile(join(root, 'keep'), 'utf8')).toBe('keep');
    expect(requests).not.toHaveBeenCalled();
  },
);

itPosix(
  'retains cancelled work and retries only in fresh storage',
  async () => {
    mode = 'stall';
    let aborted = false;
    requests.mockImplementation((method) => {
      if (method === 'POST' && !aborted) {
        aborted = true;
        controller.abort('synthetic');
      }
    });
    await expect(run(ctx(), input)).rejects.toThrow('Clone cancelled');
    expect(fetchPid).toBeGreaterThan(0);
    expect(() => process.kill(-fetchPid!, 0)).toThrow(
      expect.objectContaining({ code: 'ESRCH' }),
    );
    expect(await readFile(join(root, '.git/config'), 'utf8')).toContain(url);
    controller = new AbortController();
    mode = 'public';
    await expect(run(ctx(), input)).rejects.toThrow();
    root = join(dir, 'retry');
    await reserve();
    await send();
    expect(requests).toHaveBeenCalledTimes(6);
  },
);

itPosix.each(['private', 'redirect', 'tls'] as const)(
  'fails closed: %s',
  async (kind) => {
    if (kind === 'tls') trusted = false;
    else mode = kind;
    await expect(run(ctx(), input)).rejects.toThrow(/^Clone failed$/);
    expect(requests).toHaveBeenCalledTimes(trusted ? 1 : 0);
    expect(progress).not.toHaveBeenCalledWith(100);
  },
);

itPosix('rejects nested symlinks before checkout', async () => {
  await mkdir(join(dir, 'source/sub'));
  await symlink('../outside', join(dir, 'source/sub/link'));
  git('-C', 'source', 'add', 'sub/link');
  commit();
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
});

itPosix('rejects nested gitlinks before checkout', async () => {
  git(
    '-C',
    'source',
    'update-index',
    '--add',
    '--cacheinfo',
    `160000,${git('-C', 'source', 'rev-parse', 'HEAD').toString().trim()},sub/nested`,
  );
  commit();
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
  await expect(readFile(join(root, 'file'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

itPosix('rejects nested gitmodules before checkout', async () => {
  await mkdir(join(dir, 'source/sub'));
  await writeFile(join(dir, 'source/sub/.gitmodules'), '');
  git('-C', 'source', 'add', 'sub/.gitmodules');
  commit();
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
});

itPosix('rejects raw symlink modes before checkout', async () => {
  rawTree(
    '120644',
    'link',
    git('-C', 'source', 'rev-parse', 'HEAD:file').toString().trim(),
  );
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
  await expect(lstat(join(root, 'link'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

itPosix('rejects raw gitlink modes before checkout', async () => {
  rawTree(
    '160644',
    'nested',
    git('-C', 'source', 'rev-parse', 'HEAD').toString().trim(),
  );
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
  await expect(lstat(join(root, 'nested'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

itPosix('rejects a default branch that is not a valid local name', async () => {
  git(
    '-C',
    'source',
    'update-ref',
    'refs/heads/-bad',
    git('-C', 'source', 'rev-parse', 'HEAD').toString().trim(),
  );
  git('-C', 'source', 'symbolic-ref', 'HEAD', 'refs/heads/-bad');
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(10);
  await expect(requests).toHaveBeenCalledTimes(1);
});

itPosix('rejects listings above the output cap before checkout', async () => {
  const blob = Buffer.from(
    git('-C', 'source', 'rev-parse', 'HEAD:file').toString().trim(),
    'hex',
  );
  const parts: Buffer[] = [];
  for (let i = 0; i < 80_000; i++) {
    parts.push(
      Buffer.from(
        `100644 file${String(i).padStart(6, '0')}` + 'x'.repeat(50) + '\0',
      ),
      blob,
    );
  }
  const tree = execFileSync(
    '/usr/bin/git',
    [
      '-C',
      'source',
      'hash-object',
      '-w',
      '--literally',
      '-t',
      'tree',
      '--stdin',
    ],
    { cwd: dir, input: Buffer.concat(parts) },
  )
    .toString()
    .trim();
  const commit = execFileSync(
    '/usr/bin/git',
    [
      '-C',
      'source',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      tree,
      '-m',
      'huge',
    ],
    { cwd: dir },
  )
    .toString()
    .trim();
  git('-C', 'source', 'update-ref', 'refs/heads/develop', commit);
  await expect(run(ctx(), input)).rejects.toThrow('Clone failed');
  expect(progress).toHaveBeenLastCalledWith(75);
  expect(await readdir(root)).toEqual(['.git']);
});
