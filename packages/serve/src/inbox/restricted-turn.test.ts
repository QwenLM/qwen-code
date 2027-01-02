/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readPromptLedgerRecordsAsync } from '@qwen-code/acp-bridge/promptLedger';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { mkColdChats } from './inbox-fixtures.test-helper.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';

async function fixture() {
  const { base, rt, chatsDir } = await mkColdChats('ib-turn-');
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const input = {
    workspaceId: rt.workspaceId,
    sessionId: randomUUID(),
    caseId: randomUUID(),
    key: randomUUID(),
    decisionId: randomUUID(),
    action: 'dispatch_playbook' as const,
  };
  const { workspaceId, key, sessionId } = input;
  const registry = {
    getByWorkspaceId: () => rt,
    resolveLiveSessionOwner: () => ({ kind: 'found' as const, runtime: rt }),
  };
  const open = () => createInboxRestrictedTurns(registry, base);
  const dir = join(base, 'restricted-turns');
  const path = () => join(dir, readdirSync(dir)[0]!);
  const ledger =
    createWorkspaceRuntimeSessionService(rt).getPromptLedgerPath(sessionId);
  const reply = () => ({
    sessionId,
    promptId: open().lookup(workspaceId, key)!.promptId,
    turnId: 'native',
    terminal: 'completed',
  });
  const settle = () => {
    const response = reply();
    writeFileSync(
      join(chatsDir, `${sessionId}.jsonl`),
      JSON.stringify({
        uuid: randomUUID(),
        parentUuid: null,
        version: '0.30.9',
        sessionId,
        cwd: rt.workspaceCwd,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'turn_result',
        promptId: response.turnId,
        systemPayload: {
          promptId: response.promptId,
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.now(),
        },
      }) + '\n',
    );
    return response;
  };
  const extMethod = vi.fn(async () => settle());
  const run = (guard = () => {}) =>
    open().run(input, 'private text', rt, { extMethod }, guard);
  const proof = () => open().completedTurn(workspaceId, key);
  return {
    input,
    rt,
    run,
    path,
    ledger,
    open,
    reply,
    settle,
    extMethod,
    proof,
  };
}

it('reserves before handoff, excludes concurrent and restarted work and binds both identities', async () => {
  const {
    input,
    rt,
    run,
    path,
    open,
    ledger,
    reply,
    settle,
    extMethod,
    proof,
  } = await fixture();
  const { workspaceId, key } = input;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  extMethod.mockImplementationOnce(async () => {
    await gate;
    return settle();
  });
  const running = run();
  expect(extMethod).toHaveBeenCalledOnce();
  const claim = open().lookup(workspaceId, key)!;
  expect(claim).toMatchObject(input);
  expect(proof()).toBeUndefined();
  expect(await readPromptLedgerRecordsAsync(ledger)).toMatchObject([
    { promptId: claim.promptId, state: 'in_flight' },
  ]);
  await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
  release();
  const row = await running;
  expect(row).toEqual({ ...claim, ...reply() });
  expect(proof()).toEqual(row);
  expect(open().lookup('elsewhere', key)).toBeUndefined();
  expect(open().lookup(workspaceId, randomUUID())).toBeUndefined();
  expect(readFileSync(path(), 'utf8')).not.toContain('private text');
  expect(await readPromptLedgerRecordsAsync(ledger)).toMatchObject([
    { state: 'in_flight' },
    { promptId: claim.promptId, turnId: 'native', terminal: 'completed' },
  ]);
  await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(extMethod).toHaveBeenCalledOnce();
  Object.assign(rt, { sessionRuntimeBaseDir: 'other' });
  expect(proof()).toBeUndefined();
});

it.each(['cancelled', 'error'])(
  'records %s but cannot verify it',
  async (terminal) => {
    const { run, proof, extMethod, reply, ledger } = await fixture();
    extMethod.mockImplementationOnce(async () => ({ ...reply(), terminal }));
    expect((await run()).terminal).toBe(terminal);
    expect((await readPromptLedgerRecordsAsync(ledger)).at(-1)).toMatchObject({
      terminal,
      turnId: 'native',
    });
    expect(proof()).toBeUndefined();
    await expect(run()).rejects.toThrow();
  },
);

