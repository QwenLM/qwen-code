/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  readPrOperator,
  readPrState,
  readPrWebhookSecret,
  saveReviewReceipt,
  startPrDaemon,
} from './github-pr-daemon.js';

const gh = vi.hoisted(() => vi.fn<() => object>());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    command: string,
    args: string[],
    opts: { cwd: string },
    cb: (e: null, value: { stdout: string }) => void,
  ) => {
    expect(command).toBe('gh');
    expect(args).toEqual([
      'pr',
      'view',
      url,
      '--json',
      'number,url,state,headRefOid,baseRefName,baseRefOid',
    ]);
    expect(opts.cwd).toBe(home);
    cb(null, { stdout: JSON.stringify(gh()) });
  },
}));
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pr-daemon-'));
  gh.mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});
const operator = {
  secret: randomUUID(),
  image: `sha256:${'a'.repeat(64)}`,
  bundleDir: '/bundle',
  flashCatalog: {},
};
const repository = 'github.com/team/repo';
const url = `https://${repository}/pull/42`;
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const identity = { host: 'github.com', repo: 'team/repo', number: 42 };
const target = { baseRefName: 'release/1', baseRefOid: 'c'.repeat(40) };
const open = { number: 42, url, state: 'OPEN', headRefOid: headSha, ...target };
const settings = {
  enabled: true,
  actions: { review: { enabled: true, modelServiceId: 'flash' } },
  repositories: { [repository]: 'ws' },
};

it.skipIf(process.platform === 'win32')(
  'validates operator permissions, limits and symlinks',
  async () => {
    const file = join(home, 'github-pr-operator.json');
    async function load(values: object) {
      await writeFile(file, JSON.stringify({ ...operator, ...values }), {
        mode: 0o600,
      });
      return readPrOperator(home);
    }
    expect(await load({})).toMatchObject({
      maxRequests: 32,
      maxTokens: 500000,
    });
    for (const invalid of [
      { maxRequests: 0 },
      { maxTokens: 1.5 },
      { maxTokens: 1e20 },
      { secret: 'short' },
      { image: 'node:latest' },
    ])
      await expect(load(invalid)).rejects.toThrow('Invalid private');
    expect(await load({ maxRequests: 2, maxTokens: 100 })).toMatchObject({
      maxRequests: 2,
      maxTokens: 100,
    });
    await chmod(file, 0o640);
    await expect(readPrOperator(home)).rejects.toThrow('Invalid private');
    await rm(file);
    const target = join(home, 'other');
    await writeFile(target, JSON.stringify(operator), { mode: 0o600 });
    await symlink(target, file);
    await expect(readPrOperator(home)).rejects.toThrow();
  },
);

it('refuses verify-pr before operator file access and leaves disabled settings inert', async () => {
  const registry = { getEntryByWorkspaceId: vi.fn() };
  const env = { QWEN_HOME: home };
  await expect(startPrDaemon({}, registry, env)).resolves.toBeUndefined();
  await expect(
    startPrDaemon(
      {
        githubPrTasks: {
          ...settings,
          actions: { ...settings.actions, 'verify-pr': { enabled: true } },
        },
      },
      registry,
      env,
    ),
  ).rejects.toThrow('verify-pr');
  expect(registry.getEntryByWorkspaceId).not.toHaveBeenCalled();
  expect(await readdir(home)).toEqual([]);
});

it('rejects unsupported hosts and mismatched gh identities', async () => {
  const read = (host: string) =>
    readPrState({ ...identity, host }, new AbortController().signal, {
      QWEN_HOME: home,
    });
  await expect(read('example.org')).rejects.toThrow('Invalid PR identity');
  expect(gh).not.toHaveBeenCalled();
  gh.mockReturnValueOnce({ ...open, number: 3 })
    .mockReturnValueOnce({ ...open, url: url + '0' })
    .mockReturnValueOnce({ ...open, state: 'MERGED' });
  await expect(read(identity.host)).rejects.toThrow('identity mismatch');
  await expect(read(identity.host)).rejects.toThrow('identity mismatch');
  await expect(read(identity.host)).resolves.toEqual({
    state: 'merged',
    headSha,
    ...target,
  });
});

