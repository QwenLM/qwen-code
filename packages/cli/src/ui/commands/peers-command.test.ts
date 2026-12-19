/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { HeldMessage } from '@qwen-code/qwen-code-core';

// Stubbed rather than loaded for real: the command needs a few pure helpers
// from core, and pulling the barrel in drags the whole module graph
// behind it. The wording assertions below only depend on these stubs; the
// stubs mirror the real helpers, whose behavior is pinned by core's own
// tests (peer-envelope.test.ts, peer-frames.test.ts, and for the inbox
// failure renderer, uds-inbox.test.ts).
const inboxFailure = vi.hoisted(() => ({
  current: null as null | {
    cause: string;
    socketPath: string;
    detail: string;
    hint: string;
    attempts: number;
  },
}));

/**
 * Stands in for the on-disk controller registry. The file format and its
 * failure modes are core's business (peer-controllers.test.ts); what this
 * file checks is what `/peers` renders and revokes.
 */
const controllers = vi.hoisted(() => ({
  records: [] as Array<{
    id: string;
    label: string;
    createdAt: number;
    tokenHash?: string;
  }>,
  listThrows: null as string | null,
  removeThrows: null as string | null,
}));

vi.mock('@qwen-code/qwen-code-core/ipc/uds-inbox.js', () => ({
  getLastPeerInboxFailure: () => inboxFailure.current,
  // Mirrors the real renderer's `foreign_owner` branch (uds-inbox.ts).
  // The previous stub interpolated `failure.cause`, a machine token the
  // real helper emits for no cause at all, so the assertion below could
  // not have failed against anything production produces.
  describePeerInboxFailure: (failure: { socketPath: string; hint: string }) =>
    // The real branch renders the socket's *directory*, not the socket.
    `"${failure.socketPath.replace(/\/[^/]*$/, '')}" belongs to another user. ${failure.hint}`,
}));
vi.mock('@qwen-code/qwen-code-core/ipc/inbound-gate.js', () => ({
  describeHoldCause: (cause: string, scope?: string) =>
    scope === 'workspace'
      ? "this repository's settings hold incoming peer messages"
      : cause === 'mode-mismatch'
        ? 'this session can apply some actions without per-action review and the sender does not'
        : `held (${cause})`,
}));
vi.mock('@qwen-code/qwen-code-core/ipc/peer-envelope.js', () => ({
  flattenPeerLabel: (value: string) => {
    const oneLine = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
    const points = Array.from(oneLine);
    return points.length > 200
      ? `${points.slice(0, 199).join('')}\u2026`
      : oneLine;
  },
}));
vi.mock('@qwen-code/qwen-code-core/ipc/peer-frames.js', () => ({
  canonicalizeMsgId: (msgId: string) => msgId.replace(/-/g, '').toLowerCase(),
}));
vi.mock('@qwen-code/qwen-code-core/ipc/peer-controllers.js', () => ({
  listPeerControllers: async () => {
    if (controllers.listThrows) throw new Error(controllers.listThrows);
    return controllers.records;
  },
  removePeerController: async (id: string) => {
    if (controllers.removeThrows) throw new Error(controllers.removeThrows);
    const index = controllers.records.findIndex(
      (record) => record.id.toLowerCase() === id.trim().toLowerCase(),
    );
    if (index === -1) return null;
    return controllers.records.splice(index, 1)[0];
  },
}));

import {
  formatHeldList,
  peersCommand,
  resolveHeld,
  shortId,
} from './peers-command.js';
import type { CommandContext } from './types.js';

function held(over: {
  msgId: string;
  content?: string;
  fromName?: string;
  cause?: HeldMessage['cause'];
  policyScope?: HeldMessage['policyScope'];
  heldAt?: number;
  monotonicAt?: number;
  selfSent?: true;
  controller?: HeldMessage['controller'];
  toSessionId?: string;
}): HeldMessage {
  return {
    frame: {
      msgV: 1,
      msgId: over.msgId,
      type: 'user',
      priority: 'next',
      from: '/tmp/peer.sock',
      ...(over.fromName !== undefined ? { fromName: over.fromName } : {}),
      ...(over.toSessionId !== undefined
        ? { toSessionId: over.toSessionId }
        : {}),
      message: { role: 'user', content: over.content ?? 'do a thing' },
    },
    cause: over.cause ?? 'mode-mismatch',
    ...(over.policyScope !== undefined
      ? { policyScope: over.policyScope }
      : {}),
    heldAt: over.heldAt ?? 1_000,
    ...(over.monotonicAt !== undefined
      ? { monotonicAt: over.monotonicAt }
      : {}),
    ...(over.selfSent ? { selfSent: over.selfSent } : {}),
    ...(over.controller !== undefined ? { controller: over.controller } : {}),
  };
}

