/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { mkColdChats, mkRt, mkSum } from './inbox-fixtures.test-helper.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';

type Options = Parameters<typeof createInboxRestrictedAdmission>[0];
async function fixture() {
  const sessions: Array<ReturnType<typeof mkSum>> = [];
  const { base, rt, ws, write } = await mkColdChats('restricted-', {
    sessions,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const other = mkRt({ workspaceId: 'ws-b', sessionRuntimeBaseDir: base });
  const { workspaceId } = rt;
  const registry: Options['registry'] = {
    getByWorkspaceId: (id) => (id === workspaceId ? rt : other),
    resolveLiveSessionOwner: (id) =>
      sessions.some((s) => s.sessionId === id)
        ? { kind: 'found', runtime: rt }
        : { kind: 'not_found' },
  };
  const key = randomUUID();
  const file = join(base, 'restricted-admission', key);
  const op = {
    workspaceId,
    key,
    runtime: rt,
    cwd: ws,
    sessionScope: 'thread' as const,
    action: 'create_session' as const,
    sessionId: randomUUID(),
    caseId: randomUUID(),
    decisionId: randomUUID(),
    head: 'a'.repeat(40),
    prNumber: 7,
    assertCurrent: vi.fn(() => {
      expect(existsSync(file)).toBe(true);
    }),
  };
  const commit: NonNullable<Options['createThread']> = async ({
    sessionId,
    sourceType,
    sourceId,
  }) => {
    expect(op.assertCurrent).toHaveBeenCalledOnce();
    await write(
      `${sessionId}.jsonl`,
      JSON.stringify({
        sessionId,
        cwd: ws,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType, sourceId },
      }) + '\n',
    );
    sessions.push(mkSum({ sessionId, workspaceCwd: ws }));
    return { sessionId, attached: false };
  };
  const createThread = vi.fn(commit);
  const open = () =>
    createInboxRestrictedAdmission({ stateDir: base, registry, createThread });
  const stock = createInboxRestrictedAdmission({ stateDir: base, registry });
  return { op, open, stock, createThread, commit, other, registry, file };
}

it('never treats the stock bridge as a restricted capability', async () => {
  const { op, stock, open, file } = await fixture();
  expect(stock.supports(op.workspaceId, op.action)).toBe(false);
  await expect(stock.admit(op)).rejects.toThrow();
  for (const admission of [stock, open()]) {
    for (const action of ['dispatch_playbook', 'resume_session'] as const) {
      expect(admission.supports(op.workspaceId, action, op.sessionId)).toBe(
        false,
      );
      await expect(
        admission.admit({
          ...op,
          action,
          playbookId: 'maintain_pr',
          prompt: 'ignored',
        }),
      ).rejects.toThrow();
    }
  }
  expect(op.runtime.bridge.sendPrompt).not.toHaveBeenCalled();
  expect(existsSync(file)).toBe(false);
});

it('binds the receipt to the actual transcript, project and exact operation across restarts', async () => {
  const { op, open, stock, file, createThread, other, registry } =
    await fixture();
  const { workspaceId, key, sessionId } = op;
  expect(open().supports(workspaceId, op.action)).toBe(true);
  const first = open().admit(op);
  await expect(open().admit(op)).rejects.toThrow();
  const proof = await first;
  expect(proof).toEqual({
    workspaceId,
    key,
    sessionId,
    action: op.action,
    durable: true,
    id: createThread.mock.calls[0]![0].sourceId,
  });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await stock.lookup(workspaceId, key)).toEqual(proof);
  expect(stock.boundSource(op.runtime, key, op.caseId, sessionId)).toBe(
    proof.id,
  );
  expect(() =>
    stock.boundSource(op.runtime, key, randomUUID(), sessionId),
  ).toThrow();
  expect(() =>
    stock.boundSource(op.runtime, key, op.caseId, randomUUID()),
  ).toThrow();
  expect(await open().admit(op)).toEqual(proof);
  await expect(open().admit({ ...op, head: 'b'.repeat(40) })).rejects.toThrow();
  await expect(
    open().admit({ ...op, sessionId: randomUUID() }),
  ).rejects.toThrow();
  expect(await open().lookup(other.workspaceId, key)).toBeUndefined();
  await expect(
    open().admit({
      ...op,
      workspaceId: other.workspaceId,
      runtime: other,
      cwd: other.workspaceCwd,
    }),
  ).rejects.toThrow();
  registry.getByWorkspaceId = () => ({
    ...op.runtime,
    workspaceCwd: other.workspaceCwd,
  });
  expect(await open().lookup(workspaceId, key)).toBeUndefined();
  expect(createThread).toHaveBeenCalledOnce();
});

