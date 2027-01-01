/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from '@qwen-code/serve/managed-workspace-activation.js';
import { PersonalWorkerAgent } from './personal-worker-agent.js';

let parent: string;
let root: string;
let agent: PersonalWorkerAgent;

beforeEach(async () => {
  parent = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'pw-env-')),
  );
  root = path.join(parent, 'repo');
  await fs.mkdir(path.join(root, 'sub'), { recursive: true });
  await fs.writeFile(path.join(root, 'sub', 'cwd-marker'), 'ok');
  vi.stubEnv('TMPDIR', parent);
  vi.stubEnv('TEMP', parent);
  vi.stubEnv('TMP', parent);
  vi.stubEnv('HOME', parent);
  vi.stubEnv('USERPROFILE', parent);
  agent = makeAgent([root]);
});

function makeAgent(allowedRoots: string[]) {
  return new PersonalWorkerAgent({
    config: {
      version: 1,
      serverUrl: 'http://127.0.0.1:8780',
      nodeId: 'pw',
      displayName: 'test',
      deviceToken: 'fixture',
      allowShell: true,
      allowedRoots,
    },
    clientVersion: 'test',
  });
}

afterEach(async () => {
  await agent.stop();
  vi.unstubAllEnvs();
  await fs.rm(parent, { recursive: true, force: true });
});

async function homes() {
  return (await fs.readdir(parent)).filter((name) =>
    name.startsWith('qwen-pw-command-'),
  );
}