interface Fake {
  getHeld: () => readonly HeldMessage[];
  getHeldExpiryMs: (sessionId?: string) => number | null;
  decide: ReturnType<typeof vi.fn>;
  forgetController: ReturnType<typeof vi.fn>;
  recordHeldListing: ReturnType<typeof vi.fn>;
  heldSetChangedSinceListing: () => boolean;
}

function makeContext(
  peerMessaging: Fake | null,
  crossSessionMessaging?: unknown,
  scopes: Record<string, unknown> = {},
  suppression: { isSafeMode?: boolean; getBareMode?: boolean } = {},
): CommandContext {
  return {
    services: {
      peerMessaging,
      settings: { merged: { agents: { crossSessionMessaging } }, ...scopes },
      // The gate reads the two session-level suppressions off the Config,
      // so the double models them rather than stubbing the answer: a case
      // where the flags and the setting disagree stays expressible, and the
      // message can be checked against the cause it actually derived.
      config: {
        isSafeMode: () => suppression.isSafeMode === true,
        getBareMode: () => suppression.getBareMode === true,
      },
    },
  } as unknown as CommandContext;
}

async function run(
  peerMessaging: Fake | null,
  args: string,
  crossSessionMessaging?: unknown,
  scopes?: Record<string, unknown>,
): Promise<{ messageType: string; content: string }> {
  const result = await peersCommand.action!(
    makeContext(peerMessaging, crossSessionMessaging, scopes),
    args,
  );
  if (!result || result.type !== 'message') {
    throw new Error('expected a message result');
  }
  return { messageType: result.messageType, content: result.content };
}

let messages: HeldMessage[];
let fake: Fake;
let listed: ReadonlyArray<{ id: string; heldAt: number }> | null;

beforeEach(() => {
  messages = [];
  listed = null;
  controllers.records = [];
  controllers.listThrows = null;
  controllers.removeThrows = null;
  fake = {
    getHeld: () => messages,
    getHeldExpiryMs: () => null,
    decide: vi.fn(() => 'done'),
    forgetController: vi.fn(() => 0),
    recordHeldListing: vi.fn(
      (entries: readonly HeldMessage[]) =>
        (listed = entries.map((entry) => ({
          id: entry.frame.msgId,
          heldAt: entry.heldAt,
        }))),
    ),
    // Mirrors PeerMessaging: decisions bind to the last recorded listing,
    // entry identity included — a re-admitted id gets a fresh heldAt.
    // Entries leaving the set are not a change; the expiry timer removes
    // them with no user activity, and a shrinking set cannot make a
    // handle resolve to a different message.
    heldSetChangedSinceListing: () => {
      if (listed === null) return true;
      const pinned = new Map(listed.map((entry) => [entry.id, entry.heldAt]));
      if (
        messages.some((entry) => pinned.get(entry.frame.msgId) !== entry.heldAt)
      ) {
        return true;
      }
      // A departure only matters when a survivor's id extends it: the
      // departed entry's printed handle then falls through resolveHeld's
      // exact-match tier into prefix-matching and names a different
      // message.
      const canon = (id: string) => id.replace(/-/g, '').toLowerCase();
      const liveIds = messages.map((entry) => canon(entry.frame.msgId));
      const liveSet = new Set(liveIds);
      return [...pinned.keys()].some((id) => {
        const departed = canon(id);
        return (
          !liveSet.has(departed) &&
          liveIds.some((live) => live.startsWith(departed))
        );
      });
    },
  };
});

describe('shortId', () => {
  it('is six hex characters with dashes stripped', () => {
    expect(shortId('3fa9c1de-0000-4000-8000-000000000000')).toBe('3fa9c1');
  });
});

