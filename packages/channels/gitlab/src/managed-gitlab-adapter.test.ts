/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import type { GitlabTargetType, GitlabTodo } from './gitlab-protocol.js';
import {
  ManagedGitlabAdapter,
  gitlabSettings,
  type GitlabSendFailure,
  type ManagedGitlabAdapterDeps,
  type ManagedGitlabClient,
} from './managed-gitlab-adapter.js';
import { MANAGED_GITLAB_PENDING_LIMIT } from './managed-state.js';

function makeTodo(
  id: number,
  overrides: {
    action_name?: string;
    target_type?: string;
    body?: string;
    target_url?: string;
    projectPath?: string;
    authorUsername?: string;
    iid?: number;
    title?: string;
  } = {},
): GitlabTodo {
  const projectPath = overrides.projectPath ?? 'Owner/Repo';
  const targetType = overrides.target_type ?? 'Issue';
  const iid = overrides.iid ?? 42;
  const urlSegment =
    targetType === 'MergeRequest' ? 'merge_requests' : 'issues';
  return {
    id,
    action_name: overrides.action_name ?? 'mentioned',
    target_type: targetType,
    body: overrides.body ?? `@qwen-bot please check #${id}`,
    target_url:
      overrides.target_url ??
      `https://gitlab.example.com/${projectPath}/-/${urlSegment}/${iid}#note_${id + 1000}`,
    state: 'pending',
    project: {
      id: 1,
      path_with_namespace: projectPath,
      web_url: `https://gitlab.example.com/${projectPath}`,
    },
    author: {
      id: 2,
      username: overrides.authorUsername ?? 'Alice',
    },
    target: {
      id: 3,
      iid,
      title: overrides.title ?? `Title ${id}`,
    },
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|gl|a1|w1|.';
  registrations: Array<{ platform: string; accountId: string; gen: number }> =
    [];
  admitted: ManagedInboundEvent[] = [];
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  disconnected = 0;
  refuseSubmit?: { status: number; code?: string };
  refuseReceipt?: { status: number; code?: string };
  onSubmitInbound?: () => Promise<void>;
  private identity?: { platform: string; accountId: string };

  async register(req: {
    platform: string;
    accountId: string;
    accountGeneration: number;
  }): Promise<void> {
    if (this.identity) {
      if (
        this.identity.platform !== req.platform ||
        this.identity.accountId !== req.accountId
      ) {
        throw Object.assign(new Error('channel_identity_conflict'), {
          status: 409,
          code: 'channel_identity_conflict',
        });
      }
    } else {
      this.identity = {
        platform: req.platform,
        accountId: req.accountId,
      };
    }
    this.registrations.push({
      platform: req.platform,
      accountId: req.accountId,
      gen: req.accountGeneration,
    });
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    if (this.refuseSubmit) {
      throw Object.assign(new Error(`HTTP ${this.refuseSubmit.status}`), {
        status: this.refuseSubmit.status,
        code: this.refuseSubmit.code,
      });
    }
    if (this.onSubmitInbound) await this.onSubmitInbound();
    this.admitted.push(event);
    return {
      inputId: `in-${event.platformEventId}`,
      sessionId: 'sess-1',
      replayed: false,
    };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    if (this.refuseReceipt) {
      throw Object.assign(new Error(`HTTP ${this.refuseReceipt.status}`), {
        status: this.refuseReceipt.status,
        code: this.refuseReceipt.code,
      });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: 'delivered' };
  }
}

describe('ManagedGitlabAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'gitlab-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'gitlab-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(
    configOverrides: Record<string, unknown> = {},
    rawConfigOverrides?: Record<string, unknown>,
    options: { plane?: FakeControlPlane } = {},
  ) {
    const plane = options.plane ?? new FakeControlPlane();
    const todosQueue: GitlabTodo[][] = [];
    const createdNotes: Array<{
      projectPath: string;
      targetType: GitlabTargetType;
      iid: number;
      body: string;
    }> = [];
    const markedDone: number[] = [];
    const logs: string[] = [];
    let descriptions: Record<string, string | Error> = {};
    let noteFail: GitlabSendFailure | Error | undefined;
    let markDoneFail = false;
    let triggerCompromise: (() => void) | undefined;
    let noteSeq = 500;

    const client: ManagedGitlabClient = {
      resolveIdentity: vi.fn(async () => 'qwen-bot'),
      listPendingTodos: vi.fn(async () => todosQueue.shift() ?? []),
      getTargetDescription: vi.fn(async (projectPath, targetType, iid) => {
        const key = `${projectPath}:${targetType}:${iid}`;
        const val = descriptions[key];
        if (val instanceof Error) throw val;
        return val ?? '';
      }),
      createNote: vi.fn(async (projectPath, targetType, iid, body) => {
        if (noteFail) throw noteFail;
        createdNotes.push({ projectPath, targetType, iid, body });
        noteSeq += 1;
        return { id: String(noteSeq) };
      }),
      markTodoDone: vi.fn(async (todoId) => {
        if (markDoneFail) throw new Error('mark_as_done failed');
        markedDone.push(todoId);
      }),
      disconnect: vi.fn(),
    };

    const deps: ManagedGitlabAdapterDeps = {
      createClient: async () => client,
      lock: async (_dir, onCompromised) => {
        triggerCompromise = onCompromised;
        return async () => {};
      },
      now: () => 1700000000000,
      log: (line) => logs.push(line),
    };

    const config: Record<string, unknown> = {
      type: 'gitlab',
      token: 'glpat-secret-never-leak',
      baseUrl: 'https://gitlab.example.com',
      allowedUsers: ['Alice'],
      ...configOverrides,
    };

    const adapter = new ManagedGitlabAdapter({
      name: 'gl',
      cwd,
      config,
      ...(rawConfigOverrides !== undefined
        ? { rawConfig: rawConfigOverrides }
        : {}),
      controlPlane: plane,
      deps,
      pollLoop: false,
    });

    return {
      adapter,
      plane,
      client,
      todosQueue,
      createdNotes,
      markedDone,
      logs,
      setDescriptions: (map: Record<string, string | Error>) => {
        descriptions = map;
      },
      setNoteFail: (err?: GitlabSendFailure | Error) => {
        noteFail = err;
      },
      setMarkDoneFail: (fail: boolean) => {
        markDoneFail = fail;
      },
      compromise: () => triggerCompromise!(),
    };
  }

  it('validates settings, project filters, templates, and rejects pairing/per-project rules', () => {
    expect(() => gitlabSettings({})).toThrow(/token/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', baseUrl: 'ftp://bad.host' }),
    ).toThrow(/http\(s\)/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', baseUrl: 'https://u:p@bad.host' }),
    ).toThrow(/credentials/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', groupPolicy: 'pairing' }),
    ).toThrow(/groupPolicy "pairing"/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', groupPolicy: 'bogus' }),
    ).toThrow(/groupPolicy must be one of/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', groupPolicy: 'allowlist' }),
    ).toThrow(/requires "allowedProjects" or non-empty "groups"/);
    expect(() =>
      gitlabSettings({
        token: 'glpat-1',
        allowedProjects: ['owner/repo'],
        groups: { 'owner/other': {} },
      }),
    ).toThrow(/cannot configure both/);
    expect(() =>
      gitlabSettings({
        token: 'glpat-1',
        groups: { 'owner/repo': { senders: 'open' } },
      }),
    ).toThrow(/per-project sender rules/);
    expect(() =>
      gitlabSettings({
        token: 'glpat-1',
        groups: { 'owner/repo': { allowedUsers: [] } },
      }),
    ).toThrow(/per-project sender rules/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', allowedProjects: [] }),
    ).toThrow(/non-empty array/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', allowedProjects: ['../evil'] }),
    ).toThrow(/invalid project path/);
    expect(() =>
      gitlabSettings({ token: 'glpat-1', action_prompt_template: {} }),
    ).toThrow(/at least one template/);
    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /privatePolicy "pairing"/,
    );

    const parsed = gitlabSettings({
      token: 'glpat-1',
      allowedProjects: ['Org/Sub/Repo', 'org/sub/repo'],
    });
    expect(parsed.projectFilter).toEqual(['org/sub/repo']);
    expect(parsed.actionPromptTemplates['mentioned']).toBeTruthy();

    // "*" in groups is only GroupGate's default config; explicit projects stay
    // in the allowlist, and a wildcard-only allowlist rejects the config.
    const allowlistGroups = gitlabSettings({
      token: 'glpat-1',
      groupPolicy: 'allowlist',
      groups: { '*': { requireMention: true }, 'Org/One': {} },
    });
    expect(allowlistGroups.projectFilter).toEqual(['org/one']);
    expect(() =>
      gitlabSettings({
        token: 'glpat-1',
        groupPolicy: 'allowlist',
        groups: { '*': { requireMention: true } },
      }),
    ).toThrow(/explicit project entries/);
    expect(
      gitlabSettings({
        token: 'glpat-1',
        groups: { '*': {}, 'Org/Two': {} },
      }).projectFilter,
    ).toEqual(['org/two']);
    expect(() =>
      gitlabSettings({
        token: 'glpat-1',
        groups: { '*': {} },
      }),
    ).toThrow(/explicit project entry/);
    expect(
      gitlabSettings({
        token: 'glpat-1',
        groupPolicy: 'open',
        groups: { '*': {} },
      }).projectFilter,
    ).toBeUndefined();
    expect(
      gitlabSettings({
        token: 'glpat-1',
        groupPolicy: 'open',
        groups: { '*': { requireMention: true }, 'Org/One': {} },
      }).projectFilter,
    ).toBeUndefined();
    expect(
      gitlabSettings({
        token: 'glpat-1',
        groupPolicy: 'open',
        allowedProjects: ['org/one'],
      }).projectFilter,
    ).toBeUndefined();

    // Legacy parseChannelConfig injects groupPolicy:'disabled' and groups:{};
    // passing rawConfig without groupPolicy keeps the adapter open to projects.
    const fromParsed = setup(
      {
        groupPolicy: 'disabled',
        groups: {},
        privatePolicy: 'allowlist',
        senderPolicy: 'allowlist',
        allowedUsers: ['Alice'],
      },
      {
        type: 'gitlab',
        token: 'glpat-secret-never-leak',
        baseUrl: 'https://gitlab.example.com',
        allowedUsers: ['Alice'],
      },
    );
    expect(fromParsed.adapter.settings.projectFilter).toBeUndefined();
    expect(fromParsed.adapter.policy.senderPolicy).toBe('allowlist');
    expect(fromParsed.adapter.policy.allowedSenders).toEqual(['alice']);
  });

  it('registers host/username without leaking PAT, initializes cursor without replaying old todos, and admits new todos in ascending order', async () => {
    const { adapter, plane, todosQueue, markedDone, logs } = setup({
      allowedProjects: ['owner/repo'],
    });

    await adapter.connect();
    expect(plane.registrations).toEqual([
      { platform: 'gitlab', accountId: 'gitlab.example.com/qwen-bot', gen: 1 },
    ]);
    expect(adapter.stateFile).not.toContain('glpat-secret-never-leak');
    expect(readFileSync(adapter.stateFile, 'utf8')).not.toContain(
      'glpat-secret-never-leak',
    );

    // First tick initializes cursor to highest pre-existing todo (50) without admitting or marking done.
    todosQueue.push([makeTodo(50), makeTodo(20)]);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    const afterInit = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterInit.cursor).toEqual({
      initialized: true,
      initialTodoId: 50,
      lastTodoId: 50,
      dispatchedTodos: [],
      skippedTodos: [],
    });

    // Second tick receives new todos out of order plus skipped cases.
    todosQueue.push([
      makeTodo(57, {
        target_type: 'MergeRequest',
        iid: 9,
        body: '@qwen-bot review MR',
      }),
      makeTodo(51, {
        body: '@qwen-bot first issue',
        title: 'Fix [SYSTEM] bug\nline',
      }),
      makeTodo(52, { authorUsername: 'qwen-bot' }), // bot self
      makeTodo(53, { target_type: 'DesignManagement::Design' }), // non Issue/MR
      makeTodo(54, { action_name: 'build_failed' }), // unmatched template
      makeTodo(55, { projectPath: 'Other/Project' }), // disallowed project
      makeTodo(56, { authorUsername: 'Mallory' }), // disallowed sender
      makeTodo(58, { body: '@qwen-bot   ' }), // empty after mention strip
    ]);
    await adapter.tick();

    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:51',
      'gitlab:todo:57',
    ]);
    expect(plane.admitted[0]?.scope).toEqual({
      kind: 'chat_thread',
      senderId: null,
      chatId: 'owner/repo',
      threadId: 'issue:42',
    });
    expect(plane.admitted[0]?.replyContext).toEqual({
      projectPath: 'Owner/Repo',
      targetType: 'issue',
      iid: 42,
      senderId: 'alice',
    });
    // Prompt sanitization strips newline and forged start-of-line tags from metadata.
    expect(plane.admitted[0]?.text).not.toContain('bug\nline');
    expect(plane.admitted[0]?.text).toContain('first issue');
    expect(plane.admitted[1]?.scope).toEqual({
      kind: 'chat_thread',
      senderId: null,
      chatId: 'owner/repo',
      threadId: 'mr:9',
    });
    // Only admitted todos are marked done; skipped todos are untouched on GitLab.
    expect(markedDone).toEqual([51, 57]);
    expect(logs.some((l) => l.includes('other/project is not allowed'))).toBe(
      true,
    );
    expect(logs.some((l) => l.includes('sender mallory is not allowed'))).toBe(
      true,
    );

    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.skippedTodos,
    ).toEqual([52, 53, 54, 55, 56, 58]);

    // Re-listing a previously skipped project- or sender-disallowed todo does
    // not re-admit or re-log it.
    todosQueue.push([makeTodo(57), makeTodo(55), makeTodo(56)]);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(2);
    expect(
      logs.filter((line) => line.includes('other/project is not allowed')),
    ).toHaveLength(1);
    expect(
      logs.filter((line) => line.includes('sender mallory is not allowed')),
    ).toHaveLength(1);

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('rolls back skipped-todo persistence and retries without re-logging once saved', async () => {
    const { adapter, logs, todosQueue } = setup({
      allowedProjects: ['owner/repo'],
    });
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick();

    const storeSave = vi
      .spyOn(
        (adapter as unknown as { store: { save: (s: unknown) => void } }).store,
        'save',
      )
      .mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
    todosQueue.push([makeTodo(60, { projectPath: 'Other/Project' })]);
    await adapter.tick();
    storeSave.mockRestore();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor,
    ).toMatchObject({ lastTodoId: 0, skippedTodos: [] });
    expect(
      logs.some((line) => line.includes('could not persist skipped todo')),
    ).toBe(true);

    todosQueue.push([makeTodo(60, { projectPath: 'Other/Project' })]);
    await adapter.tick();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor,
    ).toMatchObject({ lastTodoId: 60, skippedTodos: [60] });
    expect(
      logs.filter((line) => line.includes('other/project is not allowed')),
    ).toHaveLength(2);

    todosQueue.push([makeTodo(60, { projectPath: 'Other/Project' })]);
    await adapter.tick();
    expect(
      logs.filter((line) => line.includes('other/project is not allowed')),
    ).toHaveLength(2);
    await adapter.disconnect();
  });

  it('rolls back dedup-branch cursor advancement when persist fails and advances on retry', async () => {
    const { adapter, logs, todosQueue, plane } = setup({
      allowedProjects: ['owner/repo'],
    });
    mkdirSync(dirname(adapter.stateFile), { recursive: true });
    writeFileSync(
      adapter.stateFile,
      JSON.stringify({
        version: 1,
        generation: 1,
        cursor: {
          initialized: true,
          initialTodoId: 0,
          lastTodoId: 0,
          dispatchedTodos: ['gitlab:todo:5'],
          skippedTodos: [],
        },
        pending: [],
        outbound: [],
      }),
    );
    await adapter.connect();

    const storeSave = vi
      .spyOn(
        (adapter as unknown as { store: { save: (s: unknown) => void } }).store,
        'save',
      )
      .mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
    todosQueue.push([makeTodo(5)]);
    await adapter.tick();
    storeSave.mockRestore();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(
      logs.some((line) =>
        line.includes('could not persist cursor advancement past todo 5'),
      ),
    ).toBe(true);
    expect(plane.admitted).toHaveLength(0);

    todosQueue.push([makeTodo(5)]);
    await adapter.tick();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(5);
    expect(plane.admitted).toHaveLength(0);
    await adapter.disconnect();
  });

  it('recovers a late-visible todo without moving the high-water cursor backwards', async () => {
    const { adapter, plane, todosQueue } = setup({
      allowedProjects: ['owner/repo'],
    });
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick();

    const firstBatch = [
      ...[1, 2, 3, 4].map((id) => makeTodo(id)),
      ...Array.from({ length: 28 }, (_, i) => makeTodo(i + 6)),
    ];
    todosQueue.push(firstBatch);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(32);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(33);

    todosQueue.push([makeTodo(5)]);
    await adapter.tick();
    expect(plane.admitted.map((event) => event.platformEventId)).toContain(
      'gitlab:todo:5',
    );
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(33);
    await adapter.disconnect();
  });

  it('keeps historical pending todos at or below the initialization baseline skipped', async () => {
    const { adapter, plane, todosQueue, markedDone } = setup({
      allowedProjects: ['owner/repo'],
    });
    await adapter.connect();
    todosQueue.push([makeTodo(50), makeTodo(20)]);
    await adapter.tick();

    todosQueue.push([makeTodo(50), makeTodo(20), makeTodo(51)]);
    await adapter.tick();
    expect(plane.admitted.map((event) => event.platformEventId)).toEqual([
      'gitlab:todo:51',
    ]);
    expect(markedDone).toEqual([51]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor,
    ).toMatchObject({
      initialized: true,
      initialTodoId: 50,
      lastTodoId: 51,
    });
    await adapter.disconnect();
  });

  it('keeps explicit allowlisted projects when groups also contains "*" for inbound and outbound paths', async () => {
    const { adapter, plane, todosQueue, createdNotes, markedDone, logs } =
      setup({
        groupPolicy: 'allowlist',
        groups: { '*': { requireMention: true }, 'Org/One': {} },
        allowedUsers: ['alice'],
      });
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick(); // initialize cursor

    todosQueue.push([
      makeTodo(10, { projectPath: 'Org/One', body: '@qwen-bot allowed' }),
      makeTodo(11, { projectPath: 'Org/Two', body: '@qwen-bot denied' }),
    ]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:10',
    ]);
    expect(markedDone).toEqual([10]);
    expect(logs.some((l) => l.includes('org/two is not allowed'))).toBe(true);

    plane.outbox.push(
      {
        deliveryId: 'd-allowed',
        replyContext: {
          projectPath: 'Org/One',
          targetType: 'issue',
          iid: 1,
          senderId: 'alice',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'allowed reply' }],
      },
      {
        deliveryId: 'd-denied',
        replyContext: {
          projectPath: 'Org/Two',
          targetType: 'issue',
          iid: 1,
          senderId: 'alice',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'denied reply' }],
      },
    );
    await adapter.tick();
    expect(createdNotes).toEqual([
      {
        projectPath: 'Org/One',
        targetType: 'issue',
        iid: 1,
        body: 'allowed reply',
      },
    ]);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-allowed',
        receipt: expect.objectContaining({ outcome: 'accepted' }),
      },
      { deliveryId: 'd-denied', receipt: { outcome: 'rejected' } },
    ]);
    await adapter.disconnect();
  });

  it('scopes account identity to the GitLab instance path so another installation cannot claim pending replies', async () => {
    const plane = new FakeControlPlane();
    const first = setup(
      { baseUrl: 'https://gitlab.example.com/a' },
      undefined,
      {
        plane,
      },
    );
    await first.adapter.connect();
    expect(first.adapter.registeredAccountId).toBe(
      'gitlab.example.com/a/qwen-bot',
    );
    await first.adapter.disconnect();

    plane.outbox.push({
      deliveryId: 'd-for-instance-a',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 1,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'for instance A' }],
    });

    const second = setup(
      { baseUrl: 'https://gitlab.example.com/b' },
      undefined,
      { plane },
    );
    await expect(second.adapter.connect()).rejects.toThrow(
      /channel_identity_conflict/,
    );
    expect(second.adapter.registeredAccountId).toBe(
      'gitlab.example.com/b/qwen-bot',
    );
    expect(second.createdNotes).toEqual([]);
    expect(plane.outbox).toHaveLength(1);
    expect(plane.registrations.map((r) => r.accountId)).toEqual([
      'gitlab.example.com/a/qwen-bot',
    ]);
  });

  it('fetches issue description for non-note mentions, holds cursor on transient 503, and skips definitive 404', async () => {
    const { adapter, plane, todosQueue, setDescriptions } = setup();
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick(); // initialize cursor at 0

    const descTodo = makeTodo(10, {
      target_url: 'https://gitlab.example.com/Owner/Repo/-/issues/42',
      body: 'Issue Title Only',
    });
    // Transient 503 on todo 10 holds cursor after admitting earlier staged todo 9 in the same tick.
    const transientErr = Object.assign(new Error('HTTP 503'), {
      definitive: false,
      status: 503,
    });
    setDescriptions({ 'Owner/Repo:issue:42': transientErr });
    todosQueue.push([
      makeTodo(9, { body: '@qwen-bot earlier note' }),
      descTodo,
    ]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:9',
    ]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(9);

    // Once healthy, todo 10 is admitted with the description text.
    setDescriptions({
      'Owner/Repo:issue:42': '@qwen-bot investigate this description',
    });
    todosQueue.push([descTodo]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:9',
      'gitlab:todo:10',
    ]);
    expect(plane.admitted[1]?.text).toContain('investigate this description');

    // Definitive 404 skips unreadable issue without wedging later todos.
    const defErr = Object.assign(new Error('HTTP 404'), {
      definitive: true,
      status: 404,
    });
    setDescriptions({ 'Owner/Repo:issue:99': defErr });
    todosQueue.push([
      makeTodo(11, {
        iid: 99,
        target_url: 'https://gitlab.example.com/Owner/Repo/-/issues/99',
      }),
      makeTodo(12, { body: '@qwen-bot still works' }),
    ]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:9',
      'gitlab:todo:10',
      'gitlab:todo:12',
    ]);
    await adapter.disconnect();
  });

  it('rolls back pending and cursor without calling markTodoDone when persist fails, and stops at pending cap', async () => {
    const { adapter, plane, todosQueue, markedDone } = setup();
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick(); // initialize cursor at 0

    // Hold submissions so pending stays populated.
    plane.refuseSubmit = { status: 503 };
    const batch = Array.from(
      { length: MANAGED_GITLAB_PENDING_LIMIT + 3 },
      (_, i) => makeTodo(i + 1),
    );
    todosQueue.push(batch);
    await adapter.tick();
    const afterCap = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterCap.pending).toHaveLength(MANAGED_GITLAB_PENDING_LIMIT);
    expect(afterCap.cursor.lastTodoId).toBe(MANAGED_GITLAB_PENDING_LIMIT);
    expect(markedDone).toHaveLength(MANAGED_GITLAB_PENDING_LIMIT);

    // Clear refusal: next tick admits all 32 staged plus the remaining 3.
    plane.refuseSubmit = undefined;
    todosQueue.push(batch);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(MANAGED_GITLAB_PENDING_LIMIT + 3);
    expect(markedDone).toHaveLength(MANAGED_GITLAB_PENDING_LIMIT + 3);

    // Simulate persist failure during staging of todo 100: rollback must keep
    // cursor at 35 and never call markTodoDone(100).
    const storeSave = vi
      .spyOn(
        (adapter as unknown as { store: { save: (s: unknown) => void } }).store,
        'save',
      )
      .mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
    todosQueue.push([makeTodo(100)]);
    await adapter.tick();
    storeSave.mockRestore();
    expect(markedDone).not.toContain(100);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(MANAGED_GITLAB_PENDING_LIMIT + 3);

    // Recovery tick stages and admits todo 100 cleanly.
    todosQueue.push([makeTodo(100)]);
    await adapter.tick();
    expect(markedDone).toContain(100);
    expect(plane.admitted.at(-1)?.platformEventId).toBe('gitlab:todo:100');
    await adapter.disconnect();
  });

  it('drops persisted pending events on restart when project filter or sender policy narrows', async () => {
    const first = setup({ allowedProjects: ['owner/repo', 'owner/other'] });
    await first.adapter.connect();
    first.todosQueue.push([]);
    await first.adapter.tick();
    first.plane.refuseSubmit = { status: 503 };
    first.todosQueue.push([
      makeTodo(10, { projectPath: 'Owner/Repo' }),
      makeTodo(11, { projectPath: 'Owner/Other' }),
    ]);
    await first.adapter.tick();
    await first.adapter.disconnect();

    // Restart with narrowed projectFilter excluding owner/other.
    const second = setup({ allowedProjects: ['owner/repo'] });
    await second.adapter.connect();
    second.todosQueue.push([]);
    await second.adapter.tick();
    expect(second.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:10',
    ]);
    const saved = JSON.parse(readFileSync(second.adapter.stateFile, 'utf8'));
    expect(saved.pending).toEqual([]);
    expect(saved.cursor.dispatchedTodos).toContain('gitlab:todo:11');
    await second.adapter.disconnect();
  });

  it('sends outbox replies, re-checks project/sender policy, classifies errors, and contains transient orphan refusals', async () => {
    const first = setup({ allowedProjects: ['owner/repo'] });
    await first.adapter.connect();

    first.plane.outbox.push(
      {
        deliveryId: 'd-ok',
        replyContext: {
          projectPath: 'Owner/Repo',
          targetType: 'mr',
          iid: 7,
          senderId: 'alice',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'Looks good!' }],
      },
      {
        deliveryId: 'd-disallowed-project',
        replyContext: {
          projectPath: 'Other/Repo',
          targetType: 'issue',
          iid: 1,
          senderId: 'alice',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
      },
      {
        deliveryId: 'd-disallowed-sender',
        replyContext: {
          projectPath: 'Owner/Repo',
          targetType: 'issue',
          iid: 1,
          senderId: 'mallory',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
      },
    );
    await first.adapter.tick();
    expect(first.createdNotes).toEqual([
      {
        projectPath: 'Owner/Repo',
        targetType: 'mr',
        iid: 7,
        body: 'Looks good!',
      },
    ]);
    expect(first.plane.receipts).toEqual([
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '501',
        }),
      },
      { deliveryId: 'd-disallowed-project', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-disallowed-sender', receipt: { outcome: 'rejected' } },
    ]);

    // Definitive vs unknown send failures.
    first.setNoteFail(
      Object.assign(new Error('HTTP 404'), { definitive: true, status: 404 }),
    );
    first.plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 1,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'x' }],
    });
    await first.adapter.tick();
    expect(first.plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-def',
      receipt: { outcome: 'rejected' },
    });

    first.setNoteFail(
      Object.assign(new Error('HTTP 429'), { definitive: false, status: 429 }),
    );
    first.plane.outbox.push({
      deliveryId: 'd-unk',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 1,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'y' }],
    });
    await first.adapter.tick();
    expect(first.plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-unk',
      receipt: { outcome: 'unknown' },
    });

    // Transient 503 on receipt leaves an orphan; restarting with that orphan still
    // returning 503 must not block connect() or starve newer deliveries.
    first.setNoteFail(undefined);
    first.plane.refuseReceipt = { status: 503 };
    first.plane.outbox.push({
      deliveryId: 'd-stuck',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 1,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'stuck' }],
    });
    await first.adapter.tick();
    await first.adapter.disconnect();

    const second = setup({ allowedProjects: ['owner/repo'] });
    let stuckId = 'd-stuck';
    const origReceipt = second.plane.receipt.bind(second.plane);
    second.plane.receipt = async (id, r) => {
      if (id === stuckId) {
        throw Object.assign(new Error('HTTP 503'), { status: 503 });
      }
      return origReceipt(id, r);
    };
    await second.adapter.connect();
    second.plane.outbox.push({
      deliveryId: 'd-next',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 2,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'next' }],
    });
    await second.adapter.tick();
    expect(second.createdNotes.map((n) => n.body)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual(['d-next']);

    // Once 503 clears, orphan settles without re-sending note.
    stuckId = '';
    await second.adapter.tick();
    expect(second.createdNotes.map((n) => n.body)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-next',
      'd-stuck',
    ]);
    await second.adapter.disconnect();
  });

  it('stalls on repeated instance-scoped refusals, probes held claim, and stops writing/deregistering on lock compromise', async () => {
    const { adapter, plane, todosQueue, compromise } = setup();
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick(); // initialize cursor

    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    todosQueue.push([makeTodo(1), makeTodo(2)]);
    await adapter.tick();
    const afterStall = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('gitlab:todo:2');
    expect(afterStall.pending[0].held).toBe(true);

    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'gitlab:todo:2',
    ]);

    const beforeCompromise = readFileSync(adapter.stateFile, 'utf8');
    compromise();
    todosQueue.push([makeTodo(3)]);
    await adapter.tick();
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(beforeCompromise);

    // Corrupt ledger fails closed on restart.
    writeFileSync(adapter.stateFile, '{corrupt');
    const restart = setup();
    await expect(restart.adapter.connect()).rejects.toThrow(
      /is not valid JSON/,
    );
  });

  it('does not rewrite the ledger when lock ownership is lost during submit', async () => {
    const { adapter, plane, todosQueue, compromise } = setup();
    await adapter.connect();
    todosQueue.push([]);
    await adapter.tick(); // initialize cursor

    let enteredSubmit!: () => void;
    let releaseSubmit!: () => void;
    const submitEntered = new Promise<void>((resolve) => {
      enteredSubmit = resolve;
    });
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    plane.onSubmitInbound = async () => {
      enteredSubmit();
      await submitGate;
    };

    todosQueue.push([makeTodo(1)]);
    const tickPromise = adapter.tick();
    await submitEntered;
    const before = readFileSync(adapter.stateFile, 'utf8');
    const parsed = JSON.parse(before);
    expect(
      parsed.pending.map((entry: { eventId: string }) => entry.eventId),
    ).toEqual(['gitlab:todo:1']);
    compromise();
    releaseSubmit();
    await tickPromise;
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(before);
    await adapter.disconnect();
  });
});