it.each([
  'lost',
  'promptId',
  'sessionId',
  'turnId',
  'ledger',
  'publish',
  'owner',
  'no transcript',
  'mismatched transcript',
])('keeps claim without proof on %s failure', async (failure) => {
  const { run, proof, rt, path, ledger, extMethod, reply, settle } =
    await fixture();
  extMethod.mockImplementationOnce(async () => {
    if (failure === 'lost') throw Error('lost');
    if (failure === 'no transcript') return reply();
    const response = settle();
    if (failure === 'mismatched transcript') response.turnId = 'other';
    if (failure === 'owner') Object.assign(rt, { trusted: false });
    if (failure === 'ledger') {
      rmSync(ledger);
      mkdirSync(ledger);
    }
    if (failure === 'publish') mkdirSync(path() + '.tmp');
    if (failure === 'turnId') response.turnId = '';
    if (failure === 'sessionId' || failure === 'promptId')
      response[failure] = randomUUID();
    return response;
  });
  await expect(run()).rejects.toThrow();
  Object.assign(rt, { trusted: true });
  expect(proof()).toBeUndefined();
  await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(extMethod).toHaveBeenCalledOnce();
});

it('refuses unreadable or corrupt state even after successful settlement', async () => {
  const { run, proof, path } = await fixture();
  await run();
  const file = path();
  chmodSync(file, 0o644);
  expect(proof()).toBeUndefined();
  chmodSync(file, 0o600);
  writeFileSync(file, '{');
  expect(proof()).toBeUndefined();
  await expect(run()).rejects.toThrow();
});

it.each([
  ['error', true],
  ['error', false],
  ['cancelled', true],
  ['cancelled', false],
] as const)(
  'retains %s and requires positive non-delivery evidence (sideEffectFree=%s)',
  async (state, sideEffectFree) => {
    const { input, rt, open, run, ledger, reply } = await fixture();
    const extMethod = vi.fn(async () => ({
      ...reply(),
      turnId: undefined,
      terminal: state,
      sideEffectFree,
    }));
    const row = await open().run(
      input,
      'inspect',
      rt,
      { extMethod },
      () => {},
      {
        modelOverride: { modelServiceId: 'primary' },
        allowSideEffectFreeRetry: true,
      },
    );
    expect(open().failedTurn(input.workspaceId, input.key)).toEqual(row);
    await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
    const terminal = (await readPromptLedgerRecordsAsync(ledger)).at(-1);
    expect(terminal).toMatchObject({
      terminal: state,
      promptId: row.promptId,
    });
    if (sideEffectFree) {
      expect(terminal).toHaveProperty('code', 'inbox_not_delivered');
      expect(() =>
        open().assertLedgerTurnIds(
          input.sessionId,
          new Map(),
          new Map([[row.promptId, state]]),
        ),
      ).not.toThrow();
      expect(() =>
        open().assertLedgerTurnIds(
          input.sessionId,
          new Map(),
          new Map([
            [row.promptId, state === 'cancelled' ? 'error' : 'cancelled'],
          ]),
        ),
      ).toThrow();
    } else {
      expect(terminal).not.toHaveProperty('code');
    }
    expect(() =>
      open().assertLedgerTurnIds(input.sessionId, new Map()),
    ).toThrow();
  },
);

it('does not send on stale authorization or admission write failure', async () => {
  const { run, ledger, extMethod, input } = await fixture();
  await expect(
    run(() => {
      throw Error('stale');
    }),
  ).rejects.toThrow('stale');
  input.key = randomUUID();
  mkdirSync(dirname(ledger), { recursive: true });
  mkdirSync(ledger);
  await expect(run()).rejects.toThrow();
  expect(extMethod).not.toHaveBeenCalled();
});