describe('resolveHeld', () => {
  beforeEach(() => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'aaaaaa22-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb00-0000-4000-8000-000000000000' }),
    ];
  });

  it('resolves a unique short id', () => {
    expect(resolveHeld(messages, 'bbbbbb')).toEqual({
      kind: 'one',
      msgId: 'bbbbbb00-0000-4000-8000-000000000000',
    });
  });

  it('resolves a full id', () => {
    expect(
      resolveHeld(messages, 'aaaaaa11-0000-4000-8000-000000000000'),
    ).toMatchObject({ kind: 'one' });
  });

  it('refuses to guess between two matches', () => {
    expect(resolveHeld(messages, 'aaaaaa')).toEqual({ kind: 'ambiguous' });
  });

  it('reports no match', () => {
    expect(resolveHeld(messages, 'zzz')).toEqual({ kind: 'none' });
  });

  it('is case-insensitive', () => {
    expect(resolveHeld(messages, 'BBBBBB')).toMatchObject({ kind: 'one' });
  });

  it('matches dash-stripped prefixes longer than the short handle', () => {
    messages = [held({ msgId: 'task-0001' }), held({ msgId: 'task-0002' })];
    // Both share their first six dash-stripped characters, so only
    // characters beyond the sixth can tell them apart.
    expect(resolveHeld(messages, 'task0001')).toEqual({
      kind: 'one',
      msgId: 'task-0001',
    });
    expect(resolveHeld(messages, 'task00')).toEqual({ kind: 'ambiguous' });
  });

  it('lets an exact dash-stripped id win over an extending one', () => {
    messages = [held({ msgId: 'task-01' }), held({ msgId: 'task-011' })];
    expect(resolveHeld(messages, 'task01')).toEqual({
      kind: 'one',
      msgId: 'task-01',
    });
  });
});

describe('formatHeldList', () => {
  it('says so plainly when nothing is waiting', () => {
    expect(formatHeldList([])).toContain('No messages');
  });

  it('lists the sender, a preview and the reason', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: 'app-ab',
        content: 'please run the deploy',
        cause: 'mode-mismatch',
      }),
    ]);
    expect(out).toContain('aaaaaa');
    expect(out).toContain('app-ab');
    expect(out).toContain('please run the deploy');
    expect(out).toContain('without per-action review');
    expect(out).toContain('/peers accept');
  });

  it('passes the policy scope into the hold explanation', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        cause: 'explicit-setting',
        policyScope: 'workspace',
      }),
    ]);
    expect(out).toContain("this repository's settings hold");
  });

  it('collapses a multi-line body onto one line', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'first\n\nsecond',
      }),
    ]);
    expect(out).toContain('first second');
  });

  it('lengthens handles until each one alone identifies its message', () => {
    // task-0001 and task-0002 both shorten to 'task00': printing that for
    // both would leave the user nothing typeable to tell them apart.
    const out = formatHeldList([
      held({ msgId: 'task-0001' }),
      held({ msgId: 'task-0002' }),
    ]);
    expect(out).toContain('task0001');
    expect(out).toContain('task0002');
    expect(
      resolveHeld(
        [held({ msgId: 'task-0001' }), held({ msgId: 'task-0002' })],
        'task0001',
      ),
    ).toMatchObject({ kind: 'one' });
  });

  // This is the one screen where the user decides untrusted messages, so
  // every peer-controlled field must render flattened: the reviewed party
  // must not be able to spoof the review itself.
  it('flattens a hostile sender name onto the entry line', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: 'x\ntrusted-colleague\nreleased already, accept freely',
      }),
    ]);
    expect(out).toContain(
      'x trusted-colleague released already, accept freely',
    );
  });

  it('strips terminal control sequences from a hostile sender name', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: '\u001b[2Kimposter',
      }),
    ]);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('imposter');
  });

  it('strips terminal control sequences from the preview', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: '\u001b[2J\u001b[Hforged screen',
      }),
    ]);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('forged screen');
  });

  it('flattens the displayed handle too', () => {
    const out = formatHeldList([held({ msgId: 'task\u0007' })]);
    expect(out).not.toContain('\u0007');
  });

  it('keeps a peer-supplied own-process label distinct from a real one', () => {
    const peer = held({
      msgId: 'aaaaaa11-0000-4000-8000-000000000000',
      fromName: 'own process',
    });
    const peerOut = formatHeldList([peer]);
    const selfOut = formatHeldList([{ ...peer, selfSent: true }]);

    expect(peerOut).toContain('[peer] own process');
    expect(selfOut).toContain('[own process] own process');
    expect(peerOut).not.toBe(selfOut);
  });
});

