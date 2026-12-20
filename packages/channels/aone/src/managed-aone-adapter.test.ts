/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelConfig,
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import {
  AoneCliUnavailableError,
  AoneCommandError,
  setA1ExecForTest,
} from './a1-client.js';
import {
  AONE_DISPATCH_BUDGET,
  DEFAULT_AONE_PROMPT_TEMPLATE,
  formatAoneInboundText,
  localAoneDate,
  renderAonePromptMetadata,
} from './aone-protocol.js';
import { plugin } from './index.js';
import {
  ManagedAoneAdapter,
  aoneSettings,
  type ManagedAoneAdapterOptions,
} from './managed-aone-adapter.js';
import { createManagedAoneDeps } from './managed-aone-deps.js';
import {
  MANAGED_AONE_PENDING_LIMIT,
  ManagedAoneStateStore,
  type ManagedAoneState,
} from './managed-state.js';

const NOW_MS = new Date(2026, 11, 20, 10, 0, 0).getTime();
const DESTINATION_KEY = 'cp|tenant-a|aone-1|actor|ws|.';

function parsedShape(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    ...raw,
    privatePolicy:
      raw['privatePolicy'] ??
      (raw['dmPolicy'] === 'disabled'
        ? 'disabled'
        : (raw['senderPolicy'] ?? 'allowlist')),
    senderPolicy: raw['senderPolicy'] ?? 'allowlist',
    allowedUsers: raw['allowedUsers'] ?? [],
    groupPolicy: raw['groupPolicy'] ?? 'disabled',
    dmPolicy: raw['dmPolicy'] ?? 'open',
  };
}

function rawConfig(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    type: 'aone',
    repos: ['test/repo'],
    triggerPrefixes: ['qwen:'],
    groupPolicy: 'open',
    ...overrides,
  };
}