it('rejects missing or unsafe gh revisions', async () => {
  for (const invalid of [
    { baseRefName: undefined },
    { baseRefOid: '0'.repeat(40) },
    { headRefOid: 'abc' },
    { baseRefOid: 'a'.repeat(39) },
    ...[
      '-option',
      'a:b',
      'a..b',
      'refs/heads/main',
      'a/.hidden',
      'a.lock/b',
      'a\nb',
      'a*',
    ].map((baseRefName) => ({ baseRefName })),
  ]) {
    gh.mockReturnValueOnce({ ...open, ...invalid });
    await expect(
      readPrState(identity, new AbortController().signal, { QWEN_HOME: home }),
    ).rejects.toThrow();
  }
});

it('writes only checked, current, owned proof, preserving bytes and refusing overwrite', async () => {
  const id = randomUUID();
  const report =
    JSON.stringify({
      headSha,
      baseSha,
      summary: 'ok',
      verdict: 'clean',
      findings: [],
    }) + '\n';
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+ok';
  const run = {
    repository,
    prNumber: 42,
    headSha,
    baseSha,
    ...target,
    modelServiceId: 'flash',
    sessionId: id,
    action: 'review',
    publish: false,
  } as const;
  const read = vi
    .fn()
    .mockResolvedValueOnce({ state: 'closed', headSha, ...target })
    .mockResolvedValueOnce({ state: 'open', headSha: baseSha, ...target })
    .mockResolvedValueOnce({
      state: 'open',
      headSha,
      ...target,
      baseRefName: 'main',
    })
    .mockResolvedValueOnce({
      state: 'open',
      headSha,
      ...target,
      baseRefOid: baseSha,
    })
    .mockResolvedValue({ state: 'open', headSha, ...target });
  const owns = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const dir = join(home, 'reports');
  const verify = (text = report) =>
    saveReviewReceipt(
      { ...run, review: { report: text, patch } },
      read,
      new AbortController().signal,
      dir,
      owns,
    );
  for (const text of [
    '',
    'end_turn',
    report + report,
    report.replace(headSha, baseSha),
    report.replace(baseSha, target.baseRefOid),
  ])
    await expect(verify(text)).rejects.toMatchObject({
      code: 'invalid_report',
    });
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) await expect(verify()).rejects.toThrow('Stale');
  await expect(verify()).rejects.toThrow('no longer current');
  expect(await readdir(dir)).toEqual([]);
  await verify();
  expect(read).toHaveBeenCalledWith(identity);
  expect(owns).toHaveBeenCalledWith(id);
  const path = join(dir, `${id}.json`);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    repository,
    prNumber: 42,
    sessionId: id,
    modelServiceId: 'flash',
    action: 'review',
    headSha,
    baseSha,
    ...target,
    patchSha256: createHash('sha256').update(patch).digest('hex'),
    checked: true,
    report,
    reportSha256: createHash('sha256').update(report).digest('hex'),
  });
  if (process.platform !== 'win32')
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  await expect(verify()).rejects.toMatchObject({ code: 'EEXIST' });
});