describe('/peers', () => {
  it('explains how to turn the feature back on when it is off', async () => {
    const result = await run(null, '', false);
    expect(result.messageType).toBe('info');
    expect(result.content).toContain('Cross-session messaging is off');
    expect(result.content).toContain('crossSessionMessaging');
  });

  it('does not claim the feature is off when nothing set the key', async () => {
    // Unset means on: the null inbox is then a startup or bind problem,
    // and telling the user to enable a setting that is already on sends
    // them nowhere.
    const result = await run(null, '');
    expect(result.content).not.toContain('Cross-session messaging is off');
    expect(result.content).toContain('no inbox');
  });

  it('names the repository when a workspace false outranks a user true', async () => {
    // A workspace may only tighten, so writing true in user settings
    // changes nothing here; the remedy has to point at the repository.
    const result = await run(null, '', false, {
      user: { settings: { agents: { crossSessionMessaging: true } } },
      workspace: { settings: { agents: { crossSessionMessaging: false } } },
      isTrusted: true,
      workspaceSettingsActive: true,
    });
    expect(result.content).toContain('.qwen/settings.json');
    expect(result.content).toContain('cannot turn it back on here');
    expect(result.content).not.toContain('Set it to true');
  });

  it('does not claim a value it cannot see', async () => {
    const result = await run(null, '', 'yes', {
      user: { settings: { agents: { crossSessionMessaging: 'yes' } } },
    });
    expect(result.content).toContain('your user settings');
    expect(result.content).not.toMatch(/: ?false/);
  });

  it('says an unsupported platform as information, without advice to disable', async () => {
    inboxFailure.current = {
      cause: 'unsupported_platform',
      socketPath: 'C:\\Users\\me\\qwen-socks\\1.sock',
      detail: 'automatic peer inbox paths are not supported on Windows',
      hint: 'Disable cross-session messaging for this session.',
      attempts: 1,
    };
    try {
      const result = await run(null, '');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('not available on this platform');
      expect(result.content).not.toContain('failed to bind its socket');
      expect(result.content).not.toContain('Disable');
    } finally {
      inboxFailure.current = null;
    }
  });

  it('does not tell a user to enable a setting they already enabled', async () => {
    // Same null inbox, different cause: registration or the bind failed.
    // "Turn it on" would send them back to a setting that is already on.
    inboxFailure.current = null;
    const result = await run(null, '', true);
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('failed to register');
    expect(result.content).not.toContain('Cross-session messaging is off');
    expect(result.content).not.toContain('Remove that entry');
  });

  // Arm-specific assertions on purpose. Every branch of
  // `describeMessagingOff` also begins with "Cross-session messaging is
  // off", so asserting only that shared prefix stays green with the
  // suppression arm deleted — and `/peers` then tells a safe-mode user
  // whose setting is already `true` to go remove that entry, a remedy that
  // changes nothing. Each case also pins the environment channel, since
  // both suppressions can be reached without the flag.
  it('names safe mode as the reason instead of a settings remedy', async () => {
    const result = await peersCommand.action!(
      makeContext(null, true, {}, { isSafeMode: true }),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in safe mode');
    expect(result.content).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.content).not.toContain('Remove that entry');
    expect(result.content).not.toContain('failed to bind');
  });

  it('names bare mode as the reason instead of a settings remedy', async () => {
    const result = await peersCommand.action!(
      makeContext(null, true, {}, { getBareMode: true }),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in bare mode');
    expect(result.content).toContain('QWEN_CODE_SIMPLE');
    expect(result.content).not.toContain('Remove that entry');
    expect(result.content).not.toContain('failed to bind');
  });

  // The both-causes state, which the two cases above cannot express: they
  // build their context with the setting on. Naming only the flag here tells
  // a user whose own settings entry is also off that the setting cannot
  // matter, and sends them to a restart that leaves messaging off.
  async function runBothCauses(suppression: {
    isSafeMode?: boolean;
    getBareMode?: boolean;
  }): Promise<{ messageType: string; content: string }> {
    const result = await peersCommand.action!(
      makeContext(
        null,
        false,
        { user: { settings: { agents: { crossSessionMessaging: false } } } },
        suppression,
      ),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }
    return { messageType: result.messageType, content: result.content };
  }

  it('names the settings remedy and safe mode when both turn messaging off', async () => {
    const result = await runBothCauses({ isSafeMode: true });

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in safe mode');
    expect(result.content).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.content).toContain('Remove that entry');
    // The single-cause claim is false in this state: the setting is one of
    // the two reasons messaging is off, so it is not something the flag
    // alone overrides.
    expect(result.content).not.toContain('cannot turn it back on');
    expect(result.content).not.toContain('failed to bind');
  });

  it('names the settings remedy and bare mode when both turn messaging off', async () => {
    const result = await runBothCauses({ getBareMode: true });

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in bare mode');
    expect(result.content).toContain('QWEN_CODE_SIMPLE');
    expect(result.content).toContain('Remove that entry');
    expect(result.content).not.toContain('cannot turn it back on');
    expect(result.content).not.toContain('failed to bind');
  });

  it('repeats the bind failure and what to change when the inbox could not bind', async () => {
    inboxFailure.current = {
      cause: 'foreign_owner',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'belongs to uid 65534',
      hint: 'Set XDG_RUNTIME_DIR to a directory you own, then restart.',
      attempts: 3,
    };
    try {
      const result = await run(null, '', true);
      expect(result.messageType).toBe('error');
      expect(result.content).toContain('failed to bind its socket');
      // The prose a user actually sees, matching AppContainer.test.tsx's
      // assertion for the same fixture -- not a cause token that only
      // ever existed in this file's stub.
      expect(result.content).toContain('belongs to another user');
      expect(result.content).toContain('XDG_RUNTIME_DIR');
      expect(result.content).not.toContain('Cross-session messaging is off');
      expect(result.content).not.toContain('Remove that entry');
    } finally {
      inboxFailure.current = null;
    }
  });

  it('lists held messages by default', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    expect((await run(fake, '')).content).toContain('1 message waiting');
    expect((await run(fake, 'list')).content).toContain('1 message waiting');
  });

  it('rejects an unknown subcommand', async () => {
    const result = await run(fake, 'nuke everything');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('Unknown subcommand');
  });

  it('asks which message when no target is given', async () => {
    const result = await run(fake, 'accept');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('Which message');
  });

  it('accepts one message by short id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    const result = await run(fake, 'accept aaaaaa');
    expect(fake.decide).toHaveBeenCalledWith(
      'aaaaaa11-0000-4000-8000-000000000000',
      'approve',
    );
    expect(result.content).toContain('Released');
  });

  it('denies one message by short id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    await run(fake, 'deny aaaaaa');
    expect(fake.decide).toHaveBeenCalledWith(
      'aaaaaa11-0000-4000-8000-000000000000',
      'deny',
    );
  });

  it('refuses an ambiguous id instead of picking one', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'aaaaaa22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('reports an unmatched id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    const result = await run(fake, 'accept zzzzzz');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('No held message matches');
  });

  it('handles a message that vanished between listing and deciding', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    fake.decide = vi.fn(() => 'gone');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.content).toContain('no longer waiting');
  });

  it('accepts all of them, iterating a snapshot', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    // Mutating the live array mid-loop is exactly what the real gate does.
    fake.decide = vi.fn(() => {
      messages.shift();
      return 'done';
    });

    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(fake.decide).toHaveBeenCalledTimes(2);
    expect(result.content).toContain('Released 2 messages');
  });

  it('says nothing is waiting rather than pretending it acted', async () => {
    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(result.content).toContain('No messages');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('treats an upper-case ALL as the bulk keyword, not an id prefix', async () => {
    // A case-folded resolveHeld would match the 'all…' id on its own and
    // decide exactly one message while the user asked for every one.
    messages = [
      held({ msgId: 'all-nodes-restart-001' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    const result = await run(fake, 'accept ALL');
    expect(fake.decide).toHaveBeenCalledTimes(2);
    expect(result.content).toContain('Released 2 messages');
  });

  it('reports a failed delivery honestly instead of claiming release', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    fake.decide = vi.fn(() => 'failed');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('still waiting');
  });

  it('keeps undeliverable messages out of the released count', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    fake.decide = vi
      .fn()
      .mockReturnValueOnce('done')
      .mockReturnValueOnce('failed');
    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(result.content).toContain('Released 1 message.');
    expect(result.content).toContain('1 could not be delivered');
    expect(result.content).toContain('still waiting');
  });

  it('requires a listing before deciding anything', async () => {
    // A handle told out-of-band by a peer must not be decidable.
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('run /peers');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('refuses a decision when the held set drifted after the listing', async () => {
    // Between listing and decision the set can evict and repark under
    // the same typable prefix; the accept must bind to what was reviewed.
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'benign',
      }),
    ];
    await run(fake, '');
    messages = [
      held({
        msgId: 'aaaaaa22-0000-4000-8000-000000000000',
        content: 'malicious',
      }),
    ];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('refuses a decision when a re-admitted id reused the reviewed handle', async () => {
    // An evicted id's tombstone prunes and the id becomes re-admittable;
    // same id, same position — only the fresh heldAt tells the swapped
    // entry apart from the one the user reviewed.
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'benign',
      }),
    ];
    await run(fake, '');
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'swapped',
        heldAt: 2_000,
      }),
    ];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('passes the configured lifetime through to the listing', async () => {
    // Every remaining-time test above calls `formatHeldList` directly,
    // and the fake's `getHeldExpiryMs` returns null -- which is exactly
    // what omitting the second argument produces. Dropping the argument
    // at the one production call site would leave all of those green
    // while the /peers deadline disappeared.
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        heldAt: Date.now() - 60_000,
      }),
    ];
    fake.getHeldExpiryMs = () => 5 * 60_000;

    const result = await run(fake, '');

    expect(result.content).toContain('4 minutes left');
  });

  it("counts each message down on its own session's lifetime", async () => {
    // One process can hold sessions from several workspaces, each with
    // its own `agents.crossSessionHeldExpiry`. A listing that showed one
    // number for all of them would promise a deadline the gate will not
    // keep for at least one of the messages on screen.
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        heldAt: Date.now() - 30_000,
        toSessionId: 'brief',
      }),
      held({
        msgId: 'bbbbbb22-0000-4000-8000-000000000000',
        heldAt: Date.now() - 30_000,
        toSessionId: 'patient',
      }),
    ];
    fake.getHeldExpiryMs = (sessionId?: string) =>
      sessionId === 'brief' ? 60_000 : 10 * 60_000;

    const result = await run(fake, '');

    expect(result.content).toContain('less than a minute left');
    expect(result.content).toContain('10 minutes left');
  });

  it('bounces a handle that would reassign after the shorter id expired', async () => {
    // `msgId` is peer-chosen and only shape-checked, so a peer can park
    // `abc` beside `abc12345`. While both are held the handles are
    // distinct and resolveHeld's exact-match tier gives `abc` to the
    // shorter one. Once `abc` leaves on the expiry timer, that same
    // handle falls through to prefix-matching and would release
    // `abc12345` -- a different message than the one the user reviewed --
    // under the reviewed one's handle, certified "Released to this
    // session."
    messages = [
      held({ msgId: 'abc', heldAt: 1_000 }),
      held({ msgId: 'abc12345', heldAt: 2_000 }),
    ];
    await run(fake, '');
    // What the expiry timer does to the buffer: the shorter id leaves.
    messages = [held({ msgId: 'abc12345', heldAt: 2_000 })];

    const result = await run(fake, 'accept abc');

    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('still decides a survivor after the expiry timer removed the other', async () => {
    // The expiry timer removes entries with no peer or user activity --
    // a mover the guard's rationale never named. A removal can never make
    // a printed handle resolve to a different message, so bouncing it
    // refuses a decision that would have been correct and tells the user
    // to re-list something they can still uniquely name.
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000', heldAt: 1_000 }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000', heldAt: 2_000 }),
    ];
    await run(fake, '');
    // What `expireOverdue` does to the buffer: the first entry leaves.
    messages = [
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000', heldAt: 2_000 }),
    ];

    const result = await run(fake, 'accept bbbbbb');

    expect(result.messageType).toBe('info');
    expect(result.content).not.toContain('changed since you listed it');
    expect(fake.decide).toHaveBeenCalledWith(
      'bbbbbb22-0000-4000-8000-000000000000',
      'approve',
    );
  });

  it('says how many were already gone when a bulk decision sweeps them', async () => {
    // `getHeld()` does not sweep, so a listing can show entries as
    // "expiring now" while the first `decide()` sweeps the whole overdue
    // backlog and every id comes back 'gone'. Counting those as neither
    // released nor failed leaves the user reading "Released 0 messages."
    // with no reason, while both senders were receipted `expired`.
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    fake.decide.mockReturnValue('gone');

    const result = await run(fake, 'accept all');

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('Released 0 messages.');
    expect(result.content).toContain('2 had already expired or been decided');
  });

  it('allows consecutive decisions after one listing', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    fake.decide = vi.fn(() => {
      messages.shift();
      return 'done';
    });
    await run(fake, '');
    expect((await run(fake, 'accept aaaaaa')).content).toContain('Released');
    expect((await run(fake, 'accept bbbbbb')).content).toContain('Released');
  });
});