function makeEvent(
  id: number,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id,
    createdAt: new Date(NOW_MS).toISOString(),
    author: 'alice',
    user: { name: 'Alice', username: 'alice' },
    note: {
      id: 5000 + id,
      note: 'qwen: do something',
      noteable_type: 'MergeRequest',
    },
    mergeRequest: { id: 30825167, iid: 1736615 },
    projectDetail: { path_with_namespace: 'test/repo' },
    ...overrides,
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = DESTINATION_KEY;
  registrations: Array<{
    platform: string;
    accountId: string;
    accountGeneration: number;
    policy?: unknown;
  }> = [];
  submitted: ManagedInboundEvent[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  outbox: ManagedClaimedDelivery[] = [];
  disconnected = 0;
  refuseSubmit?: { status: number; code?: string };
  refuseReceipt?: (
    deliveryId: string,
  ) => { status: number; code?: string } | undefined;
  private admitted = new Map<string, string>();

  async register(req: {
    platform: string;
    accountId: string;
    accountGeneration: number;
    policy?: unknown;
  }): Promise<void> {
    this.registrations.push({
      platform: req.platform,
      accountId: req.accountId,
      accountGeneration: req.accountGeneration,
      policy: req.policy,
    });
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    if (this.refuseSubmit) {
      const { status, code } = this.refuseSubmit;
      throw Object.assign(new Error(`HTTP ${status}`), { status, code });
    }
    this.submitted.push(event);
    const existing = this.admitted.get(event.platformEventId);
    if (existing) {
      return { inputId: existing, sessionId: 'sess-1', replayed: true };
    }
    const inputId = `in-${this.admitted.size + 1}`;
    this.admitted.set(event.platformEventId, inputId);
    return { inputId, sessionId: 'sess-1', replayed: false };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    const refusal = this.refuseReceipt?.(deliveryId);
    if (refusal) {
      throw Object.assign(new Error(`HTTP ${refusal.status}`), {
        status: refusal.status,
        code: refusal.code,
      });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: receipt.outcome };
  }
}

interface HarnessOptions {
  raw?: Record<string, unknown>;
  config?: Record<string, unknown>;
  name?: string;
  cwd?: string;
  plane?: FakeControlPlane;
  lock?: NonNullable<ManagedAoneAdapterOptions['deps']['lock']>;
}

function createHarness(options: HarnessOptions = {}) {
  const raw = options.raw ?? rawConfig();
  const config = options.config ?? parsedShape(raw);
  const plane = options.plane ?? new FakeControlPlane();
  const logs: string[] = [];
  let nowMs = NOW_MS;
  let whoamiCalls = 0;
  let whoamiImpl = async (): Promise<string> => 'StubBot';
  let eventsImpl: (
    repo: string,
    page: number,
    since: string,
    until: string,
  ) => unknown[] = () => [];
  let viewImpl: (mrId: string, repo: string) => unknown = (mrId, repo) => ({
    mergeRequest: {
      title: `Stub MR ${mrId}`,
      detailUrl: `https://code.alibaba-inc.com/${repo}/codereview/${mrId}`,
    },
  });
  let createImpl: (repo: string, mrId: string, body: string) => unknown = (
    _repo,
    mrId,
  ) => ({ id: 9000 + Number(mrId) });
  const eventCalls: Array<{
    repo: string;
    page: number;
    since: string;
    until: string;
  }> = [];
  const viewCalls: Array<{ repo: string; mrId: string }> = [];
  const createCalls: Array<{ repo: string; mrId: string; body: string }> = [];
  const lockCalls: string[] = [];
  let lockReleased = 0;
  let compromise: (() => void) | undefined;
  let failLock = false;

  const deps = createManagedAoneDeps({
    now: () => nowMs,
    log: (line) => logs.push(line),
    whoami: async () => {
      whoamiCalls += 1;
      return whoamiImpl();
    },
    lock: async (directory, onCompromised) => {
      lockCalls.push(directory);
      if (failLock) throw new Error('lock busy');
      if (options.lock) return options.lock(directory, onCompromised);
      compromise = onCompromised;
      return async () => {
        lockReleased += 1;
      };
    },
    runA1Json: async <T>(args: readonly string[]): Promise<T> => {
      const argv = [...args];
      if (argv[0] === 'events' && argv[1] === 'repo') {
        const repo = argv[2]!;
        const page = Number(argv[argv.indexOf('--page') + 1]);
        const since = argv[argv.indexOf('--since') + 1]!;
        const until = argv[argv.indexOf('--until') + 1]!;
        eventCalls.push({ repo, page, since, until });
        return eventsImpl(repo, page, since, until) as T;
      }
      if (argv[0] === 'repo' && argv[1] === 'mr' && argv[2] === 'view') {
        const mrId = argv[3]!;
        const repo = argv[argv.indexOf('--repo') + 1]!;
        viewCalls.push({ repo, mrId });
        return viewImpl(mrId, repo) as T;
      }
      if (
        argv[0] === 'repo' &&
        argv[1] === 'mr' &&
        argv[2] === 'comment' &&
        argv[3] === 'create'
      ) {
        const repo = argv[argv.indexOf('--repo') + 1]!;
        const mrId = argv[argv.indexOf('--mr') + 1]!;
        const body = argv[argv.indexOf('-m') + 1]!;
        createCalls.push({ repo, mrId, body });
        return createImpl(repo, mrId, body) as T;
      }
      throw new Error(`unexpected a1 argv ${JSON.stringify(argv)}`);
    },
  });

  const adapter = new ManagedAoneAdapter({
    name: options.name ?? 'aone-1',
    cwd: options.cwd ?? process.env['QWEN_CWD_TEST']!,
    config,
    rawConfig: raw,
    controlPlane: plane,
    deps,
    pollLoop: false,
  });

  return {
    adapter,
    deps,
    plane,
    logs,
    eventCalls,
    viewCalls,
    createCalls,
    lockCalls,
    whoamiCalls: () => whoamiCalls,
    lockReleased: () => lockReleased,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setEvents: (
      fn: (
        repo: string,
        page: number,
        since: string,
        until: string,
      ) => unknown[],
    ) => {
      eventsImpl = fn;
    },
    setView: (fn: (mrId: string, repo: string) => unknown) => {
      viewImpl = fn;
    },
    setCreate: (fn: (repo: string, mrId: string, body: string) => unknown) => {
      createImpl = fn;
    },
    setWhoami: (fn: () => Promise<string>) => {
      whoamiImpl = fn;
    },
    setFailLock: (fail: boolean) => {
      failLock = fail;
    },
    compromise: () => compromise?.(),
    state: () =>
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')) as ManagedAoneState,
    diskBytes: () => readFileSync(adapter.stateFile, 'utf8'),
  };
}

function policyError(
  rawOverrides: Record<string, unknown>,
  pattern: RegExp,
): void {
  const raw = rawConfig(rawOverrides);
  const plane = new FakeControlPlane();
  const deps = createManagedAoneDeps({
    whoami: async () => 'StubBot',
    lock: async () => async () => undefined,
  });
  expect(
    () =>
      new ManagedAoneAdapter({
        name: 'aone-1',
        cwd: process.env['QWEN_CWD_TEST']!,
        config: parsedShape(raw),
        rawConfig: raw,
        controlPlane: plane,
        deps,
        pollLoop: false,
      }),
  ).toThrow(pattern);
}

describe('ManagedAoneAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'aone-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'aone-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CWD_TEST'] = cwd;
  });

  afterEach(() => {
    setA1ExecForTest();
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    delete process.env['QWEN_CWD_TEST'];
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  describe('aoneSettings and policy', () => {
    it('validates repos/triggerPrefixes/promptTemplate and clamps pollInterval', () => {
      expect(() => aoneSettings({ triggerPrefixes: ['qwen:'] })).toThrow(
        /repos/,
      );
      expect(() =>
        aoneSettings({ repos: ['bad'], triggerPrefixes: ['qwen:'] }),
      ).toThrow(/group\/project/);
      expect(() =>
        aoneSettings({ repos: ['Test/Repo'], triggerPrefixes: [] }),
      ).toThrow(/triggerPrefixes/);
      expect(() =>
        aoneSettings({
          repos: ['test/repo'],
          triggerPrefixes: ['qwen:'],
          promptTemplate: 42,
        }),
      ).toThrow(/promptTemplate/);
      const defaults = aoneSettings({
        repos: ['Test/Repo', 'test/repo'],
        triggerPrefixes: [' qwen: '],
        promptTemplate: '   ',
      });
      expect(defaults.repos).toEqual(['test/repo']);
      expect(defaults.triggerPrefixes).toEqual(['qwen:']);
      expect(defaults.promptTemplate).toBe(DEFAULT_AONE_PROMPT_TEMPLATE);
      expect(defaults.pollInterval).toBe(2000);
      const clamped = aoneSettings({
        repos: ['test/repo'],
        triggerPrefixes: ['qwen:'],
        pollInterval: 5,
      });
      expect(clamped.pollInterval).toBe(2000);
      expect(clamped.pollIntervalRewritten).toBe(true);
    });

    it('rejects pairing/disabled/missing/unknown groupPolicy and malformed groups fail-closed', () => {
      policyError(
        { groupPolicy: 'pairing' },
        /does not support groupPolicy "pairing"/,
      );
      policyError(
        { groupPolicy: 'disabled' },
        /does not support groupPolicy "disabled"/,
      );
      policyError({ groupPolicy: 'weird' }, /must be one of/);
      policyError({ groupPolicy: undefined }, /requires "groupPolicy"/);
      policyError({ groups: [] }, /"groups" must be an object/);
      policyError({ groups: { bad: {} } }, /invalid repository path/);
      policyError({ groups: { 'test/repo': [] } }, /must be an object/);
      policyError(
        { groups: { 'test/repo': { senders: 'pairing' } } },
        /"open" or "allowlist"/,
      );
      policyError(
        { groups: { 'test/repo': { allowedUsers: 'alice' } } },
        /allowedUsers must be an array/,
      );
      policyError(
        { groups: { 'test/repo': { allowedUsers: [7] } } },
        /allowedUsers must be an array/,
      );
      policyError(
        { privatePolicy: 'pairing' },
        /does not support privatePolicy "pairing"/,
      );
    });

    it('honors explicit privatePolicy/senderPolicy and maps groupPolicy open on the parsed production shape', async () => {
      const explicit = createHarness({
        raw: rawConfig({ privatePolicy: 'allowlist', allowedUsers: ['Alice'] }),
      });
      await explicit.adapter.connect();
      expect(explicit.plane.registrations[0]).toMatchObject({
        platform: 'aone',
        accountId: 'stubbot',
        accountGeneration: 1,
        policy: {
          adapter: 'aone',
          senderPolicy: 'allowlist',
          allowedSenders: ['alice'],
        },
      });
      await explicit.adapter.disconnect();

      const explicitOpen = createHarness({
        raw: rawConfig({ senderPolicy: 'open', groupPolicy: undefined }),
      });
      await explicitOpen.adapter.connect();
      expect(explicitOpen.plane.registrations[0]).toMatchObject({
        policy: { senderPolicy: 'open' },
      });
      await explicitOpen.adapter.disconnect();

      const open = createHarness();
      expect(open.adapter.policy).toMatchObject({
        adapter: 'aone',
        senderPolicy: 'open',
        allowedSenders: [],
      });
    });

    it('maps groupPolicy allowlist to allowedUsers and enforces per-repo groups in poll and outbox', async () => {
      const harness = createHarness({
        raw: rawConfig({
          repos: ['test/repo', 'other/repo'],
          groupPolicy: 'allowlist',
          allowedUsers: ['Alice', 'Bob', 'Mallory'],
          groups: {
            'Test/Repo': {
              senders: 'allowlist',
              allowedUsers: ['Alice', 'Bob'],
            },
            'other/repo': { senders: 'open' },
          },
        }),
      });
      await harness.adapter.connect();
      expect(harness.plane.registrations[0]).toMatchObject({
        policy: {
          senderPolicy: 'open',
          allowedSenders: [],
        },
      });
      // Baseline both repos.
      await harness.adapter.tick();
      harness.setEvents((repo) =>
        repo === 'test/repo'
          ? [
              makeEvent(200, { author: 'mallory' }),
              makeEvent(100, { author: 'alice' }),
            ]
          : [],
      );
      await harness.adapter.tick();
      // mallory is blocked by the per-repo group sender allowlist.
      await harness.adapter.tick();
      expect(harness.plane.submitted.map((e) => e.senderId)).toEqual(['alice']);
      expect(
        harness.logs.some((line) =>
          line.includes('refused by the current sender policy'),
        ),
      ).toBe(true);
      const state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(200);

      // Outbox re-checks the same repo-level sender rules.
      harness.plane.outbox.push(
        {
          deliveryId: 'd-bob',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'bob',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'ok' }],
        },
        {
          deliveryId: 'd-mallory',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'mallory',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
        },
        {
          deliveryId: 'd-other',
          replyContext: {
            repo: 'other/repo',
            mrId: 8,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'other' }],
        },
      );
      await harness.adapter.tick();
      expect(harness.createCalls.map((c) => c.body)).toEqual(['ok', 'other']);
      expect(harness.plane.receipts).toEqual(
        expect.arrayContaining([
          {
            deliveryId: 'd-bob',
            receipt: expect.objectContaining({ outcome: 'accepted' }),
          },
          { deliveryId: 'd-mallory', receipt: { outcome: 'rejected' } },
          {
            deliveryId: 'd-other',
            receipt: expect.objectContaining({ outcome: 'accepted' }),
          },
        ]),
      );
      await harness.adapter.disconnect();
    });

    it('enforces "*" as a default sender list, not a group wildcard, and an empty allowlist denies all', async () => {
      const starOnly = createHarness({
        raw: rawConfig({
          groupPolicy: 'allowlist',
          allowedUsers: ['alice'],
          groups: { '*': { senders: 'open' } },
        }),
      });
      await starOnly.adapter.connect();
      starOnly.plane.outbox.push({
        deliveryId: 'd-star',
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
      });
      await starOnly.adapter.tick();
      expect(starOnly.createCalls).toHaveLength(0);
      expect(starOnly.plane.receipts).toEqual([
        { deliveryId: 'd-star', receipt: { outcome: 'rejected' } },
      ]);
      await starOnly.adapter.disconnect();

      const starSender = createHarness({
        raw: rawConfig({
          groupPolicy: 'open',
          allowedUsers: ['alice'],
          groups: {
            '*': { senders: 'allowlist', allowedUsers: ['alice'] },
            'test/repo': { senders: 'allowlist', allowedUsers: [] },
          },
        }),
      });
      await starSender.adapter.connect();
      starSender.plane.outbox.push(
        {
          deliveryId: 'd-alice',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
        },
        {
          deliveryId: 'd-repo',
          replyContext: {
            repo: 'other/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
        },
      );
      await starSender.adapter.tick();
      // test/repo's explicit empty allowlist overrides "*" and admits nobody;
      // other/repo is not configured and is rejected before policy.
      expect(starSender.createCalls).toHaveLength(0);
      expect(starSender.plane.receipts.map((r) => r.deliveryId)).toEqual([
        'd-alice',
        'd-repo',
      ]);
      await starSender.adapter.disconnect();
    });

    it('mirrors groupPolicy allowlist groups regardless of top-level allowedUsers', async () => {
      const harness = createHarness({
        raw: rawConfig({
          groupPolicy: 'allowlist',
          allowedUsers: ['mallory'],
          groups: {
            'test/repo': {
              senders: 'allowlist',
              allowedUsers: ['alice'],
            },
          },
        }),
      });
      await harness.adapter.connect();
      expect(harness.plane.registrations[0]).toMatchObject({
        policy: {
          senderPolicy: 'allowlist',
          allowedSenders: ['alice'],
        },
      });
      harness.plane.outbox.push(
        {
          deliveryId: 'd-alice',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'ok' }],
        },
        {
          deliveryId: 'd-mallory',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'mallory',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
        },
      );
      await harness.adapter.tick();
      expect(harness.createCalls.map((c) => c.body)).toEqual(['ok']);
      expect(harness.plane.receipts).toEqual(
        expect.arrayContaining([
          {
            deliveryId: 'd-alice',
            receipt: expect.objectContaining({ outcome: 'accepted' }),
          },
          { deliveryId: 'd-mallory', receipt: { outcome: 'rejected' } },
        ]),
      );
      await harness.adapter.disconnect();
    });

    it('admits open-per-repo group senders with an empty top-level allowedUsers list', async () => {
      const harness = createHarness({
        raw: rawConfig({
          groupPolicy: 'allowlist',
          allowedUsers: [],
          groups: { 'test/repo': { senders: 'open' } },
        }),
      });
      await harness.adapter.connect();
      harness.plane.outbox.push({
        deliveryId: 'd-open',
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'ok' }],
      });
      await harness.adapter.tick();
      expect(harness.createCalls.map((c) => c.body)).toEqual(['ok']);
      expect(harness.plane.receipts).toEqual([
        {
          deliveryId: 'd-open',
          receipt: expect.objectContaining({ outcome: 'accepted' }),
        },
      ]);
      await harness.adapter.disconnect();
    });

    it('uses "*" sender fallback for a configured repo when the repo rule omits senders', async () => {
      const harness = createHarness({
        raw: rawConfig({
          groupPolicy: 'open',
          groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
        }),
      });
      await harness.adapter.connect();
      harness.plane.outbox.push(
        {
          deliveryId: 'd-ok',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'Alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'yes' }],
        },
        {
          deliveryId: 'd-bad',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'bob',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'no' }],
        },
      );
      await harness.adapter.tick();
      expect(harness.createCalls.map((c) => c.body)).toEqual(['yes']);
      expect(harness.plane.receipts).toEqual(
        expect.arrayContaining([
          {
            deliveryId: 'd-ok',
            receipt: expect.objectContaining({ outcome: 'accepted' }),
          },
          { deliveryId: 'd-bad', receipt: { outcome: 'rejected' } },
        ]),
      );
      await harness.adapter.disconnect();
    });
  });

  describe('protocol helpers and plugin wiring', () => {
    it('formats inbound text and renders metadata with injectable view reads', async () => {
      expect(formatAoneInboundText('meta', 'body')).toBe('meta\n\nbody');
      expect(formatAoneInboundText('', 'body')).toBe('body');
      const rendered = await renderAonePromptMetadata({
        template:
          '%repo% !%mr_id% iid=%mr_iid% a=%author% c=%comment_id% t=%title% u=%url% %%',
        repo: 'test/repo',
        mrId: 7,
        mrIid: undefined,
        author: 'alice',
        commentId: 9,
        readView: async () => ({ title: 'T', url: 'U' }),
      });
      expect(rendered).toBe('test/repo !7 iid= a=alice c=9 t=T u=U %');
      const degraded = await renderAonePromptMetadata({
        template: '%title%|%url%',
        repo: 'test/repo',
        mrId: 8,
        author: 'alice',
        commentId: 1,
        readView: async () => {
          throw new Error('forbidden');
        },
        onViewError: vi.fn(),
      });
      expect(degraded).toBe('|');
    });

    it('exposes createManagedAdapter on the extension plugin', () => {
      const harness = createHarness();
      const managed = plugin.createManagedAdapter!({
        name: 'aone-1',
        cwd,
        config: parsedShape(rawConfig()) as ChannelConfig &
          Record<string, unknown>,
        rawConfig: rawConfig(),
        controlPlane: harness.plane,
        proxy: undefined,
      });
      expect(managed).toBeInstanceOf(ManagedAoneAdapter);
    });
  });

  describe('connect and baseline', () => {
    it('registers the lowercase a1 account, creates the ledger with baselineAt, and never persists secrets', async () => {
      const harness = createHarness({
        raw: rawConfig({
          token: 'secret-token-xyz',
          clientSecret: 'secret-client-xyz',
        }),
        config: parsedShape(
          rawConfig({
            token: 'secret-token-xyz',
            clientSecret: 'secret-client-xyz',
          }),
        ),
      });
      await harness.adapter.connect();
      expect(harness.whoamiCalls()).toBe(1);
      expect(harness.plane.registrations).toEqual([
        expect.objectContaining({
          platform: 'aone',
          accountId: 'stubbot',
          accountGeneration: 1,
        }),
      ]);
      expect(harness.adapter.generation).toBe(1);
      const state = harness.state();
      expect(state.version).toBe(1);
      expect(state.generation).toBe(1);
      expect(state.cursor).toEqual({
        baselineAt: new Date(NOW_MS).toISOString(),
        repos: {},
      });
      expect(state.pending).toEqual([]);
      expect(state.outbound).toEqual([]);
      expect(state.recent).toEqual([]);
      const persisted = harness.diskBytes();
      expect(persisted).not.toContain('secret-token-xyz');
      expect(persisted).not.toContain('secret-client-xyz');
      expect(harness.logs.join('\n')).not.toContain('secret-token-xyz');
      expect(harness.adapter.stateFile).toMatch(
        /\/channels\/[^/]+\/aone-[0-9a-f]{16}\/managed-state-[0-9a-f]{16}\.json$/,
      );
      await expect(harness.adapter.connect()).rejects.toThrow(
        /already connected/,
      );
      await harness.adapter.disconnect();
      expect(harness.plane.disconnected).toBe(1);
      expect(harness.lockReleased()).toBe(1);
    });

    it('refuses a second instance lock, invalid identity, and logs a rewritten pollInterval', async () => {
      const locked = createHarness();
      locked.setFailLock(true);
      await expect(locked.adapter.connect()).rejects.toThrow(
        /owned by another process/,
      );
      expect(locked.plane.registrations).toHaveLength(0);

      const badIdentity = createHarness();
      badIdentity.setWhoami(async () => '  ');
      await expect(badIdentity.adapter.connect()).rejects.toThrow(
        /invalid account/,
      );
      const controlIdentity = createHarness();
      controlIdentity.setWhoami(async () => 'bot\nnext');
      await expect(controlIdentity.adapter.connect()).rejects.toThrow(
        /invalid account/,
      );

      const clamped = createHarness({
        raw: rawConfig({ pollInterval: 5 }),
      });
      await clamped.adapter.connect();
      expect(
        clamped.logs.some(
          (line) =>
            line.includes('pollInterval 5') && line.includes('using 2000 ms'),
        ),
      ).toBe(true);
      await clamped.adapter.disconnect();
    });

    it('baselines the first observation without replay and prunes cursor keys for removed repos', async () => {
      const first = createHarness({
        raw: rawConfig({ repos: ['test/repo', 'old/repo'] }),
      });
      first.setEvents((repo) =>
        repo === 'test/repo'
          ? [makeEvent(300), makeEvent(200)]
          : [makeEvent(400)],
      );
      await first.adapter.connect();
      await first.adapter.tick();
      let state = first.state();
      expect(state.cursor.repos).toEqual({
        'test/repo': 300,
        'old/repo': 400,
      });
      expect(state.cursor.lastPoll).toEqual({
        'test/repo': new Date(NOW_MS).toISOString(),
        'old/repo': new Date(NOW_MS).toISOString(),
      });
      expect(first.plane.submitted).toHaveLength(0);
      expect(first.logs).toEqual([]);
      await first.adapter.disconnect();

      const second = createHarness({
        raw: rawConfig({ repos: ['test/repo'] }),
      });
      await second.adapter.connect();
      state = second.state();
      expect(state.cursor.repos).toEqual({ 'test/repo': 300 });
      expect(Object.keys(state.cursor.lastPoll ?? {})).toEqual(['test/repo']);
      await second.adapter.disconnect();
    });

    it('rolls back the baseline cursor when the baseline persist fails and retries next tick', async () => {
      const harness = createHarness();
      harness.setEvents(() => [makeEvent(300), makeEvent(200)]);
      await harness.adapter.connect();
      const save = vi
        .spyOn(ManagedAoneStateStore.prototype, 'save')
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('disk full'), {
            cause: new Error('ENOSPC: no space left on device'),
          });
        });
      await harness.adapter.tick();
      save.mockRestore();
      expect(harness.logs.some((line) => line.includes('ENOSPC'))).toBe(true);
      expect(harness.state().cursor.repos).toEqual({});
      const callsAfterFailure = harness.eventCalls.length;
      await harness.adapter.tick();
      expect(harness.state().cursor.repos).toEqual({ 'test/repo': 300 });
      expect(harness.eventCalls.length).toBeGreaterThan(callsAfterFailure);
      await harness.adapter.disconnect();
    });
  });

  describe('polling, cursors, filters, and metadata', () => {
    it('admits new events in ascending id order, skips filters, advances cursor atomically, and shapes the event', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => [makeEvent(100)]);
      await harness.adapter.tick(); // baseline to 100
      harness.setNow(NOW_MS + 60_000);
      harness.setEvents(() =>
        [
          makeEvent(500, {
            note: { id: 1, note: 'qwen: x', noteable_type: 'Issue' },
          }),
          makeEvent(400, { author: 'StubBot' }),
          makeEvent(300, {
            note: { id: 2, note: 'no prefix', noteable_type: 'MergeRequest' },
          }),
          makeEvent(250, { author: undefined, user: {} }),
          makeEvent(200, {
            author: 'alice',
            note: {
              id: 5001,
              note: 'qwen: hello',
              noteable_type: 'MergeRequest',
            },
          }),
          makeEvent(150, {
            author: 'Bob',
            user: { name: 'Bob', username: 'Bob' },
            note: {
              id: 5002,
              note: 'QWEN: second',
              noteable_type: 'MergeRequest',
            },
            mergeRequest: { id: 99, iid: 7 },
          }),
          makeEvent(100),
        ].reverse(),
      );
      await harness.adapter.tick();
      let state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(500);
      expect(state.pending).toHaveLength(2);
      expect(state.pending.map((entry) => entry.eventId)).toEqual([
        'aone:150',
        'aone:200',
      ]);
      expect(state.cursor.lastPoll?.['test/repo']).toBe(
        new Date(NOW_MS + 60_000).toISOString(),
      );
      // Events are admitted on the following tick's resubmit pass.
      await harness.adapter.tick();
      expect(harness.plane.submitted.map((e) => e.platformEventId)).toEqual([
        'aone:150',
        'aone:200',
      ]);
      const [bob, alice] = harness.plane.submitted;
      expect(bob).toMatchObject({
        accountGeneration: 1,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: 'test/repo',
          threadId: 'mr:99',
        },
        senderId: 'bob',
        chatId: 'test/repo',
        threadId: 'mr:99',
        subject: null,
        attachments: [],
        replyContext: {
          repo: 'test/repo',
          mrId: 99,
          senderId: 'bob',
          commentId: '5002',
        },
      });
      expect(bob!.text).toBe(
        'Aone CR test/repo !99 (iid 7) | author: bob | comment: 5002\n\nsecond',
      );
      expect(alice!.replyContext).toEqual({
        repo: 'test/repo',
        mrId: 30825167,
        senderId: 'alice',
        commentId: '5001',
      });
      expect(alice!.text).toBe(
        'Aone CR test/repo !30825167 (iid 1736615) | author: alice | comment: 5001\n\nhello',
      );
      state = harness.state();
      expect(state.pending).toEqual([]);
      expect(state.recent).toEqual(
        expect.arrayContaining(['aone:150', 'aone:200']),
      );
      // Window computed once per tick with local calendar dates.
      const date = new Date(NOW_MS + 60_000);
      const since = new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate() - 3,
      );
      expect(harness.eventCalls.at(-2)).toMatchObject({
        repo: 'test/repo',
        since: localAoneDate(since),
        until: localAoneDate(date),
      });
      await harness.adapter.disconnect();
    });

    it('skips every malformed/non-triggering event and advances the cursor with a durable write', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick(); // baseline 0
      harness.setEvents(() => [
        makeEvent(60, {
          note: { id: 1, note: 'qwen:', noteable_type: 'MergeRequest' },
        }),
        makeEvent(50, {
          note: { id: 2, note: 42, noteable_type: 'MergeRequest' },
        }),
        makeEvent(40, { mergeRequest: { id: undefined } }),
        makeEvent(30, {
          createdAt: new Date(NOW_MS - 10 * 24 * 3600 * 1000).toISOString(),
        }),
        makeEvent(20, { createdAt: 'nope' }),
        makeEvent(10, { author: 'StubBot' }),
      ]);
      await harness.adapter.tick();
      const state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(60);
      expect(state.pending).toEqual([]);
      expect(harness.plane.submitted).toEqual([]);
      expect(
        harness.logs.some((line) => line.includes('unparseable createdAt')),
      ).toBe(true);
      await harness.adapter.disconnect();
    });

    it('dedupes ids across pages, pages newest-first until the cursor, and respects the dispatch budget', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => [makeEvent(50)]);
      await harness.adapter.tick(); // baseline 50

      // Page 1: ids 150..51 (all triggers skipped: non-MR, 100 events full page);
      // page 2 repeats boundary id 51 and ends at cursor 50.
      const page1 = Array.from({ length: 100 }, (_, i) =>
        makeEvent(150 - i, {
          note: { id: i, note: 'x', noteable_type: 'Issue' },
        }),
      );
      const page2 = [
        makeEvent(51, {
          note: { id: 1, note: 'x', noteable_type: 'Issue' },
        }),
        makeEvent(50),
      ];
      harness.setEvents((_repo, page) => (page === 1 ? page1 : page2));
      await harness.adapter.tick();
      let state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(150);
      expect(state.pending).toEqual([]);
      expect(harness.eventCalls.filter((c) => c.page === 2)).toHaveLength(1);

      // Budget: 105 fresh skipped events drain only the oldest 100 per tick.
      const fresh = Array.from({ length: 105 }, (_, i) =>
        makeEvent(200 + i, {
          note: { id: i, note: 'x', noteable_type: 'Issue' },
        }),
      );
      const freshDesc = [...fresh].reverse();
      harness.setEvents((_repo, page) =>
        freshDesc.slice((page - 1) * 100, page * 100),
      );
      harness.setNow(NOW_MS + 120_000);
      await harness.adapter.tick();
      state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(299);
      // Incomplete drain does not advance lastPoll.
      expect(state.cursor.lastPoll?.['test/repo']).toBe(
        new Date(NOW_MS).toISOString(),
      );
      harness.setNow(NOW_MS + 180_000);
      await harness.adapter.tick();
      state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(304);
      expect(state.cursor.lastPoll?.['test/repo']).toBe(
        new Date(NOW_MS + 180_000).toISOString(),
      );
      expect(AONE_DISPATCH_BUDGET).toBe(100);
      await harness.adapter.disconnect();
    });

    it('throws and leaves the cursor untouched on the platform max page boundary', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick(); // baseline 0
      harness.setEvents((_repo, page) =>
        Array.from({ length: 100 }, (_, i) =>
          makeEvent(10_000 - (page - 1) * 100 - i, {
            note: { id: i, note: 'x', noteable_type: 'Issue' },
          }),
        ),
      );
      await harness.adapter.tick();
      expect(harness.state().cursor.repos['test/repo']).toBe(0);
      expect(
        harness.logs.some((line) =>
          line.includes('exceeds the platform window'),
        ),
      ).toBe(true);
      await harness.adapter.disconnect();
    });

    it('stops consuming when pending is full without advancing the cursor, then drains later', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick(); // baseline 0
      harness.setEvents(() =>
        Array.from({ length: MANAGED_AONE_PENDING_LIMIT + 5 }, (_, i) =>
          makeEvent(i + 1),
        ),
      );
      harness.setNow(NOW_MS + 60_000);
      await harness.adapter.tick();
      let state = harness.state();
      expect(state.pending).toHaveLength(MANAGED_AONE_PENDING_LIMIT);
      expect(state.cursor.repos['test/repo']).toBe(MANAGED_AONE_PENDING_LIMIT);
      expect(state.cursor.lastPoll?.['test/repo']).toBe(
        new Date(NOW_MS).toISOString(),
      );
      const fetchCalls = harness.eventCalls.length;

      // While the pending table is full and submissions stay transiently
      // refused, pollInbound does not even fetch.
      harness.plane.refuseSubmit = { status: 503 };
      await harness.adapter.tick();
      expect(harness.eventCalls.length).toBe(fetchCalls);
      expect(
        harness.logs.some((line) => line.includes('no durable claim slot')),
      ).toBe(true);
      harness.plane.refuseSubmit = undefined;
      harness.setNow(NOW_MS + 120_000);
      await harness.adapter.tick(); // submits 32, then polls remaining 5
      state = harness.state();
      expect(state.pending).toHaveLength(5);
      expect(state.cursor.repos['test/repo']).toBe(
        MANAGED_AONE_PENDING_LIMIT + 5,
      );
      await harness.adapter.tick();
      expect(harness.plane.submitted).toHaveLength(
        MANAGED_AONE_PENDING_LIMIT + 5,
      );
      await harness.adapter.disconnect();
    });

    it('rolls back pending/cursor/recent when an event persist fails and stops that repo', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick(); // baseline 0
      harness.setEvents(() => [makeEvent(20), makeEvent(10)]);
      const save = vi
        .spyOn(ManagedAoneStateStore.prototype, 'save')
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('disk full'), {
            cause: new Error('ENOSPC: no space left on device'),
          });
        });
      await harness.adapter.tick();
      save.mockRestore();
      let state = harness.state();
      expect(state.pending).toEqual([]);
      expect(state.cursor.repos['test/repo']).toBe(0);
      expect(state.recent).toEqual([]);
      expect(harness.logs.some((line) => line.includes('ENOSPC'))).toBe(true);
      // Next tick re-fetches both events and stages them.
      await harness.adapter.tick();
      state = harness.state();
      expect(state.pending.map((p) => p.eventId)).toEqual([
        'aone:10',
        'aone:20',
      ]);
      expect(state.cursor.repos['test/repo']).toBe(20);
      await harness.adapter.disconnect();
    });

    it('rolls back a skipped event cursor/recent when persist fails', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick();
      harness.setEvents(() => [
        makeEvent(10, {
          note: { id: 1, note: 'x', noteable_type: 'Issue' },
        }),
      ]);
      const save = vi
        .spyOn(ManagedAoneStateStore.prototype, 'save')
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('disk full'), {
            cause: new Error('ENOSPC'),
          });
        });
      await harness.adapter.tick();
      save.mockRestore();
      let state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(0);
      expect(state.recent).toEqual([]);
      await harness.adapter.tick();
      state = harness.state();
      expect(state.cursor.repos['test/repo']).toBe(10);
      expect(state.recent).toContain('aone:10');
      await harness.adapter.disconnect();
    });

    it('dedupes against pending and recent windows before staging', async () => {
      const harness = createHarness();
      const store = new ManagedAoneStateStore(
        'aone-1',
        cwd,
        'stubbot',
        DESTINATION_KEY,
      );
      const baseEvent = (id: string): ManagedInboundEvent => ({
        accountGeneration: 1,
        platformEventId: id,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: 'test/repo',
          threadId: 'mr:7',
        },
        senderId: 'alice',
        chatId: 'test/repo',
        threadId: 'mr:7',
        subject: null,
        text: 'old',
        attachments: [],
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
      });
      store.save({
        version: 1,
        generation: 1,
        cursor: {
          baselineAt: new Date(NOW_MS - 1000).toISOString(),
          repos: { 'test/repo': 0 },
        },
        pending: [
          {
            eventId: 'aone:10',
            event: baseEvent('aone:10'),
            repo: 'test/repo',
          },
        ],
        outbound: [],
        recent: ['aone:20'],
      });
      await harness.adapter.connect();
      harness.plane.refuseSubmit = { status: 503 };
      harness.setEvents(() => [
        makeEvent(20, {
          note: { id: 1, note: 'qwen: x', noteable_type: 'MergeRequest' },
        }),
        makeEvent(10, {
          note: { id: 2, note: 'qwen: x', noteable_type: 'MergeRequest' },
        }),
      ]);
      await harness.adapter.tick();
      const state = harness.state();
      // Neither duplicate id staged a second claim; both cursors advanced.
      expect(state.pending).toHaveLength(1);
      expect(state.cursor.repos['test/repo']).toBe(20);
      await harness.adapter.disconnect();
    });

    it('renders promptTemplate metadata (with %% and %title%/%url%), caches views per tick, and degrades on failure', async () => {
      const harness = createHarness({
        raw: rawConfig({
          promptTemplate:
            'T=%title% U=%url% R=%repo% M=%mr_id% I=%mr_iid% A=%author% C=%comment_id% 100%% %unknown%',
        }),
      });
      await harness.adapter.connect();
      harness.setEvents(() => []);
      await harness.adapter.tick(); // baseline 0
      harness.setEvents(() => [
        makeEvent(30, {
          note: { id: 3, note: 'qwen: b', noteable_type: 'MergeRequest' },
        }),
        makeEvent(20, {
          note: { id: 2, note: 'qwen: a', noteable_type: 'MergeRequest' },
        }),
      ]);
      await harness.adapter.tick();
      expect(harness.viewCalls).toHaveLength(1);
      await harness.adapter.tick();
      const [first, second] = harness.plane.submitted;
      expect(first!.text).toBe(
        'T=Stub MR 30825167 U=https://code.alibaba-inc.com/test/repo/codereview/30825167 R=test/repo M=30825167 I=1736615 A=alice C=2 100% %unknown%\n\na',
      );
      expect(second!.text).toBe(
        'T=Stub MR 30825167 U=https://code.alibaba-inc.com/test/repo/codereview/30825167 R=test/repo M=30825167 I=1736615 A=alice C=3 100% %unknown%\n\nb',
      );

      // Next tick clears the view cache and fetches once more.
      harness.setEvents(() => [
        makeEvent(40, {
          note: { id: 4, note: 'qwen: c', noteable_type: 'MergeRequest' },
        }),
      ]);
      await harness.adapter.tick();
      expect(harness.viewCalls).toHaveLength(2);

      // View failure degrades metadata only; two events on the same failing
      // MR are negative-cached to one view call per tick.
      harness.setView(() => {
        throw new AoneCommandError('forbidden\nline');
      });
      harness.setEvents(() => [
        makeEvent(60, {
          mergeRequest: { id: 9, iid: 9 },
          note: { id: 6, note: 'qwen: f', noteable_type: 'MergeRequest' },
        }),
        makeEvent(50, {
          mergeRequest: { id: 9, iid: 9 },
          note: { id: 5, note: 'qwen: e', noteable_type: 'MergeRequest' },
        }),
      ]);
      const viewsBefore = harness.viewCalls.length;
      await harness.adapter.tick();
      expect(harness.viewCalls.length).toBe(viewsBefore + 1);
      expect(
        harness.logs.some((line) =>
          line.includes('Managed Aone fetchView failed (metadata only)'),
        ),
      ).toBe(true);
      await harness.adapter.tick();
      const failedTexts = harness.plane.submitted.slice(-2).map((e) => e.text);
      expect(
        failedTexts.every((text) => text.startsWith('T= U= R=test/repo')),
      ).toBe(true);
      await harness.adapter.disconnect();
    });

    it('logs per-repo poll failures sanitized and keeps polling the remaining repos', async () => {
      const harness = createHarness({
        raw: rawConfig({ repos: ['bad/repo', 'good/repo'] }),
      });
      await harness.adapter.connect();
      harness.setEvents((repo) => {
        if (repo === 'bad/repo') {
          throw new AoneCommandError('SYSTEM_FORBIDDEN_ERROR\nsecond line');
        }
        return [makeEvent(100)];
      });
      await harness.adapter.tick();
      const state = harness.state();
      expect(state.cursor.repos).toMatchObject({ 'good/repo': 100 });
      expect(
        harness.logs.some((line) =>
          line.includes('Managed Aone poll failed for bad/repo'),
        ),
      ).toBe(true);
      expect(harness.logs.join('\n')).not.toContain('\nsecond line');
      await harness.adapter.disconnect();
    });
  });

  describe('outbox and failure classification', () => {
    it('posts accepted multi-segment deliveries write-once with provider ids and prepared-message fallback', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.setCreate((_repo, mrId, body) =>
        body === 'fallback' ? undefined : { id: 9000 + Number(mrId) },
      );
      harness.plane.outbox.push({
        deliveryId: 'd-ok',
        replyContext: {
          repo: 'TEST/REPO',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [
          { ordinal: 0, segmentId: 's0', text: 'first' },
          { ordinal: 1, segmentId: 's1', text: 'fallback' },
        ],
      });
      await harness.adapter.tick();
      expect(harness.createCalls).toEqual([
        { repo: 'test/repo', mrId: '7', body: 'first' },
        { repo: 'test/repo', mrId: '7', body: 'fallback' },
      ]);
      expect(harness.plane.receipts).toEqual([
        {
          deliveryId: 'd-ok',
          receipt: expect.objectContaining({
            outcome: 'accepted',
            ordinal: 0,
            providerMessageId: '9007',
            acceptedAt: NOW_MS,
          }),
        },
        {
          deliveryId: 'd-ok',
          receipt: expect.objectContaining({
            outcome: 'accepted',
            ordinal: 1,
          }),
        },
      ]);
      const fallbackId = harness.plane.receipts[1]!.receipt;
      expect(
        fallbackId.outcome === 'accepted' &&
          fallbackId.providerMessageId.length > 0,
      ).toBe(true);
      expect(harness.state().outbound).toEqual([]);
      await harness.adapter.disconnect();
    });

    it('passes the prepared messageId to deps.postComment', async () => {
      const harness = createHarness();
      const messages: string[] = [];
      const postComment = vi.fn(
        async (
          _repo: string,
          _mrId: number,
          _body: string,
          messageId: string,
        ) => {
          messages.push(messageId);
          return { id: 55 };
        },
      );
      const adapter = new ManagedAoneAdapter({
        name: 'aone-post',
        cwd,
        config: parsedShape(rawConfig()),
        rawConfig: rawConfig(),
        controlPlane: harness.plane,
        deps: { ...harness.deps, postComment },
        pollLoop: false,
      });
      await adapter.connect();
      harness.plane.outbox.push({
        deliveryId: 'd-msg',
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'hello' }],
      });
      await adapter.tick();
      expect(postComment).toHaveBeenCalledWith(
        'test/repo',
        7,
        'hello',
        expect.stringMatching(/^[0-9a-f-]{36}$/),
      );
      expect(messages).toHaveLength(1);
      expect(harness.plane.receipts[0]?.receipt).toMatchObject({
        outcome: 'accepted',
        providerMessageId: '55',
      });
      await adapter.disconnect();
    });

    it('rejects blank text before posting and never re-sends on error (unknown)', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      harness.plane.outbox.push(
        {
          deliveryId: 'd-blank',
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: '   \n\t' }],
        },
        {
          deliveryId: 'd-bad-repo',
          replyContext: {
            repo: 'other/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'x' }],
        },
        {
          deliveryId: 'd-bad-mr',
          replyContext: {
            repo: 'test/repo',
            mrId: 0,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'x' }],
        },
      );
      await harness.adapter.tick();
      expect(harness.createCalls).toHaveLength(0);
      expect(harness.plane.receipts).toEqual([
        { deliveryId: 'd-blank', receipt: { outcome: 'rejected' } },
        { deliveryId: 'd-bad-repo', receipt: { outcome: 'rejected' } },
        { deliveryId: 'd-bad-mr', receipt: { outcome: 'rejected' } },
      ]);

      const failures = [
        new AoneCommandError('auth failed'),
        new AoneCliUnavailableError('a1 not installed'),
        Object.assign(new Error('timed out after 20s'), { killed: true }),
        new Error('boom'),
      ];
      for (let i = 0; i < failures.length; i++) {
        const failure = failures[i]!;
        harness.setCreate(() => {
          throw failure;
        });
        harness.plane.outbox.push({
          deliveryId: `d-fail-${i}`,
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: `fail ${i}` }],
        });
        await harness.adapter.tick();
        const receipt = harness.plane.receipts.at(-1);
        expect(receipt).toEqual({
          deliveryId: `d-fail-${i}`,
          receipt: { outcome: 'unknown' },
        });
      }
      // Exactly one write call per failed delivery: no retry/backoff.
      expect(
        harness.createCalls.filter((c) => c.body.startsWith('fail ')),
      ).toHaveLength(failures.length);
      await harness.adapter.disconnect();
    });

    it('classifies a1 error object shapes, ENOENT, and timeouts from the default transport as unknown', async () => {
      const harness = createHarness();
      await harness.adapter.connect();
      const execErrors: Array<() => Promise<{ stdout: string }>> = [
        async () => ({
          stdout: JSON.stringify({
            schemaVersion: 'a1.error/v1',
            message: '没有权限',
          }),
        }),
        async () => {
          throw {
            code: 1,
            stdout: JSON.stringify({
              schemaVersion: 'a1.error/v1',
              message: 'SYSTEM_FORBIDDEN_ERROR',
            }),
            stderr: '',
          };
        },
        async () => {
          throw { code: 'ENOENT' };
        },
        async () => {
          throw { killed: true, stderr: '' };
        },
        async () => ({ stdout: 'not json' }),
      ];
      for (let i = 0; i < execErrors.length; i++) {
        const failure = execErrors[i]!;
        const realDeps = createManagedAoneDeps({
          lock: async () => async () => undefined,
          whoami: async () => 'stubbot',
        });
        const adapter = new ManagedAoneAdapter({
          name: `aone-exec-${i}`,
          cwd,
          config: parsedShape(rawConfig()),
          rawConfig: rawConfig(),
          controlPlane: harness.plane,
          deps: realDeps,
          pollLoop: false,
        });
        await adapter.connect();
        setA1ExecForTest(async (args) => {
          if (args[0] === 'repo' && args[2] === 'comment') {
            return failure();
          }
          return { stdout: '[]' };
        });
        harness.plane.outbox.push({
          deliveryId: `d-exec-${i}`,
          replyContext: {
            repo: 'test/repo',
            mrId: 7,
            senderId: 'alice',
            commentId: '1',
          },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'hello' }],
        });
        await adapter.tick();
        expect(
          harness.plane.receipts.find((r) => r.deliveryId === `d-exec-${i}`)
            ?.receipt,
        ).toEqual({ outcome: 'unknown' });
        await adapter.disconnect();
      }
      setA1ExecForTest();
      await harness.adapter.disconnect();
    });

    it('contains transient orphan receipt refusals so later deliveries are not starved, and replays without re-sending', async () => {
      const first = createHarness();
      await first.adapter.connect();
      first.plane.refuseReceipt = (id) =>
        id === 'd-stuck' ? { status: 503 } : undefined;
      first.plane.outbox.push({
        deliveryId: 'd-stuck',
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'stuck' }],
      });
      await first.adapter.tick();
      expect(first.createCalls.map((c) => c.body)).toEqual(['stuck']);
      expect(first.state().outbound).toHaveLength(1);
      await first.adapter.disconnect();

      const second = createHarness({ plane: new FakeControlPlane() });
      second.plane.destinationKey = DESTINATION_KEY;
      second.plane.refuseReceipt = (id) =>
        id === 'd-stuck' ? { status: 503 } : undefined;
      await second.adapter.connect();
      second.plane.outbox.push({
        deliveryId: 'd-next',
        replyContext: {
          repo: 'test/repo',
          mrId: 8,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'next' }],
      });
      await second.adapter.tick();
      expect(second.createCalls.map((c) => c.body)).toEqual(['next']);
      expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual([
        'd-next',
      ]);
      second.plane.refuseReceipt = undefined;
      await second.adapter.tick();
      // d-stuck is replayed as an accepted receipt, never re-posted.
      expect(second.createCalls.map((c) => c.body)).toEqual(['next']);
      expect(
        second.plane.receipts.find((r) => r.deliveryId === 'd-stuck')?.receipt,
      ).toMatchObject({ outcome: 'accepted' });
      await second.adapter.disconnect();
    });

    it('stops writing and advancing the cursor after ownership loss and skips disconnect', async () => {
      const harness = createHarness();
      harness.setEvents(() => []);
      await harness.adapter.connect();
      await harness.adapter.tick(); // baseline 0 and lastPoll write
      const before = harness.diskBytes();
      harness.compromise();
      expect(
        harness.logs.some((line) => line.includes('ownership was lost')),
      ).toBe(true);
      harness.setEvents(() => [makeEvent(10)]);
      harness.plane.outbox.push({
        deliveryId: 'd-after',
        replyContext: {
          repo: 'test/repo',
          mrId: 7,
          senderId: 'alice',
          commentId: '1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'after' }],
      });
      await harness.adapter.tick();
      expect(harness.diskBytes()).toBe(before);
      expect(harness.createCalls).toHaveLength(0);
      await harness.adapter.disconnect();
      expect(harness.plane.disconnected).toBe(0);
      expect(harness.lockReleased()).toBe(1);
    });
  });
});
