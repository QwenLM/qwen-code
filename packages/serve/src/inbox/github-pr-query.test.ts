/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdtemp,
  rename,
  symlink,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { createPrQuery } from './github-pr-query.js';

it('limits tasks and checked receipts to the current trusted generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-query-'));
  try {
    const workspaceId = 'ws';
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const entry = {
      workspaceId,
      workspaceCwd: '/work',
      state: 'active',
      current: {
        generationId: 1,
        policyRevision: 'boot',
        guard: { closed: false },
        runtime: {
          workspaceId,
          workspaceCwd: '/work',
          trusted: true,
          bridge: {},
        },
      },
    };
    const payload = {
      repository: 'github.com/org/repo',
      prNumber: 12,
      action: 'review' as const,
      headSha: 'a'.repeat(40),
      workspaceId,
      deliveryId: 'private',
    };
    const task = {
      kind: 'pr_push' as const,
      taskKey: 'private',
      taskId,
      sessionId,
      modelServiceId: 'flash',
      payload,
      state: 'succeeded' as const,
    };
    let target = workspaceId;
    const query = createPrQuery(
      { getEntryByWorkspaceId: () => entry } as unknown as Parameters<
        typeof createPrQuery
      >[0],
      {
        snapshot: () => ({ tasks: [task], stopped: false }),
        workspaceFor: () => target,
      },
      dir,
      dir,
    );
    const request = {
      inputTokens: 4,
      outputTokens: 0,
      cachedTokens: null,
      totalTokens: 4,
    };
    const summary = { ...request, requests: 1, unknownRequests: 0 };
    const file = join(dir, sessionId + '.jsonl');
    await writeFile(
      file,
      JSON.stringify({
        request: { ...request, secret: 'hidden' },
        usage: summary,
      }) + '\n',
      { mode: 0o600 },
    );
    expect(await query.usage(workspaceId, taskId)).toEqual({
      summary,
      requests: [request],
    });
    expect(await query.usage('wrong', taskId)).toBeUndefined();
    expect(await query.usage(workspaceId, 'other')).toBeUndefined();
    const same = query.usage(workspaceId, taskId);
    entry.current = { ...entry.current, policyRevision: 'advanced' };
    expect(await same).toMatchObject({ summary });
    const reading = query.usage(workspaceId, taskId);
    entry.current = { ...entry.current, generationId: 2 };
    expect(await reading).toBeUndefined();
    await writeFile(file, 'partial');
    expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    Object.assign(task, { state: 'failed', failureCode: 'invalid_report' });
    expect(query.list(workspaceId)?.[0]?.failureCode).toBe('invalid_report');
    Object.assign(task, { state: 'succeeded' });
    expect(query.list(workspaceId)?.[0]?.failureCode).toBeUndefined();
    expect(query.list('wrong')).toBeUndefined();
    expect(JSON.stringify(query.list(workspaceId))).not.toContain('private');
    target = 'other';
    expect(query.list(workspaceId)).toEqual([]);
    target = workspaceId;
    entry.current.runtime.trusted = false;
    expect(query.list(workspaceId)).toBeUndefined();
    entry.current.runtime.trusted = true;
    const receipt = {
      ...payload,
      sessionId,
      modelServiceId: 'flash',
      checked: true,
      baseSha: 'b'.repeat(40),
      report: 'ok',
      reportSha256: createHash('sha256').update('ok').digest('hex'),
    };
    const path = join(dir, sessionId + '.json');
    await writeFile(path, JSON.stringify(receipt), { mode: 0o600 });
    expect(await query.report(workspaceId, taskId)).toBe('ok');
    const refreshed = query.report(workspaceId, taskId);
    entry.current = { ...entry.current, policyRevision: 'latest' };
    expect(await refreshed).toBe('ok');
    for (const change of [
      { generationId: 3 },
      { guard: { closed: false } },
      { runtime: { ...entry.current.runtime } },
    ]) {
      const pending = query.report(workspaceId, taskId);
      entry.current = { ...entry.current, ...change };
      expect(await pending).toBeUndefined();
    }
    const pending = query.report(workspaceId, taskId);
    entry.current.runtime.bridge = {};
    expect(await pending).toBeUndefined();
    await writeFile(path, JSON.stringify({ ...receipt, report: 'changed' }));
    expect(await query.report(workspaceId, taskId)).toBeUndefined();
    if (process.platform !== 'win32') {
      await writeFile(path, JSON.stringify(receipt));
      await writeFile(
        file,
        JSON.stringify({
          request,
          usage: summary,
          maxRequests: 2,
          maxTokens: 10,
          elapsedMs: 8,
        }) + '\n',
      );
      expect(await query.usage(workspaceId, taskId)).toMatchObject({
        maxRequests: 2,
        maxTokens: 10,
        elapsedMs: 8,
      });
      for (const name of [path, file]) await chmod(name, 0o644);
      expect(await query.report(workspaceId, taskId)).toBeUndefined();
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
      for (const name of [path, file]) {
        await chmod(name, 0o600);
        await rename(name, name + '.real');
        await symlink(name + '.real', name);
      }
      expect(await query.report(workspaceId, taskId)).toBeUndefined();
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    }
    entry.current.guard.closed = true;
    expect(query.list(workspaceId)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