it('persists ceiling, passes read-only-workspace to private RPC, rejects invalid ceiling and reads legacy records', async () => {
  const { input, rt, open, extMethod, path } = await fixture();
  const readOnlyInput = {
    ...input,
    ceiling: 'read-only-workspace' as const,
  };
  const row = await open().run(
    readOnlyInput,
    'inspect workspace',
    rt,
    { extMethod },
    () => {},
  );
  expect(row.ceiling).toBe('read-only-workspace');
  expect(open().completedTurn(input.workspaceId, input.key)?.ceiling).toBe(
    'read-only-workspace',
  );
  expect(extMethod).toHaveBeenCalledWith(
    'qwen/control/session/restrictedTurn',
    expect.objectContaining({
      sessionId: input.sessionId,
      ceiling: 'read-only-workspace',
    }),
  );

  // Backward compatibility: legacy records without a ceiling field remain readable as deny-all-tools.
  const raw = JSON.parse(readFileSync(path(), 'utf8'));
  delete raw.ceiling;
  writeFileSync(path(), JSON.stringify(raw));
  expect(open().lookup(input.workspaceId, input.key)?.ceiling).toBe(
    'deny-all-tools',
  );
  expect(open().completedTurn(input.workspaceId, input.key)?.ceiling).toBe(
    'deny-all-tools',
  );

  // Invalid ceiling is rejected before RPC or reservation.
  extMethod.mockClear();
  await expect(
    open().run(
      { ...input, key: randomUUID(), ceiling: 'allow-all' as never },
      'bad ceiling',
      rt,
      { extMethod },
      () => {},
    ),
  ).rejects.toThrow();
  expect(extMethod).not.toHaveBeenCalled();
});

it('requires durable terminal receipts to be present in the restored ledger', async () => {
  const { input, run, open, extMethod, rt } = await fixture();
  const row = await run();
  const turns = open();
  expect(() =>
    turns.assertLedgerTurnIds(
      input.sessionId,
      new Map([[row.turnId!, row.promptId]]),
    ),
  ).not.toThrow();
  expect(() => turns.assertLedgerTurnIds(input.sessionId, new Map())).toThrow();
  expect(() =>
    turns.assertLedgerTurnIds(
      input.sessionId,
      new Map([['other', row.promptId]]),
    ),
  ).toThrow();
  expect(() =>
    turns.assertLedgerTurnIds(
      input.sessionId,
      new Map([[row.turnId!, randomUUID()]]),
    ),
  ).toThrow();
  expect(() =>
    turns.assertLedgerTurnIds(randomUUID(), new Map()),
  ).not.toThrow();
  const nextKey = randomUUID();
  extMethod.mockImplementationOnce(async () => ({
    sessionId: input.sessionId,
    promptId: open().lookup(input.workspaceId, nextKey)!.promptId,
    turnId: 'native-2',
    terminal: 'error',
  }));
  const failed = await open().run(
    { ...input, key: nextKey },
    'more',
    rt,
    { extMethod },
    () => {},
  );
  expect(failed.terminal).toBe('error');
  expect(() =>
    open().assertLedgerTurnIds(
      input.sessionId,
      new Map([[row.turnId!, row.promptId]]),
    ),
  ).toThrow();
  expect(() =>
    open().assertLedgerTurnIds(
      input.sessionId,
      new Map([
        [row.turnId!, row.promptId],
        [failed.turnId!, failed.promptId],
      ]),
    ),
  ).toThrow('Restricted turn unavailable');
});

it('fails closed on malformed, over-permissioned, or symlinked receipts', async () => {
  const { input, run, open, path } = await fixture();
  const row = await run();
  const file = path();
  const valid = readFileSync(file, 'utf8');
  const turns = open();
  const set = new Map([[row.turnId!, row.promptId]]);
  writeFileSync(file, '{');
  expect(() => turns.assertLedgerTurnIds(input.sessionId, set)).toThrow(
    'Restricted turn unavailable',
  );
  writeFileSync(file, valid);
  chmodSync(file, 0o644);
  expect(() => turns.assertLedgerTurnIds(input.sessionId, set)).toThrow(
    'Restricted turn unavailable',
  );
  chmodSync(file, 0o600);
  const outside = join(dirname(dirname(file)), 'outside-receipt');
  writeFileSync(outside, valid);
  unlinkSync(file);
  symlinkSync(outside, file);
  expect(() => turns.assertLedgerTurnIds(input.sessionId, set)).toThrow(
    'Restricted turn unavailable',
  );
  unlinkSync(file);
  writeFileSync(file, valid.padEnd(9000, ' '));
  chmodSync(file, 0o600);
  expect(turns.completedTurn(input.workspaceId, input.key)).toBeUndefined();
  expect(() => turns.assertLedgerTurnIds(input.sessionId, set)).toThrow(
    'Restricted turn unavailable',
  );
  const claim = JSON.parse(valid) as Record<string, unknown>;
  delete claim['terminal'];
  delete claim['turnId'];
  writeFileSync(file, JSON.stringify(claim));
  chmodSync(file, 0o600);
  expect(() => turns.assertLedgerTurnIds(input.sessionId, set)).not.toThrow();
});
