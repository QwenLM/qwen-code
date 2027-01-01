/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  NdJsonInvalidMessageError,
  NdJsonUnexpectedEofError,
} from '@qwen-code/acp-bridge/ndJsonStream';
import {
  applyInheritedEnvProvenanceFromEnv,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/utils/env-provenance.js';
import { expect, it, vi, onTestFinished } from 'vitest';
import { dockerPrArgs, dockerPrChannel } from './github-pr-docker.js';
import { dockerPrIsolation } from './github-pr-isolation.js';
import { installSupportedGitEnv } from './pr-test-git.test-helper.js';

installSupportedGitEnv();

it('builds hardened Docker args and rejects unsafe configuration', async () => {
  const options = {
    image: `sha256:${'a'.repeat(64)}`,
    model: 'fixture-flash',
    workspaceCwd: '/work',
    bundleDir: '/cli',
    snapshotDir: '/snapshot',
    trustedDir: '/trusted',
    proxyDir: '/relay',
    signal: new AbortController().signal,
  };
  const args = dockerPrArgs(options, 1000, 1001, '/work');
  expect(args.slice(0, 3)).toEqual(['create', '--pull=never', '--interactive']);
  for (const flag of [
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=256',
    '--memory=4g',
    '--cpus=2',
    '--tmpfs',
  ])
    expect(args).toContain(flag);
  expect(args[args.indexOf('--user') + 1]).toBe('1000:1001');
  expect(args[args.indexOf('--tmpfs') + 1]).toBe(
    '/tmp:rw,nosuid,nodev,size=1g',
  );
  expect(args[args.indexOf('--workdir') + 1]).toBe('/work');
  expect(args).toContain(options.image);
  expect(args.filter((arg) => arg.startsWith('type=bind,'))).toEqual([
    'type=bind,src=/cli,dst=/cli,readonly',
    'type=bind,src=/snapshot,dst=/work,readonly',
    'type=bind,src=/relay,dst=/relay,readonly',
    'type=bind,src=/trusted,dst=/trusted,readonly',
  ]);
  const toolsAt = args.indexOf('--core-tools');
  expect(args.slice(toolsAt + 1)).toEqual(['read_file', 'grep_search', 'glob']);
  expect(args[args.indexOf('--system-prompt') + 1]).toContain(
    '/trusted/review.diff',
  );
  expect(args[args.indexOf('--system-prompt') + 1]).toContain(
    '/trusted/tree.txt',
  );
  expect(args.join(' ')).not.toContain('verify-pr');
  for (const invalid of [
    { image: 'node:22-bookworm' },
    { snapshotDir: '/tmp/a,b' },
    { proxyDir: '/tmp/a\nb' },
    { workspaceCwd: '/' },
  ]) {
    const merged = { ...options, ...invalid };
    await expect(
      dockerPrChannel(merged)(merged.workspaceCwd, undefined),
    ).rejects.toThrow('Invalid PR container configuration');
  }
});

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'surfaces container stderr when Docker start fails',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-stderr-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then printf '%b' '\\033[31mFORGED\\033[0m\\n2026-12-31T00:00:00Z forged review line\\n' >&2; exit 2; fi
if [ "$1" = rm ]; then exit 0; fi
exit 1
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
    const channel = await dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    })('/work', undefined);
    await expect(channel.exited).resolves.toMatchObject({ exitCode: 2 });
    await vi.waitFor(() => expect(stderr).toHaveBeenCalled());
    const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(output).toContain('qwen serve: PR container');
    expect(output).toContain('FORGED');
    expect(output).toContain('\\u001b');
    expect(output).toContain('\\u000a');
    expect(output).not.toContain('\x1b');
    expect(output.split('\n').filter(Boolean)).toHaveLength(1);
    await channel.kill().catch(() => {});
  },
  15000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'aborts a stuck Docker create when the lease signal aborts',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-abort-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then exec sleep 5; fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const factory = dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: controller.signal,
    });
    try {
      await expect(factory('/work', undefined)).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  },
  10000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'scrubs file-sourced Docker client environment keys by provenance',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-env-'));
    onTestFinished(async () => {
      resetEnvironmentTrackingForTesting();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    const envLog = join(root, 'docker-env.log');
    const argvLog = join(root, 'docker-argv.log');
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
printf '%s\\n' "\${DOCKER_HOST-<unset>}" >> '${envLog}'
if [ "$1" = create ]; then printf '%s\\n' "$*" >> '${argvLog}'; printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then exec sleep 0.2; fi
if [ "$1" = rm ]; then exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const options = {
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    };
    applyInheritedEnvProvenanceFromEnv({
      [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
        dotEnv: ['DOCKER_HOST'],
        settingsEnv: [],
        workspace: [],
      }),
    });
    vi.stubEnv('DOCKER_HOST', 'tcp://repo-chosen.invalid:2375');
    const fileChannel = await dockerPrChannel(options)('/work', undefined);
    await fileChannel.exited;
    await fileChannel.kill();
    const createArgs = (await readFile(argvLog, 'utf8')).trim();
    expect(createArgs).toContain('--pull=never');
    expect(createArgs).toContain('--network=none');
    expect(createArgs).toContain('--read-only');
    expect(createArgs).toContain('--cap-drop=ALL');
    const scrubbed = (await readFile(envLog, 'utf8')).trim().split('\n');
    expect(scrubbed.length).toBeGreaterThanOrEqual(3);
    expect(scrubbed.every((line) => line === '<unset>')).toBe(true);

    resetEnvironmentTrackingForTesting();
    vi.stubEnv('DOCKER_HOST', 'tcp://operator-chosen.invalid:2375');
    await writeFile(envLog, '');
    const operatorChannel = await dockerPrChannel(options)('/work', undefined);
    await operatorChannel.exited;
    await operatorChannel.kill();
    const observedOperator = (await readFile(envLog, 'utf8'))
      .trim()
      .split('\n');
    expect(observedOperator.length).toBeGreaterThanOrEqual(3);
    expect(
      observedOperator.every(
        (line) => line === 'tcp://operator-chosen.invalid:2375',
      ),
    ).toBe(true);
  },
  15000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'retries container removal after a rejected kill',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-retry-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    const countFile = join(root, 'rm-count');
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then exec sleep 0.3; fi
if [ "$1" = rm ]; then
  count=0
  [ -f '${countFile}' ] && count=$(cat '${countFile}')
  count=$((count + 1))
  printf '%s\\n' "$count" > '${countFile}'
  [ "$count" -eq 1 ] && exit 1
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const channel = await dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    })('/work', undefined);
    await expect(channel.kill()).rejects.toThrow();
    await expect(channel.kill()).resolves.toBeUndefined();
    expect(
      Number((await readFile(countFile, 'utf8')).trim()),
    ).toBeGreaterThanOrEqual(2);
    await channel.exited;
  },
  10000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'rejects invalid inbound NDJSON parameters',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-invalid-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then
  printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{"garbage":true}}'
  exec sleep 0.3