async function provision(
  external: boolean,
  digest = external
    ? EXTERNAL_SHELL_CAPABILITY_DIGEST
    : MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
) {
  const id = randomUUID();
  const boot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: id,
    runtimeIncarnation: randomUUID(),
    leaseId: randomUUID(),
    provisionRequestId: randomUUID(),
    epoch: 1,
    token: 't'.repeat(43),
    tenantId: 'test',
    workspaceId: 'pw_ws',
    workspaceGeneration: '1',
    storageId: 'pw_ws',
    mountRoot: root,
    capabilityDigest: digest,
    isolationClass: 'session',
  };
  const externalStorage = external
    ? {
        kind: 'external',
        physicalKey: 'pk',
        aliasPath: '/personal/pw_ws',
        mountRoot: '/personal/pw_ws',
        registrationRevision: 1,
      }
    : undefined;
  const request = (kind: string, route: string, body: unknown, epoch = '1') =>
    agent.handleRequest({
      requestId: randomUUID(),
      kind,
      method: 'POST',
      path: route,
      headers: {
        authorization: `Bearer ${boot.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-qwen-managed-lease-id': boot.leaseId,
        'x-qwen-managed-lease-epoch': epoch,
        'x-qwen-personal-runtime-instance': id,
      },
      body: JSON.stringify(body),
    });
  expect(
    (
      await request('PROVISION', '/provision', {
        canonicalRoot: root,
        boot,
        externalStorage,
      })
    ).status,
  ).toBe(200);
  return {
    stop: () => request('STOP', '/stop', { runtimeInstanceId: id }),
    run: (command: string, epoch?: string) =>
      request(
        'RUNTIME_HTTP',
        '/internal/managed-runtime/v3/user-shell',
        {
          protocolVersion: 1,
          sessionId: 'fixture',
          executionId: `cmd-${Date.now()}-${randomUUID()}`,
          cwdRelative: 'sub',
          command,
        },
        epoch,
      ),
  };
}

describe.skipIf(process.platform === 'win32')(
  'Personal Worker user commands',
  () => {
    it.each([true, false])(
      'uses a clean environment and the pinned cwd (externalStorage: %s)',
      async (external) => {
        const runtime = await provision(external);
        const markers = [
          'OPENAI_API_KEY',
          'DASHSCOPE_API_KEY',
          'QWEN_HOME',
          'SSH_AUTH_SOCK',
          'D6_UNRELATED',
          'BASH_ENV',
        ];
        for (const key of markers) vi.stubEnv(key, 'synthetic-marker');
        vi.stubEnv('QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV', 'D6_UNRELATED');
        const reply = await runtime.run(
          [
            'test -f cwd-marker || exit 1',
            ...markers.map((key) => `test -z "\${${key}+x}" || exit 2`),
            'test -d "$HOME" && test "$HOME" = "$USERPROFILE" && test "$HOME" = "$TMPDIR" || exit 3',
            'test ! -e "$HOME/repo" && test ! -e "$HOME/cwd-marker" || exit 4',
            'printf ok',
          ].join('; '),
        );
        expect(reply.status).toBe(200);
        expect(JSON.parse(reply.body!)).toMatchObject({
          exitCode: 0,
          output: 'ok',
        });
        expect(await homes()).toEqual([]);
        expect(
          markers.every((key) => process.env[key] === 'synthetic-marker'),
        ).toBe(true);
      },
    );

    it('keeps simultaneous commands private and drains only the closing runtime', async () => {
      const a = await provision(true);
      const b = await provision(false);
      expect(await homes()).toEqual([]);
      const runA = a.run('touch "$HOME/only-a"; sleep 20');
      const runB = b.run('touch "$HOME/only-b"; sleep 20');
      await vi.waitFor(
        async () => {
          const directories = await homes();
          expect(directories).toHaveLength(2);
          const contents = await Promise.all(
            directories.map(async (dir) => {
              const home = path.join(parent, dir);
              expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
              return fs.readdir(home);
            }),
          );
          expect(contents.sort()).toEqual([['only-a'], ['only-b']]);
        },
        { timeout: 5000 },
      );
      expect((await a.stop()).status).toBe(200);
      await runA;
      const remaining = await homes();
      expect(remaining).toHaveLength(1);
      expect(await fs.readdir(path.join(parent, remaining[0]))).toEqual([
        'only-b',
      ]);
      await agent.stop();
      await runB;
      expect(await homes()).toEqual([]);
    }, 10000);

    it('never recursively cleans a replacement at the command home path', async () => {
      const runtime = await provision(false);
      const running = runtime.run('touch "$HOME/ready"; sleep 20');
      await vi.waitFor(
        async () => {
          const [dir] = await homes();
          expect(dir).toBeDefined();
          await fs.access(path.join(parent, dir, 'ready'));
        },
        { timeout: 5000 },
      );
      const [dir] = await homes();
      const home = path.join(parent, dir);
      await fs.rename(home, path.join(parent, 'moved'));
      await fs.mkdir(home);
      await fs.writeFile(path.join(home, 'keep'), 'fixture');
      await runtime.stop();
      await running;
      expect(await fs.readdir(home)).toEqual(['keep']);
    }, 10000);

    it('cleans a read-only command home while preserving the command result', async () => {
      const runtime = await provision(false);
      const outside = path.join(root, 'sub', 'outside');
      await fs.mkdir(outside);
      await fs.chmod(outside, 0o555);
      const reply = await runtime.run(
        [
          'mkdir "$HOME/cache"',
          'touch "$HOME/cache/file"',
          'ln -s "$PWD/outside" "$HOME/cache/link"',
          'chmod 0555 "$HOME/cache"',
          'touch "$PWD/ran"',
          'printf done',
        ].join(' && '),
      );
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body!)).toMatchObject({
        exitCode: 0,
        output: 'done',
      });
      expect(await fs.readFile(path.join(root, 'sub', 'ran'), 'utf8')).toBe('');
      expect((await fs.stat(outside)).mode & 0o777).toBe(0o555);
      expect(await homes()).toEqual([]);
    });

    it('ignores a vanished unrelated allowed root and refuses a vanished workspace', async () => {
      const other = path.join(parent, 'other-root');
      await fs.mkdir(other);
      await agent.stop();
      agent = makeAgent([root, other]);
      const runtime = await provision(false);
      vi.stubEnv('TMPDIR', other);
      expect((await runtime.run('touch refused')).status).toBe(409);
      vi.stubEnv('TMPDIR', parent);
      expect((await runtime.run('printf ok')).status).toBe(200);
      await fs.rm(other, { recursive: true, force: true });
      const afterRemoval = await runtime.run(
        'touch "$PWD/after-removal" && printf ok',
      );
      expect(afterRemoval.status).toBe(200);
      expect(JSON.parse(afterRemoval.body!)).toMatchObject({
        exitCode: 0,
        output: 'ok',
      });
      expect(
        await fs.readFile(path.join(root, 'sub', 'after-removal'), 'utf8'),
      ).toBe('');
      expect(await homes()).toEqual([]);
      await fs.mkdir(other);
      expect((await runtime.run('printf ok')).status).toBe(200);
      await fs.rm(root, { recursive: true, force: true });
      const vanished = await runtime.run('touch started');
      expect(vanished.status).toBe(409);
      expect(await homes()).toEqual([]);
    });

    it('refuses a workspace after its only allowed root disappears', async () => {
      const link = path.join(parent, 'allowed');
      await fs.symlink(root, link);
      await agent.stop();
      agent = makeAgent([link]);
      const runtime = await provision(true);
      expect((await runtime.run('printf ok')).status).toBe(200);
      await fs.unlink(link);
      expect((await runtime.run('touch started')).status).toBe(409);
      expect(await fs.readdir(path.join(root, 'sub'))).toEqual(['cwd-marker']);
      expect(await homes()).toEqual([]);
    });

    it('refuses an unsafe parent and never retries using the worker environment', async () => {
      const runtime = await provision(false);
      const shared = path.join(parent, 'shared');
      await fs.mkdir(shared);
      await fs.chmod(shared, 0o777);
      vi.stubEnv('TMPDIR', shared);
      const reply = await runtime.run('touch started');
      expect(reply.status).toBe(409);
      expect(JSON.parse(reply.body!)).toEqual({
        code: 'managed_user_shell_unavailable',
      });
      expect(await fs.readdir(shared)).toEqual([]);
      expect(await fs.readdir(path.join(root, 'sub'))).toEqual(['cwd-marker']);
    });

    it('does not use a temporary parent inside an allowed repository, even via a symlink', async () => {
      const runtime = await provision(false);
      const link = path.join(parent, 'link');
      await fs.symlink(root, link);
      vi.stubEnv('TMPDIR', link);
      const reply = await runtime.run('touch started');
      expect(reply.status).toBe(409);
      expect(await fs.readdir(root)).toEqual(['sub']);
      expect(await fs.readdir(path.join(root, 'sub'))).toEqual(['cwd-marker']);
    });
  },
);

it('does not allocate a home for an idle runtime, a stale lease or files-only', async () => {
  const runtime = await provision(false);
  const files = await provision(true, WORKSPACE_CAPABILITY_DIGEST);
  expect((await runtime.run('echo no', '2')).status).toBe(409);
  expect((await files.run('echo no')).status).toBe(404);
  expect(await homes()).toEqual([]);
  await agent.stop();
  expect(await homes()).toEqual([]);
});