it.skipIf(process.platform === 'win32')(
  'loads the private operator, reconciles delivery and releases the timer on drain',
  async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timers = vi.getTimerCount();
    await writeFile(
      join(home, 'github-pr-operator.json'),
      JSON.stringify(operator),
      { mode: 0o600 },
    );
    await expect(
      readPrWebhookSecret({ githubPrTasks: settings }, { QWEN_HOME: home }),
    ).resolves.toBe(operator.secret);
    const service = await startPrDaemon(
      { githubPrTasks: settings },
      { getEntryByWorkspaceId: vi.fn() },
      { QWEN_HOME: home },
    );
    const event = {
      kind: 'pr_push',
      repository,
      prNumber: 42,
      headSha,
      deliveryId: randomUUID(),
    } as const;
    try {
      expect(service?.secret).toBe(operator.secret);
      expect(vi.getTimerCount()).toBe(timers + 1);
      gh.mockReturnValue({ ...open, state: 'CLOSED' });
      await expect(service!.webhook(event)).resolves.toBe(true);
      const ledger = JSON.parse(
        await readFile(join(home, 'github-pr-tasks.json'), 'utf8'),
      );
      expect(ledger.closed).toEqual([
        { key: `${repository}#42`, reason: 'closed' },
      ]);
      expect(ledger.tasks).toEqual([]);
    } finally {
      await service?.dispose();
    }
    expect(vi.getTimerCount()).toBe(timers);
    await expect(service!.webhook(event)).rejects.toThrow('stopped');
    expect(gh).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === 'win32')(
  'exposes scoped query tasks, receipts, and usage for recovered private files',
  async () => {
    await writeFile(
      join(home, 'github-pr-operator.json'),
      JSON.stringify(operator),
      { mode: 0o600 },
    );
    const sessionId = randomUUID();
    const taskId = randomUUID();
    const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+ok';
    const report =
      JSON.stringify({
        headSha,
        baseSha,
        summary: 'ok',
        verdict: 'clean',
        findings: [],
      }) + '\n';
    await saveReviewReceipt(
      {
        repository,
        prNumber: 42,
        headSha,
        baseSha,
        ...target,
        modelServiceId: 'flash',
        sessionId,
        action: 'review',
        publish: false,
        review: { report, patch },
      },
      async () => ({ state: 'open' as const, headSha, ...target }),
      new AbortController().signal,
      join(home, 'github-pr-reports'),
      () => true,
    );
    const tokens = {
      inputTokens: 4,
      outputTokens: 0,
      cachedTokens: null,
      totalTokens: 4,
    };
    const usage = { ...tokens, requests: 1, unknownRequests: 0 };
    await mkdir(join(home, 'github-pr-usage'), { mode: 0o700 });
    await writeFile(
      join(home, 'github-pr-usage', `${sessionId}.jsonl`),
      JSON.stringify({ request: tokens, usage }) + '\n',
      { mode: 0o600 },
    );
    const payload = {
      repository,
      prNumber: 42,
      action: 'review',
      headSha,
      deliveryId: randomUUID(),
      workspaceId: 'ws',
    };
    await writeFile(
      join(home, 'github-pr-tasks.json'),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            kind: 'pr_push',
            payload,
            taskKey: `${repository}#42:review`,
            taskId,
            modelServiceId: 'flash',
            sessionId,
            state: 'succeeded',
          },
        ],
        closed: [],
        deliveries: [],
      }),
      { mode: 0o600 },
    );
    const runtime = {
      workspaceId: 'ws',
      workspaceCwd: '/work',
      trusted: true,
      bridge: {},
    };
    const entry = {
      workspaceId: 'ws',
      workspaceCwd: '/work',
      internal: false,
      state: 'active',
      current: {
        generationId: 1,
        policyRevision: 'boot',
        guard: { closed: false },
        runtime,
      },
    };
    const registry = {
      getEntryByWorkspaceId: (id: string) => (id === 'ws' ? entry : undefined),
    } as unknown as Parameters<typeof startPrDaemon>[1];
    const service = await startPrDaemon({ githubPrTasks: settings }, registry, {
      QWEN_HOME: home,
    });
    expect(service).toBeDefined();
    try {
      expect(service!.query.list('ws')).toEqual([
        expect.objectContaining({
          taskId,
          repository,
          prNumber: 42,
          headSha,
          action: 'review',
          workspaceId: 'ws',
          modelServiceId: 'flash',
          state: 'succeeded',
          sessionId,
        }),
      ]);
      expect(service!.query.list('other')).toBeUndefined();
      expect(await service!.query.report('ws', taskId)).toBe(report);
      expect(await service!.query.report('other', taskId)).toBeUndefined();
      expect(await service!.query.usage('ws', taskId)).toEqual({
        summary: usage,
        requests: [tokens],
      });
    } finally {
      await service?.dispose();
    }
  },
);