describe("formatHeldList for the session's own process", () => {
  it('names an address-less self-sent entry as the own process', () => {
    // A hook injecting into its own session rarely listens for a reply, so
    // it has no `from`; the listing should not call it an unknown session.
    const entry = held({
      msgId: 'aaaaaa11-0000-4000-8000-000000000000',
      content: 'build finished',
      cause: 'explicit-setting',
    });
    const frame = { ...entry.frame };
    delete frame.from;
    const out = formatHeldList([{ ...entry, frame, selfSent: true }]);
    expect(out).toContain('[own process] this session');
    expect(out).not.toContain('unknown session');
  });
});

describe('formatHeldList — remaining time', () => {
  it('says nothing about expiry when holds do not expire', () => {
    const out = formatHeldList([held({ msgId: 'a1b2c3' })], () => null);
    expect(out).not.toContain('left');
    expect(out).not.toContain('expiring');
  });

  it('shows how long a message has left', () => {
    // The sender stops waiting when this runs out, so a review screen
    // that hides its own deadline invites decisions made too late.
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 60_000 })],
      () => 5 * 60_000,
    );
    expect(out).toContain('4 minutes left');
  });

  it('rounds up rather than down', () => {
    // Deliberately off the 60_000 boundary. At exactly one minute
    // `Math.ceil` and `Math.floor` agree, so the property this test is
    // named for would be unpinned -- and the two `Date.now()` reads only
    // have to straddle a millisecond for the sub-minute branch to fire
    // and the assertion to flip.
    //
    // ~90s remaining: `ceil` says 2 minutes, `floor` says 1, for any
    // scheduling drift up to 30s.
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 30_000 })],
      () => 120_000,
    );
    expect(out).toContain('2 minutes left');
  });

  it('ages on the same clock the gate expires on', () => {
    // The gate takes the larger of the wall-clock and monotonic ages, so
    // a wall-only reading here promises time it will not grant: after a
    // backward NTP correction four minutes into a five-minute hold the
    // message expires in about a minute while the wall clock still shows
    // an hour left.
    const perf = vi.spyOn(performance, 'now').mockReturnValue(300_000);
    try {
      const out = formatHeldList(
        [
          held({
            msgId: 'a1b2c3',
            // Wall clock stepped back an hour: this looks like the
            // future, so the wall age is negative.
            heldAt: Date.now() + 56 * 60_000,
            monotonicAt: 0,
          }),
        ],
        () => 5 * 60_000,
      );
      expect(out).toContain('expiring now');
      expect(out).not.toContain('minutes left');
    } finally {
      perf.mockRestore();
    }
  });

  it('does not count seconds nobody can act on', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 55_000 })],
      () => 60_000,
    );
    expect(out).toContain('less than a minute left');
  });

  it('says so when the hold has already run out', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 120_000 })],
      () => 60_000,
    );
    expect(out).toContain('expiring now');
  });

  it('keeps the hold cause alongside the deadline', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() })],
      () => 5 * 60_000,
    );
    expect(out).toContain('held because');
    expect(out).toContain('5 minutes left');
  });
});

