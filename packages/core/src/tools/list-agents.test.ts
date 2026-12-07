/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { runWithCodeModeFields } from '../code-mode/tool-call-runtime.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import { SHARED_RECORD_SLOT } from '../services/session-registry.js';

const getOwnPeerIdentity = vi.fn();
const listMessageablePeers = vi.fn();
vi.mock('../ipc/peer-send.js', () => ({
  getOwnPeerIdentity: (...args: unknown[]) => getOwnPeerIdentity(...args),
}));
vi.mock('../ipc/peer-directory.js', async () => {
  const actual = await vi.importActual<
    typeof import('../ipc/peer-directory.js')
  >('../ipc/peer-directory.js');
  return {
    ...actual,
    listMessageablePeers: (...args: unknown[]) => listMessageablePeers(...args),
  };
});

import { ListAgentsTool } from './list-agents.js';
import { resolvePeerTarget } from '../ipc/peer-directory.js';

function peerRow(over: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    name: 'docs-cd',
    ref: 'abc123',
    cwd: '/w/docs',
    pid: 200,
    kind: 'tui',
    ipcPath: '/tmp/s1.sock',
    startedAt: 1_700_000_000_000,
    ...over,
  };
}

function toolWith(
  registry = new BackgroundTaskRegistry(),
  teammates: string[] = [],
  slot = SHARED_RECORD_SLOT,
) {
  return new ListAgentsTool({
    getBackgroundTaskRegistry: () => registry,
    getSessionRegistrySlot: () => slot,
    getTeamManager: () =>
      teammates.length === 0
        ? null
        : {
            getTeamFile: () => ({
              leadAgentId: 'lead-1',
              members: teammates.map((name) => ({ name })),
            }),
          },
  } as unknown as Config);
}

async function run(tool = toolWith()) {
  return tool.validateBuildAndExecute({}, new AbortController().signal);
}

describe('ListAgentsTool', () => {
  let registry: BackgroundTaskRegistry;
  let tool: ListAgentsTool;

  beforeEach(() => {
    getOwnPeerIdentity.mockReset();
    listMessageablePeers.mockReset();
    // Cross-session messaging off unless a test turns it on.
    getOwnPeerIdentity.mockResolvedValue(null);
    listMessageablePeers.mockResolvedValue([]);
    registry = new BackgroundTaskRegistry();
    tool = toolWith(registry);
  });

  it('explains safe-mode suppression even when no peer inbox exists', async () => {
    const safeTool = new ListAgentsTool({
      getBackgroundTaskRegistry: () => registry,
      getSessionRegistrySlot: () => SHARED_RECORD_SLOT,
      getTeamManager: () => null,
      isSafeMode: () => true,
    } as unknown as Config);
    const result = await run(safeTool);
    expect(result.llmContent).toContain('--safe-mode');
    expect(result.llmContent).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.llmContent).toContain(
      'agents.crossSessionMessaging may also be off',
    );
    expect(result.llmContent).toContain(
      'Other Qwen Code sessions cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('no other Qwen Code session');
  });

  it('reports an empty roster', async () => {
    const result = await run(tool);

    expect(tool.name).toBe('list_agents');
    expect(result.llmContent).toBe(
      'No ordinary background subagents are available in this session. ' +
        'Other Qwen Code sessions cannot be discovered from this session (this session publishes no peer inbox address). ' +
        'Named Agent Team teammates are not listed here; their results are ' +
        'delivered automatically through team messaging, so do not use ' +
        'list_agents to wait for a teammate.',
    );
  });

  it('reads its own identity from the record this session registered under', async () => {
    // A daemon-hosted session owns a minted record and no `<pid>.json`;
    // reading the shared path would return null and silently empty the
    // listing for exactly the sessions this path exists to serve.
    await run(toolWith(registry, [], 'a1b2c3d4'));

    expect(getOwnPeerIdentity).toHaveBeenCalledWith('a1b2c3d4');
  });

  it('states the Agent Team boundary in the tool description', () => {
    expect(tool.description).toContain(
      'Named Agent Team teammates are NOT listed here',
    );
    expect(tool.description).toContain(
      'deliver their final reports automatically',
    );
    expect(tool.description).toContain(
      'do not use list_agents (or poll task_list) to wait for a teammate',
    );
  });

  it('lists only background agents with stable continuation fields', async () => {
    registry.register({
      agentId: 'agent-running',
      subagentType: 'explore',
      description: 'Inspect runtime',
      isBackgrounded: true,
      status: 'running',
      startTime: 1,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-running.jsonl',
    });
    registry.register({
      agentId: 'agent-foreground',
      description: 'Inline work',
      isBackgrounded: false,
      status: 'running',
      startTime: 2,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-foreground.jsonl',
    });
    registry.register({
      agentId: 'agent-blocked',
      description: 'Unsafe restore',
      isBackgrounded: true,
      status: 'completed',
      startTime: 3,
      endTime: 4,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-blocked.jsonl',
      resumeBlockedReason: 'Transcript does not match.',
    });
    registry.register({
      agentId: 'agent-fix',
      description: 'autofix-pr o/r#7 round',
      isBackgrounded: true,
      status: 'running',
      startTime: 5,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-fix.jsonl',
      messagesBlockedReason: 'A background fix is never continued.',
    });

    const result = await runWithCodeModeFields(() => run(tool));
    expect(result.codeModeData).toEqual({
      fields: JSON.parse(String(result.llmContent)),
    });

    expect(JSON.parse(String(result.llmContent))).toEqual({
      agents: [
        {
          task_id: 'agent-running',
          subagent_type: 'explore',
          description: 'Inspect runtime',
          status: 'running',
          can_message: true,
        },
        {
          task_id: 'agent-blocked',
          description: 'Unsafe restore',
          status: 'completed',
          can_message: false,
          resume_blocked_reason: 'Transcript does not match.',
        },
        {
          task_id: 'agent-fix',
          description: 'autofix-pr o/r#7 round',
          status: 'running',
          can_message: false,
          resume_blocked_reason: 'A background fix is never continued.',
        },
      ],
    });
  });
});