fi
if [ "$1" = rm ]; then exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const channel = await dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    })('/work', undefined);
    const reader = channel.stream.readable.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    await expect(channel.transportFailed).resolves.toBeInstanceOf(
      NdJsonInvalidMessageError,
    );
    await channel.exited;
    await channel.kill();
  },
  10000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'treats a clean container EOF as a transport failure and removes the container',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-eof-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    const stopFile = join(root, 'stop');
    const rmLog = join(root, 'rm.log');
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then
  exec 1>&-
  i=0
  while [ ! -f '${stopFile}' ] && [ "$i" -lt 100 ]; do i=$((i + 1)); sleep 0.02; done
  exit 0
fi
if [ "$1" = rm ]; then printf 'rm\\n' >> '${rmLog}'; : > '${stopFile}'; exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const channel = await dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    })('/work', undefined);
    try {
      const reader = channel.stream.readable.getReader();
      await expect(reader.read()).resolves.toMatchObject({ done: true });
      await expect(channel.transportFailed).resolves.toBeInstanceOf(
        NdJsonUnexpectedEofError,
      );
      await vi.waitFor(
        async () => {
          await expect(readFile(rmLog, 'utf8')).resolves.toContain('rm');
        },
        { timeout: 300, interval: 20 },
      );
    } finally {
      await channel.kill().catch(() => {});
      await channel.exited;
    }
  },
  10000,
);