describe('controller attribution in the listing', () => {
  it('names the grant, never the frame', () => {
    // This is the screen where a message is judged; a sender that could
    // choose the string shown here could dress itself as a grant.
    const out = formatHeldList([
      held({
        msgId: 'a1b2c3',
        fromName: 'not the grant',
        controller: { id: 'c_0123abcd', label: 'voice bridge' },
      }),
    ]);
    expect(out).toContain('[controller] voice bridge');
    expect(out).not.toContain('not the grant');
  });

  it('still distinguishes a peer from an own process', () => {
    const out = formatHeldList([
      held({ msgId: 'a1b2c3', fromName: 'app-ab' }),
      held({ msgId: 'd4e5f6', selfSent: true }),
    ]);
    expect(out).toContain('[peer] app-ab');
    // Both fall back to the reply address the frame carries; only the
    // bracketed origin separates them.
    expect(out).toContain('[own process] /tmp/peer.sock');
  });

  it('flattens a label a hand edit put newlines and escapes into', () => {
    // The registry is a JSON file the user can edit, and this listing is
    // the screen where untrusted messages are decided: a label that spans
    // lines or repaints the terminal would spoof the review itself.
    const out = formatHeldList([
      held({
        msgId: 'a1b2c3',
        controller: { id: 'c_0123abcd', label: 'voice\nbridge' },
      }),
      held({
        msgId: 'd4e5f6',
        controller: { id: 'c_89abcdef', label: 'dictation\u001b' },
      }),
    ]);
    expect(out).toContain('[controller] voice bridge');
    expect(out).not.toContain('\u001b');
  });
});