it('checks authorization after the claim and immediately before handoff', async () => {
  const { op, open, createThread } = await fixture();
  op.assertCurrent.mockImplementation(() => {
    throw new Error('paused');
  });
  const failure = await open()
    .admit(op)
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(RestrictedNotDeliveredError);
  expect((failure as Error).cause).toBeInstanceOf(Error);
  expect(((failure as Error).cause as Error).message).toBe('paused');
  expect(await open().lookup(op.workspaceId, op.key)).toBeUndefined();
  expect(createThread).not.toHaveBeenCalled();
});

it('never silently downgrades isolation, model selection or runtime identity', async () => {
  const { op, open, createThread, other, registry, file } = await fixture();
  for (const change of [
    { worktree: { slug: 'isolated' } },
    { modelServiceId: 'explicit' },
    { runtime: other },
    { cwd: other.workspaceCwd },
    { key: '../escape' },
  ]) {
    await expect(open().admit({ ...op, ...change })).rejects.toThrow();
  }
  registry.getByWorkspaceId = () => ({ ...op.runtime, trusted: false });
  expect(open().supports(op.workspaceId, op.action)).toBe(false);
  await expect(open().admit(op)).rejects.toThrow();
  expect(createThread).not.toHaveBeenCalled();
  expect(existsSync(file)).toBe(false);
});

it.each(['lost reply', 'wrong source', 'foreign owner', 'missing transcript'])(
  'keeps %s uncertain without replay',
  async (reason) => {
    const { op, open, createThread, commit, registry, other } = await fixture();
    createThread.mockImplementationOnce(async (req) => {
      if (reason === 'missing transcript')
        return { sessionId: req.sessionId, attached: false };
      const result = await commit(
        reason === 'wrong source' ? { ...req, sourceId: randomUUID() } : req,
      );
      if (reason === 'lost reply') throw new Error('crash');
      if (reason === 'foreign owner')
        registry.resolveLiveSessionOwner = () => ({
          kind: 'found',
          runtime: other,
        });
      return result;
    });
    await expect(open().admit(op)).rejects.toThrow();
    registry.resolveLiveSessionOwner = () => ({ kind: 'not_found' });
    expect(await open().lookup(op.workspaceId, op.key)).toBeUndefined();
    await expect(open().admit(op)).rejects.toThrow();
    expect(createThread).toHaveBeenCalledOnce();
  },
);

it('cannot hand off if the durable claim cannot be written', async () => {
  const { op, open, file, createThread } = await fixture();
  await writeFile(dirname(file), 'not a directory');
  await expect(open().admit(op)).rejects.toThrow();
  expect(createThread).not.toHaveBeenCalled();
});

it('does not publish or replay after receipt persistence fails', async () => {
  const { op, open, file, createThread, commit, registry } = await fixture();
  createThread.mockImplementationOnce(async (req) => {
    const result = await commit(req);
    await writeFile(`${file}.tmp`, 'occupied');
    return result;
  });
  await expect(open().admit(op)).rejects.toMatchObject({ code: 'EEXIST' });
  registry.resolveLiveSessionOwner = () => ({ kind: 'not_found' });
  expect(await open().lookup(op.workspaceId, op.key)).toBeUndefined();
  await expect(open().admit(op)).rejects.toThrow();
  expect(createThread).toHaveBeenCalledOnce();
});

it('does not interpret corrupt receipts as permission to retry', async () => {
  const { op, open, file, createThread } = await fixture();
  await open().admit(op);
  await writeFile(file, '{');
  await expect(open().lookup(op.workspaceId, op.key)).rejects.toThrow();
  await expect(open().admit(op)).rejects.toThrow();
  expect(createThread).toHaveBeenCalledOnce();
});