it.skipIf(
  process.platform === 'win32' || !process.getuid?.() || process.getuid() === 0,
)(
  'does not report a transport failure for an orderly teardown',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-teardown-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const id = 'a'.repeat(64);
    const stopFile = join(root, 'stop');
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
if [ "$1" = create ]; then printf '%s\\n' '${id}'; exit 0; fi
if [ "$1" = start ]; then
  printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"x"}'
  i=0
  while [ ! -f '${stopFile}' ] && [ "$i" -lt 100 ]; do i=$((i + 1)); sleep 0.02; done
  exit 0
fi
if [ "$1" = rm ]; then : > '${stopFile}'; exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const snapshot = join(root, 'snapshot');
    const trusted = join(root, 'trusted');
    const proxy = join(root, 'relay');
    for (const path of [snapshot, trusted, proxy]) await mkdir(path);
    const channel = await dockerPrChannel({
      image: `sha256:${'b'.repeat(64)}`,
      model: 'flash',
      workspaceCwd: '/work',
      bundleDir: root,
      snapshotDir: snapshot,
      trustedDir: trusted,
      proxyDir: proxy,
      signal: new AbortController().signal,
    })('/work', undefined);
    try {
      const reader = channel.stream.readable.getReader();
      await expect(reader.read()).resolves.toMatchObject({ done: false });
      await channel.kill();
      await expect(channel.exited).resolves.toMatchObject({ exitCode: 0 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const resolved = await Promise.race([
        channel.transportFailed!.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
      ]);
      expect(resolved).toBe(false);
    } finally {
      await channel.kill().catch(() => {});
      await channel.exited;
    }
  },
  10000,
);

