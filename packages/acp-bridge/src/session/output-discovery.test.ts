/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeOptions } from '../bridgeOptions.js';
import { makeBridge, makeChannel } from '../internal/testUtils.js';
import { PromptDeadlineExceededError } from '../bridgeErrors.js';
import * as discovery from './output-discovery.js';
import { SessionArtifactStore } from './sessionArtifacts.js';

describe('session output discovery', () => {
  let root: string;
  let bridge: ReturnType<typeof makeBridge> | undefined;
  const file = 'reports/session-a/result.csv';
  const enabled = { enabled: true, directory: 'reports' };
  async function write(relative: string, contents = 'a,b') {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  }
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-discovery-')),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await bridge?.shutdown();
    bridge = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  async function setup(
    options: BridgeOptions['artifactDiscovery'],
    run: (sessionId: string) => Promise<void>,
    cancelled = false,
  ) {
    const handle = makeChannel({
      newSessionImpl: (_, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 1 ? 'session-a' : 'session-b',
      }),
      promptImpl: async ({ sessionId }) => {
        await run(sessionId);
        return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
      },
    });
    const active = makeBridge({
      boundWorkspace: root,
      channelFactory: async () => handle.channel,
      artifactDiscovery: options,
    });
    bridge = active;
    const spawn = async () => {
      const { sessionId, clientId } = await active.spawnOrAttach({
        workspaceCwd: root,
        sessionScope: 'thread',
      });
      return {
        sessionId,
        prompt: (promptId: string, deadlineMs?: number) =>
          active.sendPrompt(
            sessionId,
            { sessionId, prompt: [{ type: 'text', text: 'run' }] },
            undefined,
            { clientId, promptId, deadlineMs },
          ),
        list: async () =>
          (await active.getSessionArtifacts(sessionId, { clientId })).artifacts,
      };
    };
    return spawn;
  }

  it.each([undefined, { ...enabled, enabled: false }])(
    'requires explicit opt-in (%j)',
    async (options) => {
      const spawn = await setup(options, () => write(file));
      const a = await spawn();
      await a.prompt('p1');
      expect(await a.list()).toEqual([]);
    },
  );

  it('defaults to artifacts partitioned by session', async () => {
    const spawn = await setup({ enabled: true }, async () => {
      await write('artifacts/session-a/chart.csv');
      await write('artifacts/session-b/chart.csv');
      await write('artifacts/shared.csv');
      await write(file);
    });
    const a = await spawn();
    await a.prompt('p1');
    expect(await a.list()).toMatchObject([
      { workspacePath: 'artifacts/session-a/chart.csv', turnId: 'p1' },
    ]);
  });

  it.each([undefined, 'results'])(
    'uses the exclusive workspace directory directly (%s)',
    async (directory) => {
      const output = (directory ?? 'artifacts') + '/chart.csv';
      await write((directory ?? 'artifacts') + '/old.csv');
      const spawn = await setup(
        { enabled: true, scope: 'workspace', directory },
        async (sessionId) => {
          await write(output);
          await bridge!.addSessionArtifact(sessionId, {
            title: 'Quarterly report',
            storage: 'workspace',
            workspacePath: output,
          });
          await write((directory ?? 'artifacts') + '/notes.txt');
        },
      );
      const a = await spawn();
      await a.prompt('p1');
      const items = await a.list();
      expect(items).toHaveLength(2);
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            workspacePath: output,
            title: 'Quarterly report',
          }),
          expect.objectContaining({
            workspacePath: (directory ?? 'artifacts') + '/notes.txt',
            turnId: 'p1',
          }),
        ]),
      );
    },
  );

  it('refuses workspace discovery when a sibling joins during a turn', async () => {
    const spawn = await setup(
      { enabled: true, scope: 'workspace' },
      async (id) => {
        if (id === 'session-a') sibling = await spawn();
        await write('artifacts/' + id + '.csv');
      },
    );
    let sibling: Awaited<ReturnType<typeof spawn>> | undefined;
    const a = await spawn();
    await a.prompt('p1');
    expect(await a.list()).toEqual([]);
    expect(sibling).toBeDefined();
    await sibling!.prompt('p2');
    expect(await sibling!.list()).toEqual([]);
  });

  it('never falls back to the root for a malformed scope', async () => {
    const spawn = await setup(
      { enabled: true, scope: 'typo' as 'session' },
      async () => {
        await write('artifacts/a.txt');
        await write('artifacts/session-a/a.txt');
      },
    );
    const a = await spawn();
    await a.prompt('p1');
    expect(await a.list()).toEqual([]);
  });

  it('attributes only changed session outputs and reuses the same identity', async () => {
    await write('reports/session-a/old.csv');
    let turn = 0;
    const spawn = await setup(enabled, async () => {
      turn++;
      if (turn === 1) {
        await write(file);
        await write('reports/session-b/private.csv');
        await write('reports/shared.csv');
        await write('reports/session-a/.hidden');
      }
      if (turn === 3) await write(file, 'new contents');
    });
    const a = await spawn();
    const b = await spawn();
    expect([a.sessionId, b.sessionId]).toEqual(['session-a', 'session-b']);
    await a.prompt('p1');
    const first = await a.list();
    expect(first).toMatchObject([
      { workspacePath: file, turnAttributions: [{ turnId: 'p1' }] },
    ]);
    await a.prompt('p2');
    await a.prompt('p3');
    const [updated] = await a.list();
    expect(updated.id).toBe(first[0].id);
    expect(updated.turnAttributions?.map((link) => link.turnId).sort()).toEqual(
      ['p1', 'p3'],
    );
    await b.prompt('b1');
    expect(await b.list()).toEqual([]);
  });

  it('leaves explicit metadata alone and respects deletion', async () => {
    let turn = 0;
    const spawn = await setup(enabled, async (sessionId) => {
      await write(file, 'change'.repeat(++turn));
      if (turn === 1)
        await bridge!.addSessionArtifact(sessionId, {
          title: 'Sales',
          storage: 'workspace',
          workspacePath: file,
        });
    });
    const a = await spawn();
    await a.prompt('p1');
    const items = await a.list();
    expect(items).toMatchObject([
      { title: 'Sales', turnAttributions: [{ turnId: 'p1' }] },
    ]);
    await bridge!.removeSessionArtifactForWorkspaceOwner(
      a.sessionId,
      items[0].id,
    );
    await a.prompt('p2');
    expect(await a.list()).toEqual([]);
  });

  it('releases the queue when the post-turn scan misses the deadline', async () => {
    const spawn = await setup(enabled, () => write(file));
    const a = await spawn();
    const stuck = vi.fn(() => new Promise<never>(() => {}));
    vi.spyOn(discovery, 'beginOutputDiscovery').mockResolvedValueOnce(stuck);
    await expect(a.prompt('p1', 500)).rejects.toBeInstanceOf(
      PromptDeadlineExceededError,
    );
    expect(stuck).toHaveBeenCalledOnce();
    await expect(a.prompt('p2')).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
  });

  it('does not discover outputs after cancellation', async () => {
    const spawn = await setup(enabled, () => write(file), true);
    const a = await spawn();
    await a.prompt('p1');
    expect(await a.list()).toEqual([]);
  });

  it('honors an update-only tool decision for the current turn', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'session-a',
      workspaceCwd: root,
    });
    const finish = store.discovery.track();
    await write(file);
    const input = {
      title: 'result.csv',
      workspacePath: file,
      storage: 'workspace' as const,
      turnId: 'p1',
    };
    await store.upsertMany([
      { ...input, updateOnly: true, toolName: 'write_file' },
    ]);
    expect(
      (await store.upsertMany([input], { discovery: () => true })).changes,
    ).toHaveLength(0);
    finish();
    expect(
      (
        await store.upsertMany([{ ...input, turnId: 'p2' }], {
          discovery: () => true,
        })
      ).changes,
    ).toHaveLength(1);
  });

  it('drops an incomplete baseline rather than adopting old files', async () => {
    await Promise.all(
      Array.from({ length: 101 }, (_, i) =>
        write('reports/session-a/' + i + '.txt'),
      ),
    );
    expect(
      await discovery.beginOutputDiscovery(root, 'reports', 'session-a'),
    ).toBeUndefined();
  });

  it('keeps concurrent sessions separate in a shared working directory', async () => {
    const spawn = await setup(enabled, async (id) =>
      write('reports/' + id + '/chart.csv'),
    );
    const a = await spawn();
    const b = await spawn();
    await Promise.all([a.prompt('same'), b.prompt('same')]);
    for (const session of [a, b]) {
      expect(await session.list()).toMatchObject([
        { workspacePath: 'reports/' + session.sessionId + '/chart.csv' },
      ]);
    }
  });

  it('rechecks links when a queued registration reaches the store', async () => {
    const compare = await discovery.beginOutputDiscovery(
      root,
      'reports',
      'session-a',
    );
    await write(file);
    const inputs = await compare!('p1');
    expect(inputs).toHaveLength(1);
    const a = path.join(root, 'reports/session-a');
    const b = path.join(root, 'reports/session-b');
    await fs.rename(a, b);
    await fs.symlink(b, a, 'junction');
    const store = new SessionArtifactStore({
      sessionId: 'session-a',
      workspaceCwd: root,
    });
    const result = await store.upsertMany(inputs, { discovery: () => true });
    expect(result.changes).toEqual([]);
  });

  it('rejects unsafe directories and skips links', async () => {
    expect(
      await discovery.beginOutputDiscovery(root, '../reports', 'session-a'),
    ).toBeUndefined();
    expect(
      await discovery.beginOutputDiscovery(root, 'reports', '..'),
    ).toBeUndefined();
    expect(
      await discovery.beginOutputDiscovery(root, 'reports', 'SESSION-A'),
    ).toBeUndefined();
    await write('other/data.csv');
    const compare = await discovery.beginOutputDiscovery(
      root,
      'reports',
      'session-a',
    );
    await fs.mkdir(path.join(root, 'reports'));
    await fs.symlink(
      path.join(root, 'other'),
      path.join(root, 'reports/session-a'),
      'junction',
    );
    expect(await compare!('p1')).toEqual([]);
    expect(
      await discovery.beginOutputDiscovery(root, 'reports', 'session-a'),
    ).toBeUndefined();
  });
});