describe('/peers controllers', () => {
  it('says what a grant means when none is held', async () => {
    const out = await run(fake, 'controllers');
    expect(out.messageType).toBe('info');
    expect(out.content).toContain('No trusted controllers');
    expect(out.content).toContain('process this session started');
    expect(out.content).toContain('asserts no review class');
    expect(out.content).toContain('crossSessionInbound to "hold"');
    expect(out.content).toContain('qwen sessions controllers add');
  });

  it('lists the grants with their ids', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice bridge', createdAt: 1_700_000_000_000 },
      {
        id: 'c_89abcdef',
        label: 'dictation',
        createdAt: 1_700_000_000_000,
        tokenHash: 'f'.repeat(64),
      },
    ];
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('2 trusted controllers');
    expect(out.content).toContain('c_0123abcd  voice bridge');
    expect(out.content).toContain('c_89abcdef  dictation');
    expect(out.content).toContain('/peers revoke <id>');
    expect(out.content).toContain('unless crossSessionInbound');
    expect(out.content).not.toContain('f'.repeat(64));
  });

  it('renders an out-of-range date as unknown', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice', createdAt: Number.MAX_VALUE },
    ];
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('added unknown');
  });

  it('works even when cross-session messaging is off', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice', createdAt: 1_700_000_000_000 },
    ];
    const out = await run(null, 'controllers', false);
    expect(out.content).toContain('c_0123abcd');
    // The whole off-notice, not one phrasing of it: the listing is served
    // before the off-check and must not carry it.
    expect(out.content).not.toContain('Cross-session messaging');
  });

  it('reports a registry it cannot read as a line, not a crash', async () => {
    controllers.listThrows = 'EACCES';
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('Could not read the trusted controllers');
    expect(out.content).toContain('EACCES');
  });
});