it.skipIf(!process.env['PR_DOCKER_TEST_IMAGE']).each([16, 1])(
  'runs private Docker ACP through Flash with a %i request budget',
  async (maxRequests) => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const repository = 'example.invalid/team/repo';
    await writeFile(
      join(root, '.gitconfig'),
      `[url "file://${root}"]\n insteadOf = https://${repository}.git\n`,
    );
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { cwd: root, encoding: 'utf8' },
      ).trim();
    git('init', '--template=', '-q', '-b', 'release/1');
    await writeFile(join(root, 'a'), 'old\n');
    git('add', 'a');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    await writeFile(join(root, 'target-only'), 'unrelated');
    git('add', 'target-only');
    git('commit', '-qm', 'advance target');
    const baseRefOid = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'change', baseSha);
    const marker = randomUUID();
    await writeFile(join(root, 'a'), 'new\n');
    await writeFile(join(root, 'source'), marker);
    git('add', 'a', 'source');
    git('commit', '-qm', 'change');
    const headSha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/pull/42/head', headSha);
    const model = 'fixture-flash';
    const modelServiceId = `${model}(openai)`;
    const reads = ['/trusted/review.diff', '/work/source'];
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        const read = reads.shift();
        const delta = read
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `read_${reads.length}`,
                  type: 'function',
                  function: {
                    name: 'read_file',
                    arguments: JSON.stringify({ file_path: read }),
                  },
                },
              ],
            }
          : { role: 'assistant', content: 'not a report' };
        const chunk = {
          id: 'one',
          object: 'chat.completion.chunk',
          model,
          created: 1,
          choices: [
            { index: 0, delta, finish_reason: read ? 'tool_calls' : 'stop' },
          ],
        };
        return new Response(
          `data: ${JSON.stringify(chunk)}\n\ndata: {"choices":[],"usage":{"prompt_tokens":6,"completion_tokens":4,"total_tokens":10}}\n\ndata: [DONE]\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      });
    const verifyAction = vi.fn(
      async (_request: {
        review: { patch: string; report: string; patchSha256: string };
      }) => {
        throw new Error('invalid report');
      },
    );
    const isolation = dockerPrIsolation({
      image: process.env['PR_DOCKER_TEST_IMAGE']!,
      bundleDir: process.env['PR_DOCKER_TEST_BUNDLE'] ?? resolve('../../dist'),
      usageDir: join(root, 'usage'),
      maxRequests,
      maxTokens: 160,
      flashCatalog: new Map([
        [
          modelServiceId,
          {
            model,
            upstream: new URL('https://example.invalid/v1'),
            apiKey: 'fixture',
          },
        ],
      ]),
      budgetError: (code) => new Error(code),
      readRevision: async () => ({
        state: 'open',
        headSha,
        baseRefName: 'release/1',
        baseRefOid,
      }),
      verifyAction,
    });
    const sessionId = randomUUID();
    const workspaceCwd = '/work';
    const signal = AbortSignal.timeout(75000);
    const lease = await isolation.prepareIsolation(
      { workspaceCwd },
      {
        repository,
        headSha,
        prNumber: 42,
        action: 'review',
        modelServiceId,
        sessionId,
        publish: false,
      },
      signal,
    );
    try {
      const child = await lease.bridge.spawnOrAttach({
        startupConfig: { modelServiceId },
        sessionScope: 'thread',
        workspaceCwd,
        sessionId,
        sourceType: 'github_pr_task',
        sourceId: randomUUID(),
        automaticMemory: 'off',
      });
      expect(child.modelApplied).toBe(true);
      expect(child.startupConfigApplied?.modelServiceId).toBe(modelServiceId);
      const result = lease.bridge.sendPrompt(
        sessionId,
        {
          sessionId,
          _meta: { 'qwen.daemon.followupSuggestionCount': 0 },
          prompt: [{ type: 'text', text: lease.reviewInstructions }],
        },
        signal,
        { promptId: randomUUID() },
      );
      if (maxRequests === 1) {
        await expect(result).rejects.toThrow();
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(lease.isCurrent()).toBe(false);
        await expect(lease.confirmCompletion('bad')).rejects.toThrow(
          'request_budget_exceeded',
        );
        return;
      }
      expect((await result).stopReason).toBe('end_turn');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(upstream).toHaveBeenCalledTimes(3);
      const bodies = upstream.mock.calls.map(([, init]) =>
        JSON.parse(String(init?.body)),
      );
      expect(Buffer.byteLength(JSON.stringify(bodies[0]))).toBeLessThan(
        16 * 1024,
      );
      expect(JSON.stringify(bodies[0])).toContain('offline PR reviewer');
      for (const request of bodies) {
        expect(request.model).toBe(model);
        expect(request.max_tokens).toBe(4096);
        expect(
          request.tools
            .map((t: { function: { name: string } }) => t.function.name)
            .sort(),
        ).toEqual(['glob', 'grep_search', 'read_file']);
      }
      const tools = bodies[2].messages.filter(
        (message: { role: string }) => message.role === 'tool',
      );
      expect(tools).toHaveLength(2);
      expect(JSON.stringify(tools[0])).toContain('diff --git a/a b/a');
      expect(JSON.stringify(tools[0])).not.toContain('target-only');
      expect(JSON.stringify(tools[1])).toContain(marker);
      await expect(lease.confirmCompletion()).rejects.toThrow(
        'Incomplete PR review',
      );
      expect(verifyAction).not.toHaveBeenCalled();
      await expect(lease.confirmCompletion('not a report')).rejects.toThrow(
        'invalid report',
      );
      expect(verifyAction).toHaveBeenCalledWith(
        expect.objectContaining({
          headSha,
          baseSha,
          review: {
            patch: expect.stringContaining('+new'),
            report: 'not a report',
            patchSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        }),
      );
      const request = verifyAction.mock.calls[0]![0];
      expect(request.review.patchSha256).toBe(
        createHash('sha256').update(request.review.patch).digest('hex'),
      );
    } finally {
      if (maxRequests === 1)
        await expect(lease.dispose()).rejects.toThrow(
          'request_budget_exceeded',
        );
      else await lease.dispose();
      expect(lease.isCurrent()).toBe(false);
    }
  },
  90000,
);
