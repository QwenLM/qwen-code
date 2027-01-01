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
  const root = await mkdtemp(join(tmpdir(), 'inbox-query-'));
  const reports = join(root, 'reports');
  const usageDir = join(root, 'usage');
  try {
    await mkdir(reports, { mode: 0o700 });
    await mkdir(usageDir, { mode: 0o700 });
    const workspaceId = 'ws';
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const entry = {
      workspaceId,
      workspaceCwd: '/work',
      internal: false,
      state: 'active' as 'active' | 'draining',
      current: {
        generationId: 1,
        policyRevision: 'boot',
        guard: { closed: false },
        runtime: {
          workspaceId,
          workspaceCwd: '/work',
          trusted: true,
          provenance: undefined as string | undefined,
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
    let stopped = false;
    const query = createPrQuery(
      { getEntryByWorkspaceId: () => entry } as unknown as Parameters<
        typeof createPrQuery
      >[0],
      {
        snapshot: () => ({ tasks: [task], stopped }),
        workspaceFor: () => target,
      },
      reports,
      usageDir,
    );
    const request = {
      inputTokens: 4,
      outputTokens: 0,
      cachedTokens: null,
      totalTokens: 4,
    };
    const summary = { ...request, requests: 1, unknownRequests: 0 };
    const usageFile = join(usageDir, sessionId + '.jsonl');
    await writeFile(
      usageFile,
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
    stopped = true;
    expect(query.list(workspaceId)).toBeUndefined();
    expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    stopped = false;
    const same = query.usage(workspaceId, taskId);
    entry.current = { ...entry.current, policyRevision: 'advanced' };
    expect(await same).toMatchObject({ summary });
    const reading = query.usage(workspaceId, taskId);
    entry.current = { ...entry.current, generationId: 2 };
    expect(await reading).toBeUndefined();
    await writeFile(usageFile, 'partial');
    expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    Object.assign(task, { state: 'failed', failureCode: 'invalid_report' });
    expect(query.list(workspaceId)?.[0]?.failureCode).toBe('invalid_report');
    Object.assign(task, { state: 'succeeded' });
    expect(query.list(workspaceId)?.[0]?.failureCode).toBeUndefined();
    expect(query.list('wrong')).toBeUndefined();
    for (const change of [
      () => {
        entry.internal = true;
      },
      () => {
        entry.state = 'draining';
      },
      () => {
        entry.current.runtime.workspaceId = 'other';
      },
      () => {
        entry.current.runtime.workspaceCwd = '/elsewhere';
      },
      () => {
        entry.current.runtime.provenance = 'managed-scratch';
      },
      () => {
        entry.current.runtime.trusted = false;
      },
      () => {
        entry.current.guard.closed = true;
      },
      () => {
        Object.assign(entry.current.runtime, {
          routeFileSystemFactory: {
            sshWorkspace: { host: 'remote', directory: '/' },
          },
        });
      },
    ]) {
      change();
      expect(query.list(workspaceId)).toBeUndefined();
      entry.internal = false;
      entry.state = 'active';
      entry.current.runtime.workspaceId = workspaceId;
      entry.current.runtime.workspaceCwd = '/work';
      entry.current.runtime.provenance = undefined;
      entry.current.runtime.trusted = true;
      entry.current.guard.closed = false;
      Reflect.deleteProperty(entry.current.runtime, 'routeFileSystemFactory');
    }
    expect(JSON.stringify(query.list(workspaceId))).not.toContain('private');
    target = 'other';
    expect(query.list(workspaceId)).toEqual([]);
    target = workspaceId;
    const receipt = {
      ...payload,
      sessionId,
      modelServiceId: 'flash',
      checked: true,
      baseSha: 'b'.repeat(40),
      report: 'ok',
      reportSha256: createHash('sha256').update('ok').digest('hex'),
    };
    const reportFile = join(reports, sessionId + '.json');
    await writeFile(reportFile, JSON.stringify(receipt), { mode: 0o600 });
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
    Object.assign(task, { state: 'failed', failureCode: 'invalid_report' });
    expect(await query.report(workspaceId, taskId)).toBeUndefined();
    Object.assign(task, { state: 'succeeded' });
    await writeFile(
      reportFile,
      JSON.stringify({ ...receipt, report: 'changed' }),
    );
    expect(await query.report(workspaceId, taskId)).toBeUndefined();
    if (process.platform !== 'win32') {
      await writeFile(reportFile, JSON.stringify(receipt));
      await writeFile(
        usageFile,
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
      Object.assign(entry.current.runtime, {
        routeFileSystemFactory: {
          sshWorkspace: { host: 'remote', directory: '/' },
        },
      });
      expect(query.list(workspaceId)).toBeUndefined();
      expect(await query.report(workspaceId, taskId)).toBeUndefined();
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
      Reflect.deleteProperty(entry.current.runtime, 'routeFileSystemFactory');
      for (const name of [reportFile, usageFile]) await chmod(name, 0o644);
      expect(await query.report(workspaceId, taskId)).toBeUndefined();
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
      for (const name of [reportFile, usageFile]) {
        await chmod(name, 0o600);
        await rename(name, name + '.real');
        await symlink(name + '.real', name);
      }
      expect(await query.report(workspaceId, taskId)).toBeUndefined();
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rechecks the task state after reading a private report', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inbox-query-'));
  try {
    const reports = join(root, 'reports');
    await mkdir(reports, { mode: 0o700 });
    const workspaceId = 'ws';
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const entry = {
      workspaceId,
      workspaceCwd: '/work',
      internal: false,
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
    const task = {
      kind: 'pr_push' as const,
      taskKey: 'private',
      taskId,
      sessionId,
      modelServiceId: 'flash',
      payload: {
        repository: 'github.com/org/repo',
        prNumber: 12,
        action: 'review' as const,
        headSha: 'a'.repeat(40),
        workspaceId,
        deliveryId: 'private',
      },
      state: 'succeeded' as const,
    };
    const receipt = {
      ...task.payload,
      sessionId,
      modelServiceId: 'flash',
      checked: true,
      baseSha: 'b'.repeat(40),
      report: 'ok',
      reportSha256: createHash('sha256').update('ok').digest('hex'),
    };
    await writeFile(
      join(reports, sessionId + '.json'),
      JSON.stringify(receipt),
      {
        mode: 0o600,
      },
    );
    let calls = 0;
    const query = createPrQuery(
      { getEntryByWorkspaceId: () => entry } as unknown as Parameters<
        typeof createPrQuery
      >[0],
      {
        snapshot: () => {
          calls += 1;
          return {
            tasks: [
              calls === 1
                ? { ...task, state: 'failed' as const }
                : { ...task, state: 'succeeded' as const },
            ],
            stopped: false,
          };
        },
        workspaceFor: () => workspaceId,
      },
      reports,
      join(root, 'usage'),
    );
    expect(await query.report(workspaceId, taskId)).toBeUndefined();
    expect(calls).toBe(1);
    calls = 0;
    const refreshed = createPrQuery(
      { getEntryByWorkspaceId: () => entry } as unknown as Parameters<
        typeof createPrQuery
      >[0],
      {
        snapshot: () => {
          calls += 1;
          return {
            tasks: [
              calls === 1
                ? { ...task, state: 'succeeded' as const }
                : { ...task, state: 'failed' as const },
            ],
            stopped: false,
          };
        },
        workspaceFor: () => workspaceId,
      },
      reports,
      join(root, 'usage'),
    );
    expect(await refreshed.report(workspaceId, taskId)).toBeUndefined();
    expect(calls).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reads private files on win32 despite synthesized permissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inbox-query-'));
  try {
    const reports = join(root, 'reports');
    const usageDir = join(root, 'usage');
    await mkdir(reports, { mode: 0o700 });
    await mkdir(usageDir, { mode: 0o700 });
    const workspaceId = 'ws';
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const entry = {
      workspaceId,
      workspaceCwd: '/work',
      internal: false,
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
    const task = {
      kind: 'pr_push' as const,
      taskKey: 'private',
      taskId,
      sessionId,
      modelServiceId: 'flash',
      payload: {
        repository: 'github.com/org/repo',
        prNumber: 12,
        action: 'review' as const,
        headSha: 'a'.repeat(40),
        workspaceId,
        deliveryId: 'private',
      },
      state: 'succeeded' as const,
    };
    const tokens = {
      inputTokens: 4,
      outputTokens: 0,
      cachedTokens: null,
      totalTokens: 4,
    };
    const summary = { ...tokens, requests: 1, unknownRequests: 0 };
    const usageFile = join(usageDir, sessionId + '.jsonl');
    await writeFile(
      usageFile,
      JSON.stringify({ request: tokens, usage: summary }) + '\n',
      {
        mode: 0o600,
      },
    );
    if (process.platform !== 'win32') await chmod(usageFile, 0o644);
    const query = createPrQuery(
      { getEntryByWorkspaceId: () => entry } as unknown as Parameters<
        typeof createPrQuery
      >[0],
      {
        snapshot: () => ({ tasks: [task], stopped: false }),
        workspaceFor: () => workspaceId,
      },
      reports,
      usageDir,
    );
    if (process.platform !== 'win32')
      expect(await query.usage(workspaceId, taskId)).toBeUndefined();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    try {
      Object.defineProperty(process, 'platform', {
        ...platform,
        value: 'win32',
      });
      if (getuid)
        Object.defineProperty(process, 'getuid', {
          ...getuid,
          value: undefined,
        });
      expect(await query.usage(workspaceId, taskId)).toEqual({
        summary,
        requests: [tokens],
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (getuid) Object.defineProperty(process, 'getuid', getuid);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