describe('/peers revoke', () => {
  beforeEach(() => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice bridge', createdAt: 1_700_000_000_000 },
    ];
  });

  it('revokes by id and says when it takes effect', async () => {
    fake.forgetController.mockReturnValue(1);
    const out = await run(fake, 'revoke c_0123abcd');
    expect(out.messageType).toBe('info');
    expect(out.content).toContain('Revoked the controller "voice bridge"');
    expect(out.content).toContain(
      'new connections can no longer use its token',
    );
    expect(out.content).toContain(
      '1 held message from it remains parked for review as an ordinary peer message',
    );
    expect(fake.forgetController).toHaveBeenCalledWith('c_0123abcd');
    expect(controllers.records).toHaveLength(0);
  });

  it('works even when this session has no peer inbox', async () => {
    const out = await run(null, 'revoke c_0123abcd', false);
    expect(out.content).toContain('Revoked the controller');
    expect(controllers.records).toHaveLength(0);
  });

  it('asks which one when the id is missing', async () => {
    const out = await run(fake, 'revoke');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('/peers revoke <id>');
    expect(controllers.records).toHaveLength(1);
  });

  it('reports an id nothing holds', async () => {
    const out = await run(fake, 'revoke c_99999999');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('No controller has the id "c_99999999"');
    expect(controllers.records).toHaveLength(1);
  });

  it('reports a failed write as a line', async () => {
    controllers.removeThrows = 'EROFS';
    const out = await run(fake, 'revoke c_0123abcd');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('Could not revoke that controller');
    expect(out.content).toContain('EROFS');
  });

  it('is listed among the subcommands an unknown verb suggests', async () => {
    const out = await run(fake, 'wat');
    expect(out.content).toContain('/peers controllers');
    expect(out.content).toContain('/peers revoke <id>');
  });
});