describe('ListAgentsTool — peer sessions', () => {
  const SELF = {
    ipcPath: '/tmp/self.sock',
    name: 'self-00',
    sessionId: 'self',
    ref: 'se1f00',
  };

  /** Lists `peers` (with `teammates` in an active team) and parses the JSON. */
  async function listPeers(
    peers: Array<ReturnType<typeof peerRow>>,
    teammates: string[] = [],
  ) {
    listMessageablePeers.mockResolvedValue(peers);
    const result = await run(toolWith(undefined, teammates));
    return JSON.parse(String(result.llmContent));
  }

  const addresses = (parsed: { sessions: Array<{ to: string }> }) =>
    parsed.sessions.map((session) => session.to);

  /** A registry holding one running background agent. */
  function registryWithOneAgent() {
    const registry = new BackgroundTaskRegistry();
    registry.register({
      agentId: 'a1',
      description: 'do a thing',
      status: 'running',
      isBackgrounded: true,
      startTime: 1,
      abortController: new AbortController(),
      outputFile: '/tmp/a1.jsonl',
    });
    return registry;
  }

  beforeEach(() => {
    getOwnPeerIdentity.mockReset();
    listMessageablePeers.mockReset();
    getOwnPeerIdentity.mockResolvedValue(SELF);
    listMessageablePeers.mockResolvedValue([]);
  });

  it('does not look for peers when this session has no inbox', async () => {
    getOwnPeerIdentity.mockResolvedValue(null);
    const result = await run();
    expect(listMessageablePeers).not.toHaveBeenCalled();
    expect(result.llmContent).toContain(
      'this session publishes no peer inbox address',
    );
    expect(result.llmContent).not.toContain('no peer inbox is bound');
    expect(result.llmContent).toContain(
      'Other Qwen Code sessions cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('no other Qwen Code session');
  });

  it('says so when messaging is on but no other session is reachable', async () => {
    const result = await run();
    expect(result.llmContent).toContain('no other Qwen Code session');
    expect(result.llmContent).toContain('Named Agent Team teammates');
    // The description promises the session's own name; the empty case
    // must keep that promise too.
    expect(result.llmContent).toContain('This session is named "self-00"');
    expect(result.llmContent).not.toContain(
      'cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('publishes no peer inbox address');
    expect(result.llmContent).not.toContain('--safe-mode');
  });

  it('appends the ref when a teammate shadows the bare name', async () => {
    // send_message tries teammates first with a sanitized lookup, so a
    // peer whose name sanitizes to a teammate's is unreachable bare.
    const parsed = await listPeers(
      [
        peerRow({ sessionId: 's1', name: 'Docs-CD', ref: 'aaa111' }),
        peerRow({ sessionId: 's2', name: 'other-ef', ref: 'bbb222' }),
      ],
      ['docs-cd'],
    );
    expect(addresses(parsed)).toEqual(['Docs-CD [aaa111]', 'other-ef']);
  });

  it('lists a peer with a bare name as its address, and names itself', async () => {
    const parsed = await listPeers([peerRow()]);
    expect(parsed).toEqual({
      agents: [],
      self: { name: 'self-00', ref: 'se1f00' },
      sessions: [
        {
          to: 'docs-cd',
          name: 'docs-cd',
          ref: 'abc123',
          cwd: '/w/docs',
          kind: 'tui',
          started_at: new Date(1_700_000_000_000).toISOString(),
        },
      ],
    });
  });

  it("passes each session's kind through to the model", async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', ref: 'aaa111', kind: 'serve' }),
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        cwd: '/w/other',
        kind: 'external',
      }),
    ]);
    expect(parsed.sessions.map((s: { kind: string }) => s.kind)).toEqual([
      'serve',
      'external',
    ]);
  });

  it('appends the ref only when two sessions share a name', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', ref: 'aaa111' }),
      peerRow({ sessionId: 's2', ref: 'bbb222', cwd: '/w/other' }),
    ]);
    expect(addresses(parsed)).toEqual(['docs-cd [aaa111]', 'docs-cd [bbb222]']);
  });

  it('appends the ref when a bracketed name is shadowed by a teammate', async () => {
    const parsed = await listPeers(
      [peerRow({ sessionId: 's1', name: 'notes [draft]', ref: 'aaa111' })],
      ['notes-draft'],
    );
    expect(parsed.sessions[0].to).toBe('notes [draft] [aaa111]');
  });

  it('keeps printed addresses distinct when a literal name mimics one', async () => {
    const peers = [
      peerRow({ sessionId: 's1', name: 'docs-cd', ref: 'aaa111' }),
      peerRow({
        sessionId: 's2',
        name: 'docs-cd [aaa111]',
        ref: 'bbb222',
        ipcPath: '/tmp/s2.sock',
      }),
    ];
    const printed = addresses(await listPeers(peers, ['docs-cd']));
    expect(new Set(printed).size).toBe(2);
    expect(printed).toEqual(['[aaa111]', 'docs-cd [aaa111] [bbb222]']);
    for (const [index, address] of printed.entries()) {
      expect(resolvePeerTarget(peers, address)).toEqual({
        kind: 'one',
        peer: peers[index],
      });
    }
  });

  it('appends the ref for leader handles intercepted by team routing', async () => {
    const parsed = await listPeers(
      [
        peerRow({ sessionId: 's1', name: 'leader', ref: 'aaa111' }),
        peerRow({
          sessionId: 's2',
          name: 'lead-1',
          ref: 'bbb222',
          ipcPath: '/tmp/s2.sock',
        }),
      ],
      ['worker'],
    );
    expect(addresses(parsed)).toEqual(['leader [aaa111]', 'lead-1 [bbb222]']);
  });

  it('omits started_at when the registry timestamp is outside Date range', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', startedAt: 9e15 }),
    ]);
    expect(parsed.sessions[0]).not.toHaveProperty('started_at');
  });

  it('excludes this session from its own listing', async () => {
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
      peerRow({ sessionId: 's2', ref: 'bbb222' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].name).toBe('docs-cd');
  });

  it("keeps a session that merely shares this one's inbox", async () => {
    // A multi-session process binds one inbox for all, so a sibling's reply
    // address is this session's own. It is still a different session (own
    // id, work and model); hiding it would leave co-hosted sessions unable
    // to see each other at all.
    const parsed = await listPeers([
      peerRow({
        sessionId: 'sibling',
        ref: 'bbb222',
        name: 'app-11',
        ipcPath: '/tmp/self.sock',
      }),
    ]);
    expect(parsed.sessions).toEqual([
      expect.objectContaining({ name: 'app-11', ref: 'bbb222' }),
    ]);
  });

  it('excludes this session when its record carries a freshly patched id', async () => {
    // A /clear re-id patches this session's record in place; landing between
    // the two reads, the stale id filter misses it. The reply address does
    // not move on a re-id, so the entry is re-read before being advertised.
    getOwnPeerIdentity
      .mockResolvedValueOnce(SELF)
      .mockResolvedValue({ ...SELF, sessionId: 's2' });
    listMessageablePeers.mockResolvedValue([
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
    ]);
    // No peers left: the roster falls back to the plain-text empty case.
    const result = await run();
    expect(result.llmContent).toContain('no other Qwen Code session');
  });

  it('excludes a differently named twin of this session', async () => {
    // `qwen --resume <id>` from another directory: same session id under
    // a second process. sendToPeer refuses it as self, so advertising it
    // would hand the model a dead address.
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-old',
        cwd: '/w/old',
        ipcPath: '/tmp/old.sock',
      }),
      peerRow({ sessionId: 's2', ref: 'bbb222' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].name).toBe('docs-cd');
  });

  it("keeps a peer that merely shares this session's name", async () => {
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        name: 'self-00',
        cwd: '/w/twin',
        ipcPath: '/tmp/s2.sock',
      }),
    ]);
    expect(parsed.sessions).toEqual([
      expect.objectContaining({
        name: 'self-00',
        ref: 'bbb222',
        cwd: '/w/twin',
      }),
    ]);
  });

  it('never advertises the broadcast keyword as a peer address', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', name: '*', ref: 'aaa111' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].to).not.toBe('*');
    expect(parsed.sessions[0].to).toContain('aaa111');
  });

  it('intercepts the leader handle only while a team is active', async () => {
    const peers = [peerRow({ sessionId: 's1', name: 'leader', ref: 'aaa111' })];
    const noTeam = await listPeers(peers);
    expect(noTeam.sessions[0].to).toBe('leader');
    const withTeam = await listPeers(peers, ['alice']);
    expect(withTeam.sessions[0].to).toBe('leader [aaa111]');
  });

  it('omits a peer that no address in the grammar can single out', async () => {
    // Same name and the same ref: every candidate is ambiguous for both.
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', name: 'docs-cd', ref: 'aaa111' }),
      peerRow({ sessionId: 's2', name: 'docs-cd', ref: 'aaa111', cwd: '/w/2' }),
      peerRow({ sessionId: 's3', name: 'other-ef', ref: 'bbb222' }),
    ]);
    expect(addresses(parsed)).toEqual(['other-ef']);
  });

  it('counts both kinds in the display line', async () => {
    listMessageablePeers.mockResolvedValue([peerRow()]);
    const result = await run(toolWith(registryWithOneAgent()));
    expect(result.returnDisplay).toBe(
      'Listed 1 background agent and 1 other session.',
    );
  });

  it('omits the sessions key entirely when there are none', async () => {
    const result = await run(toolWith(registryWithOneAgent()));
    const parsed = JSON.parse(String(result.llmContent));
    expect(parsed.sessions).toBeUndefined();
    expect(parsed.self).toEqual({ name: 'self-00', ref: 'se1f00' });
    expect(parsed.agents).toHaveLength(1);
  });
});
