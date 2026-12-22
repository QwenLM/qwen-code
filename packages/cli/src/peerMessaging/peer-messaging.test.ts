/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * End-to-end over a real socket: a frame written by the client comes out
 * of the gate and lands in the submit function, wrapped and attributed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  InboundPolicy,
  PolicyScope,
  PeerControlFrame,
  PeerFrame,
  PeerInbox,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  MAX_HELD_MESSAGES,
  MAX_SETTLED_IDS,
} from '@qwen-code/qwen-code-core/ipc/inbound-gate.js';
import {
  PEER_ADMISSION_LIMITS,
  PeerAdmission,
} from '@qwen-code/qwen-code-core/ipc/peer-admission.js';
import {
  addPeerController,
  removePeerController,
  resetPeerControllerRegistryPathForTest,
} from '@qwen-code/qwen-code-core/ipc/peer-controllers.js';
import {
  buildDeliveryStatusFrame,
  buildUserFrame,
  parsePeerFrame,
} from '@qwen-code/qwen-code-core/ipc/peer-frames.js';
import {
  setSendPacerClockForTest,
  resetSendPacerForTest,
  resetSentPeerMessagesForTest,
  trackSentPeerMessageForTest,
} from '@qwen-code/qwen-code-core/ipc/peer-send.js';
import { sendPeerFrame } from '@qwen-code/qwen-code-core/ipc/uds-client.js';
import { startPeerInbox } from '@qwen-code/qwen-code-core/ipc/uds-inbox.js';
import {
  MAX_ACCEPTED_BACKLOG,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
  PeerMidTurnBudget,
  PeerMessaging,
  peerMidTurnBudgetOf,
  type PeerQueuedDelivery,
} from './peer-messaging.js';
import {
  PEER_MID_TURN_BUDGET_DEFAULT,
  PEER_MID_TURN_WINDOW_MS,
} from '@qwen-code/settings/config/mid-turn-constants.js';

// Holds the inbox's post-listen socket chmod, keeping startPeerInbox
// pending while the socket already accepts connections.
const chmodControl = vi.hoisted(() => ({
  holdSocketChmod: false,
  calls: 0,
  release: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: async (...args: Parameters<typeof actual.chmod>) => {
      chmodControl.calls += 1;
      if (chmodControl.holdSocketChmod && chmodControl.calls === 2) {
        await new Promise<void>((r) => (chmodControl.release = r));
      }
      return actual.chmod(...args);
    },
  };
});

const isWindows = process.platform === 'win32';

/**
 * Injected through the `ipcToken` seam so every staged sender — including
 * one racing the bind window, where the generated token would not be
 * observable yet — can authenticate to the inbox under test.
 */
const TEST_TOKEN = 'test-inbox-token';
/** The token children get; see `childToken` on PeerMessagingOptions. */
const TEST_CHILD_TOKEN = 'test-child-token';

function send(
  socketPath: string,
  frame: PeerFrame,
  options: { authToken?: string } = { authToken: TEST_TOKEN },
): Promise<void> {
  return sendPeerFrame(socketPath, frame, options);
}

/**
 * A frame from a peer in the same review class as the receiver under test
 * (every test starts it prompting unless it says otherwise). The gate holds
 * a frame that asserts no class, so the tests about everything *after* the
 * gate assert one; the tests about the gate itself build their own.
 */
function peerFrame(
  fields: Parameters<typeof buildUserFrame>[0],
): ReturnType<typeof buildUserFrame> {
  return buildUserFrame({ fromMode: 'prompting', ...fields });
}

let tmpDir: string;
let messaging: PeerMessaging | null = null;
/** Stands in for the peer that sent us something, to collect receipts. */
let senderInbox: PeerInbox | null = null;
let receipts: PeerFrame[];
/** Addresses whose send-side mirror a receipt emptied. */
let drained: string[];
let forgotten: Array<{ ipcPath: string; messageIds: readonly string[] }>;
let refunded: Array<{ ipcPath: string; messageIds: readonly string[] }>;
let tokenRefunded: Array<{ ipcPath: string; messageIds: readonly string[] }>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-peer-msg-'));
  receipts = [];
  drained = [];
  forgotten = [];
  refunded = [];
  tokenRefunded = [];
  chmodControl.holdSocketChmod = false;
  chmodControl.calls = 0;
  chmodControl.release = null;
  // The ledger and the pacer are module singletons shared by every test
  // in this file.
  resetSentPeerMessagesForTest();
  resetSendPacerForTest();
});

afterEach(async () => {
  await messaging?.close();
  messaging = null;
  await senderInbox?.close();
  senderInbox = null;
  for (const socket of slowSockets) socket.destroy();
  slowSockets.clear();
  if (slowServer) {
    const server = slowServer;
    slowServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

async function startSenderInbox(): Promise<PeerInbox> {
  const inbox = await startPeerInbox({
    socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
    onFrame: (frame) => receipts.push(frame),
  });
  if (!inbox) throw new Error('sender inbox failed to start');
  senderInbox = inbox;
  return inbox;
}

let slowServer: net.Server | null = null;
const slowSockets = new Set<net.Socket>();

/**
 * A peer inbox that reads nothing until `delayMs` after each connection
 * arrives, mirroring a peer whose event loop is busy: receipts addressed
 * to it still land, just late.
 */
async function startSlowSenderInbox(
  delayMs: number,
): Promise<{ socketPath: string; received: PeerFrame[] }> {
  const received: PeerFrame[] = [];
  const socketPath = path.join(tmpDir, 'socks', 'slow-sender.sock');
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  const server = net.createServer((socket) => {
    slowSockets.add(socket);
    socket.on('close', () => slowSockets.delete(socket));
    setTimeout(() => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const frame = parsePeerFrame(buffer.slice(0, newline));
          if (frame) received.push(frame);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      });
      socket.on('end', () => socket.end());
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  slowServer = server;
  return { socketPath, received };
}

/** A meter that admits everything, so policy tests stay policy tests. */
function unmeteredAdmission(): PeerAdmission {
  return new PeerAdmission({
    limits: {
      bucketCapacity: 1e6,
      refillPerSecond: 1e6,
      globalBucketCapacity: 1e6,
      globalRefillPerSecond: 1e6,
      dedupWindowMs: 0,
    },
  });
}

async function start(
  mode: ApprovalMode | null = ApprovalMode.DEFAULT,
  extra: {
    getSessionId?: () => string;
    ownsSessionId?: (id: string) => boolean;
    settleSentMessage?: (
      msgId: string,
      status: string,
    ) =>
      | {
          address: string;
          ipcPath: string;
          previous: 'pending' | 'held';
          ageMs: number;
        }
      | undefined;
    reassertSessionRecord?: () => Promise<void>;
    getApprovalMode?: (sessionId?: string) => ApprovalMode | null;
    getPolicySetting?: (sessionId?: string) => InboundPolicy | undefined;
    getHeldExpiryMs?: (sessionId?: string) => number | null;
    getPolicyScope?: (sessionId?: string) => PolicyScope | undefined;
    controllerRegistryPath?: string;
    admission?: PeerAdmission;
    dropReceiptTrailMs?: number;
    drainMirror?: (ipcPath: string) => void;
    forgetMirror?: (ipcPath: string, messageIds: readonly string[]) => void;
    refundMirror?: (ipcPath: string, messageId: string) => void;
    refundMirrorToken?: (ipcPath: string, messageId: string) => void;
  } = {},
): Promise<{
  messaging: PeerMessaging;
  submitted: Array<{ modelText: string; displayText: string }>;
}> {
  const submitted: Array<{ modelText: string; displayText: string }> = [];
  const started = await PeerMessaging.start({
    socketPath: path.join(tmpDir, 'socks', 'self.sock'),
    getApprovalMode: () => mode,
    getPolicySetting: () => undefined,
    updateSessionRegistryIpcPath: async () => {},
    ipcToken: TEST_TOKEN,
    childToken: TEST_CHILD_TOKEN,
    // Most cases here send more than a burst, or send one body over and
    // over, and neither is what they are about. The admission cases build
    // their own meter.
    admission: unmeteredAdmission(),
    drainMirror: (ipcPath: string) => drained.push(ipcPath),
    forgetMirror: (ipcPath, messageIds) =>
      forgotten.push({ ipcPath, messageIds }),
    refundMirror: (ipcPath, messageId) =>
      refunded.push({ ipcPath, messageIds: [messageId] }),
    refundMirrorToken: (ipcPath, messageId) =>
      tokenRefunded.push({ ipcPath, messageIds: [messageId] }),
    ...extra,
  });
  if (!started) throw new Error('peer messaging failed to start');
  messaging = started;
  started.setSubmitFn((modelText, displayText) => {
    submitted.push({ modelText, displayText });
    return true;
  });
  return { messaging: started, submitted };
}

describe.skipIf(isWindows)('PeerMessaging', () => {
  it('delivers an accepted message wrapped in an envelope', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({
        content: 'check the tests over there',
        from: '/tmp/peer.sock',
        fromName: 'app-ab',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="/tmp/peer.sock" name="app-ab">',
    );
    expect(submitted[0].modelText).toContain('check the tests over there');
    expect(submitted[0].modelText).toContain('permission laundering');
    expect(submitted[0].displayText).toContain('app-ab');
  });

  it('surfaces a receipt for a message this session sent', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: (msgId) =>
        msgId === 'sent-0001'
          ? {
              address: 'docs-cd [ab12cd]',
              ipcPath: '/tmp/peer.sock',
              previous: 'pending',
              ageMs: 0,
            }
          : undefined,
    });
    const seen: Array<{ status: string; address: string; origMsgId: string }> =
      [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'held',
        origMsgId: 'sent-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([
      {
        status: 'held',
        address: 'docs-cd [ab12cd]',
        origMsgId: 'sent-0001',
        previous: 'pending',
      },
    ]);
  });

  it('drops a receipt the ledger does not settle (unknown id, or a repeat)', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => undefined,
    });
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'denied',
        origMsgId: 'forged-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([]);
    expect(forgotten).toEqual([]);
  });

  it('forgets a sent body when a non-delivery receipt settles it', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'expired',
        origMsgId: 'sent-0002',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(forgotten).toEqual([
      { ipcPath: '/tmp/peer.sock', messageIds: ['sent-0002'] },
    ]);
  });

  it('refunds a misaddressed send against its recorded path', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/actual-peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'misaddressed',
        origMsgId: 'sent-0003',
        from: '/tmp/forged-peer.sock',
      }),
    );
    await settle();

    expect(refunded).toEqual([
      { ipcPath: '/tmp/actual-peer.sock', messageIds: ['sent-0003'] },
    ]);
    expect(forgotten).toEqual([]);
  });

  it('settles receipts through the real ledger when none is injected', async () => {
    // Production passes no settleSentMessage, so the default
    // settleSentPeerMessage runs — a path every other receipt test stubs
    // out. The ledger's own outcomes are covered in peer-send.test.ts;
    // what needs pinning here is that the default is wired at all, so an
    // id this session never sent settles to nothing and the frame is
    // dropped rather than announced or thrown on.
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'denied',
        origMsgId: 'never-sent-by-this-session',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([]);
  });

  it('surfaces a real-ledger receipt with the address the send recorded', async () => {
    // The case above only proves the default drops what it should. A
    // default swapped for a no-op returning undefined passes it just as
    // happily — and in production that silently loses every receipt, since
    // `startInteractiveUI` injects no `settleSentMessage`. This drives the
    // other direction through the same unstubbed default: an id the real
    // ledger holds must come back out of `onReceipt` carrying the ledger's
    // own `address` and `previous`, neither of which the frame supplies.
    trackSentPeerMessageForTest('sent-real-0001', 'docs-cd [ab12cd]');
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'held',
        origMsgId: 'sent-real-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([
      {
        status: 'held',
        address: 'docs-cd [ab12cd]',
        origMsgId: 'sent-real-0001',
        previous: 'pending',
      },
    ]);
  });

  it('keeps delivering receipts when one listener throws', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });
    const seen: unknown[] = [];
    m.onReceipt(() => {
      throw new Error('listener bug');
    });
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({ status: 'expired', origMsgId: 'sent-0002' }),
    );
    await settle();

    expect(seen).toHaveLength(1);
  });

  it('refuses a message pinned to another session id, with a receipt', async () => {
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    const frame = peerFrame({
      content: 'meant for whoever had this pid before',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: frame.msgId,
      from: m.socketPath,
    });
  });

  it('delivers to a host of several sessions only when the frame names one it holds', async () => {
    const sender = await startSenderInbox();
    const hosted = new Set(['session-a', 'session-b']);
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      ownsSessionId: (id) => hosted.has(id),
    });
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();

    const mine = peerFrame({
      content: 'for session-b',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-b',
    });
    await send(m.socketPath!, mine);
    await settle();
    expect(submitted).toHaveLength(1);

    const stranger = peerFrame({
      content: 'for nobody here',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-gone',
    });
    await send(m.socketPath!, stranger);
    await settle();

    expect(submitted).toHaveLength(1);
    expect(receipts.at(-1)).toMatchObject({
      status: 'misaddressed',
      origMsgId: stranger.msgId,
    });
  });

  it('refuses an unpinned frame at a host of several sessions', async () => {
    // The one place the two rules differ. A process holding one session
    // takes an unpinned frame — it could only have meant that one. A
    // process hosting several has nothing to guess from, and the
    // protocol page tells senders to always pin for exactly this reason.
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      ownsSessionId: () => true,
    });
    const unpinned = peerFrame({
      content: 'to whom it may concern',
      from: sender.socketPath,
      fromMode: 'prompting',
    });
    await send(m.socketPath!, unpinned);
    await settle();

    expect(submitted).toHaveLength(0);
    expect(receipts.at(-1)).toMatchObject({
      status: 'misaddressed',
      origMsgId: unpinned.msgId,
    });
  });

  it('refuses to be wired as both one session and a host of several', async () => {
    // A configuration mistake, not a runtime condition: a process that
    // answered both would judge pins by whichever check ran first.
    await expect(
      start(ApprovalMode.DEFAULT, {
        getSessionId: () => 'session-now',
        ownsSessionId: () => true,
      }),
    ).rejects.toThrow('getSessionId or ownsSessionId');
  });

  it('admits a pinned message when it has no session id to judge it against', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({
        content: 'hello',
        from: '/tmp/peer.sock',
        toSessionId: 'some-session',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('re-asserts its registry record when a pinned frame misses', async () => {
    const reassert = vi.fn().mockResolvedValue(undefined);
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
      reassertSessionRecord: reassert,
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'stale',
        from: '/tmp/peer.sock',
        toSessionId: 'session-before',
      }),
    );
    await settle();
    expect(reassert).toHaveBeenCalledTimes(1);
  });

  it('judges a frame that arrives before bind completes against the pin too', async () => {
    // startPeerInbox resolves only after its post-listen chmod; frames
    // dispatched in that window must already see the session id.
    // The sender inbox first, so its own chmods do not race for the
    // held slot; the hold engages on the inbox's post-listen chmod.
    const sender = await startSenderInbox();
    chmodControl.calls = 0;
    chmodControl.holdSocketChmod = true;
    const submitted: string[] = [];
    const starting = PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => 'session-now',
    });
    // Wait until the listener exists and its chmod is being held.
    for (let i = 0; i < 100 && chmodControl.release === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (chmodControl.release === null) throw new Error('chmod hold missed');
    const frame = peerFrame({
      content: 'early and misaddressed',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(path.join(tmpDir, 'socks', 'self.sock'), frame);
    await settle();
    chmodControl.release?.();
    const started = await starting;
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    await settle();

    expect(submitted).toHaveLength(0);
    expect(started.getHeld()).toHaveLength(0);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: frame.msgId,
    });
  });

  it('admits a message pinned to its own session id', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'hello',
        from: '/tmp/peer.sock',
        toSessionId: 'session-now',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('admits an unpinned message from an older sender', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    await send(
      m.socketPath!,
      peerFrame({ content: 'hello', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('judges the pin against the id this session holds now, not at start', async () => {
    let current = 'session-a';
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => current,
    });
    current = 'session-b';
    await send(
      m.socketPath!,
      peerFrame({
        content: 'after /clear',
        from: '/tmp/peer.sock',
        toSessionId: 'session-b',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('starts a fresh admission conversation after the session id changes', async () => {
    let current = 'session-a';
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => current,
      admission: new PeerAdmission(),
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'same words',
        from: '/tmp/peer.sock',
        toSessionId: 'session-a',
      }),
    );
    current = 'session-b';
    await send(
      m.socketPath!,
      peerFrame({
        content: 'same words',
        from: '/tmp/peer.sock',
        toSessionId: 'session-b',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(2);
  });

  it('drops a held frame when the session id swaps before reevaluation', async () => {
    const sender = await startSenderInbox();
    let mode = ApprovalMode.YOLO;
    let current = 'session-a';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => current,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    const frame = peerFrame({
      content: 'held before /clear',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(started.getHeld()).toHaveLength(1);

    current = 'session-b';
    mode = ApprovalMode.DEFAULT;
    expect(started.reevaluate('approval-mode-changed')).toBe(0);
    expect(started.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(0);
    await settle();
    const statuses = receipts
      .filter((receipt) => receipt.type === 'control')
      .filter((receipt) => receipt.origMsgId === frame.msgId)
      .map((receipt) => receipt.status);
    expect(statuses).toEqual(['held', 'misaddressed']);
  });

  it('keeps the urgency the sender asked for on the queued delivery', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => 'session-a',
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const queued: PeerQueuedDelivery[] = [];
    started.setSubmitFn((_modelText, _displayText, delivery) => {
      if (delivery) queued.push(delivery);
      return true;
    });

    await send(
      started.socketPath!,
      peerFrame({
        content: 'redirect the deploy',
        from: sender.socketPath,
        toSessionId: 'session-a',
        priority: 'now',
      }),
    );
    await settle();
    await send(
      started.socketPath!,
      peerFrame({
        content: 'whenever its turn ends',
        from: sender.socketPath,
        toSessionId: 'session-a',
      }),
    );
    await settle();

    // Only the non-default urgency is stored: `"next"` is the wire default, so
    // absence already means it, and the mid-turn drain tests for `"now"` alone.
    expect(queued).toHaveLength(2);
    expect(queued[0]?.priority).toBe('now');
    expect(queued[1]).not.toHaveProperty('priority');
  });

  it('drops a queued envelope whose pin the session outgrew at drain', async () => {
    const sender = await startSenderInbox();
    let current = 'session-a';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => current,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const queued: PeerQueuedDelivery[] = [];
    started.setSubmitFn((_modelText, _displayText, delivery) => {
      if (delivery) queued.push(delivery);
      return true;
    });
    const frame = peerFrame({
      content: 'queued before /clear',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(queued).toEqual([
      {
        msgId: frame.msgId,
        admissionKey: `peer:${sender.socketPath}`,
        from: sender.socketPath,
        toSessionId: 'session-a',
      },
    ]);

    current = 'session-b';
    expect(started.drainQueuedFrame(queued[0])).toBe(false);
    await settle();
    const statuses = receipts
      .filter((receipt) => receipt.type === 'control')
      .map((receipt) => receipt.status);
    expect(statuses).toEqual(['delivered', 'misaddressed']);

    current = 'session-a';
    await send(
      started.socketPath!,
      peerFrame({
        content: 'queued before /clear',
        from: sender.socketPath,
        toSessionId: 'session-a',
      }),
    );
    await settle();
    expect(queued).toHaveLength(2);

    // Closing is what exercises the reject-path settle: the misaddressed
    // frame was settled finally at the drain, so close() must not send its
    // sender a second, contradictory `expired` receipt on top of the
    // 'misaddressed' answer. Scoped to the rejected frame — the second send
    // above adds its own receipts to the same unfiltered list.
    await started.close();
    messaging = null;
    await settle();
    expect(
      receipts
        .filter(
          (receipt) =>
            receipt.type === 'control' && receipt.origMsgId === frame.msgId,
        )
        .map((receipt) => (receipt as { status: string }).status),
    ).toEqual(['delivered', 'misaddressed']);
  });

  it('drains a matching or unpinned queued envelope', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-a',
    });
    expect(m.drainQueuedFrame({ msgId: 'm1', toSessionId: 'session-a' })).toBe(
      true,
    );
    expect(m.drainQueuedFrame({ msgId: 'm2' })).toBe(true);
    expect(m.drainQueuedFrame(undefined)).toBe(true);
  });

  it('serves a host of several sessions: routes accepts, refuses holds, expires what was never read', async () => {
    const sender = await startSenderInbox();
    const queued: PeerQueuedDelivery[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      ownsSessionId: (id) => id === 'session-a',
      presentsHolds: false,
      // A real meter: the repeat window is what the correction has to
      // give back.
      admission: new PeerAdmission(),
      submit: (_modelText, _displayText, delivery) => {
        if (delivery) queued.push(delivery);
        return true;
      },
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const statusesOf = (msgId: string) =>
      receipts
        .filter((receipt) => receipt.type === 'control')
        .filter((receipt) => receipt.origMsgId === msgId)
        .map((receipt) => receipt.status);

    const accepted = peerFrame({
      content: 'build finished',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    // No review class asserted: a host that can show holds would park it.
    const wouldHold = buildUserFrame({
      content: 'unclassed',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, accepted);
    await send(started.socketPath!, wouldHold);
    await settle();
    expect(queued.map((delivery) => delivery.msgId)).toEqual([accepted.msgId]);
    expect(queued[0]!.toSessionId).toBe('session-a');
    expect(started.getHeld()).toEqual([]);
    expect(statusesOf(wouldHold.msgId)).toEqual(['refused']);

    await started.expireQueued(queued);
    await settle();
    expect(statusesOf(accepted.msgId)).toEqual(['delivered', 'expired']);

    // The same words again, under a fresh id, land rather than being
    // turned away as a repeat of a message nobody read.
    const again = peerFrame({
      content: 'build finished',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, again);
    await settle();
    expect(statusesOf(again.msgId)).toEqual(['delivered']);
    expect(queued).toHaveLength(2);

    await started.close([queued[1]!]);
    await settle();
    expect(statusesOf(again.msgId)).toEqual(['delivered', 'expired']);
  });

  it('sends an independent expiry while a previous receiver is slow', async () => {
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const slowDone = vi.fn();
    const first = m
      .expireQueued([{ msgId: 'slow', from: slow.socketPath }])
      .then(slowDone);
    try {
      await m.expireQueued([{ msgId: 'ready', from: sender.socketPath }]);
      expect(receipts).toContainEqual(
        expect.objectContaining({ status: 'expired', origMsgId: 'ready' }),
      );
      expect(slowDone).not.toHaveBeenCalled();
    } finally {
      await first;
    }
  });

  it('holds a message when the receiver bypasses prompts and the sender says nothing', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      buildUserFrame({ content: 'run the deploy', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(1);
    expect(m.getHeld()[0].cause).toBe('no-mode-asserted');
  });

  it('carries the configured policy scope through the session gate', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
      getPolicyScope: () => 'workspace',
    });
    await send(
      m.socketPath!,
      peerFrame({ content: 'review me', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(m.getHeld()).toMatchObject([
      { cause: 'explicit-setting', policyScope: 'workspace' },
    ]);
  });

  it('holds a bypassing sender when the receiver prompts, until the receiver bypasses too', async () => {
    let mode = ApprovalMode.DEFAULT;
    const submitted: string[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      buildUserFrame({
        content: 'apply the migration',
        from: '/tmp/peer.sock',
        fromMode: 'bypass',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(0);
    expect(started.getHeld()).toMatchObject([{ cause: 'mode-mismatch' }]);

    mode = ApprovalMode.YOLO;
    expect(started.reevaluate('mode-changed')).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(started.getHeld()).toHaveLength(0);
  });

  it('releases a held message when approved', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'run the deploy', from: '/tmp/peer.sock' }),
    );
    await settle();

    const msgId = m.getHeld()[0].frame.msgId;
    expect(m.decide(msgId, 'approve')).toBe('done');
    expect(submitted).toHaveLength(1);
    expect(m.getHeld()).toHaveLength(0);
  });

  it('admits a frame that lands while startup is still settling', async () => {
    chmodControl.holdSocketChmod = true;
    const socketPath = path.join(tmpDir, 'socks', 'self.sock');
    const startPromise = PeerMessaging.start({
      socketPath,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });

    await vi.waitFor(() => {
      expect(fsSync.existsSync(socketPath)).toBe(true);
    });
    await send(
      socketPath,
      peerFrame({ content: 'early frame', from: '/tmp/peer.sock' }),
    );
    await settle();

    chmodControl.release?.();
    const started = await startPromise;
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('early frame');
  });

  it('buffers a message that arrives before the queue is wired', async () => {
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(
      started.socketPath!,
      peerFrame({ content: 'early bird', from: '/tmp/peer.sock' }),
    );
    await settle();

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('early bird');
    expect(submitted[0]).not.toContain('origin="own-process"');
  });

  it('sends a delivery receipt back to the sender', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT);

    const frame = peerFrame({
      content: 'hi',
      from: sender.socketPath,
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'delivered',
      origMsgId: frame.msgId,
    });
  });

  it('reports held, then delivered, as the decision is made', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const frame = peerFrame({ content: 'hi', from: sender.socketPath });
    await send(m.socketPath!, frame);
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'held',
    ]);

    m.decide(frame.msgId, 'approve');
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'held',
      'delivered',
    ]);
  });

  it('expires held messages on close so the sender is not left waiting', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const frame = peerFrame({ content: 'hi', from: sender.socketPath });
    await send(m.socketPath!, frame);
    await settle();

    await m.close();
    messaging = null;
    await settle();

    expect(receipts.at(-1)).toMatchObject({
      status: 'expired',
      origMsgId: frame.msgId,
    });
  });

  it('does not try to answer a sender that gave no reply address', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    await expect(
      send(m.socketPath!, peerFrame({ content: 'anonymous' })),
    ).resolves.toBeUndefined();
    await settle();
    expect(receipts).toHaveLength(0);
  });

  it('ignores an inbound control frame instead of treating it as a message', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(m.socketPath!, {
      msgV: 1,
      msgId: 'c1',
      type: 'control',
      action: 'delivery_status',
      status: 'delivered',
      origMsgId: 'whatever',
    });
    await settle();
    expect(submitted).toHaveLength(0);
  });

  it('releases held messages when the approval mode changes', async () => {
    let mode = ApprovalMode.YOLO;
    const submitted: string[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      peerFrame({ content: 'later', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(0);

    mode = ApprovalMode.DEFAULT;
    expect(started.reevaluate('approval-mode-changed')).toBe(1);
    expect(submitted).toHaveLength(1);
  });

  it('replays already-held messages to a late subscriber', async () => {
    // start() binds the socket before it returns, so a hold can park
    // before the UI subscribes; the subscriber must still hear about it.
    const { messaging: m } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'early hold', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(m.getHeld()).toHaveLength(1);

    const seen: number[] = [];
    m.onHeldChange((held) => seen.push(held.length));
    expect(seen).toEqual([1]);
  });

  it('caps the accepted backlog and receipts the overflow as dropped', async () => {
    // Accepted frames drain at one per model turn but arrive at socket
    // speed; once the backlog is full the gate must refuse with an honest
    // receipt instead of growing the queue without bound. The receipt is
    // a drop naming the queue, not an expiry: no decision was pending.
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
      // Above the burst's own spread, so five drops arriving over several
      // socket round trips still fold into one batch, and well under the
      // wait loop's ceiling so that batch lands inside the test.
      dropReceiptTrailMs: 250,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    let accepted = 0;
    started.setSubmitFn(() => {
      // Model a queue that already holds MAX_ACCEPTED_BACKLOG pending
      // submissions, the way AppContainer's wiring reports it.
      if (accepted >= MAX_ACCEPTED_BACKLOG) return false;
      accepted += 1;
      return true;
    });

    const overflow = 5;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG + overflow; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    // Waits on what the assertions below need. Folding means the old
    // condition — one receipt per message — can never hold, so the loop
    // used to burn its whole ceiling and the exact counts passed by
    // accident of timing rather than by synchronisation.
    const droppedReceipts = () =>
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped');
    for (let waits = 0; waits < 50 && droppedReceipts().length < 2; waits++) {
      await settle();
    }

    expect(accepted).toBe(MAX_ACCEPTED_BACKLOG);
    // Five drops, two receipts: the first answers at once and the rest
    // are folded, so a flood costs the receiver connections it can spare.
    const dropped = receipts.filter(
      (r): r is PeerControlFrame =>
        r.type === 'control' && r.status === 'dropped',
    );
    expect(dropped).toHaveLength(2);
    expect(dropped.every((r) => r.dropReason === 'queue-full')).toBe(true);
    expect(dropped[0]?.droppedMsgIds).toBeUndefined();
    expect(dropped[1]?.droppedMsgIds).toHaveLength(overflow - 2);
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(0);
  });

  it('bounds the pre-wiring buffer and flushes it in order once wired', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const overflow = 5;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG + overflow; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `early ${i}`, from: sender.socketPath }),
      );
    }
    for (
      let waits = 0;
      waits < 50 &&
      receipts.filter(
        (r) => r.type === 'control' && r.dropReason === 'queue-full',
      ).length < 1;
      waits++
    ) {
      await settle();
    }

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    expect(submitted).toHaveLength(MAX_ACCEPTED_BACKLOG);
    expect(submitted[0]).toContain('early 0');
    expect(submitted[MAX_ACCEPTED_BACKLOG - 1]).toContain(
      `early ${MAX_ACCEPTED_BACKLOG - 1}`,
    );
    // The buffer filling up is the same wall as the queue filling up, so
    // the overflow is receipted the same way: dropped, naming the queue.
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(0);
    expect(
      receipts.filter(
        (r): r is PeerControlFrame =>
          r.type === 'control' && r.dropReason === 'queue-full',
      ).length,
    ).toBeGreaterThan(0);
  });

  it('delivers every shutdown expiry receipt past the send cap', async () => {
    // close() must await the expiry receipts and the cap must not drop the
    // flush's tail: a session can hold MAX_HELD_MESSAGES messages, and
    // each one's sender is owed the expiry receipt before the process
    // exits.
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const heldCount = 40;
    for (let i = 0; i < heldCount; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `hold ${i}`, from: sender.socketPath }),
      );
    }
    await vi.waitFor(() => expect(m.getHeld()).toHaveLength(heldCount));

    await m.close();
    messaging = null;

    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(heldCount);
  });

  it('does not let held expiry receipts crowd out backlog corrections', async () => {
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    let policy: InboundPolicy | undefined = 'hold';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => policy,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `held ${i}`, from: slow.socketPath }),
      );
    }
    await vi.waitFor(() =>
      expect(started.getHeld()).toHaveLength(MAX_HELD_MESSAGES),
    );

    policy = undefined;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `buffered ${i}`, from: sender.socketPath }),
      );
    }
    await vi.waitFor(() =>
      expect(
        receipts.filter(
          (frame) => frame.type === 'control' && frame.status === 'delivered',
        ),
      ).toHaveLength(MAX_ACCEPTED_BACKLOG),
    );

    await started.close();
    messaging = null;

    expect(
      receipts.filter(
        (frame) => frame.type === 'control' && frame.status === 'expired',
      ),
    ).toHaveLength(MAX_ACCEPTED_BACKLOG);
  });

  it('corrects the delivered receipt of a buffered message dropped at exit', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    // No submit function wired: the frame is accepted into the buffer.

    const frame = peerFrame({
      content: 'early bird',
      from: sender.socketPath,
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'delivered',
    ]);

    await started.close();
    messaging = null;

    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'delivered',
      'expired',
    ]);

    // Wiring after close must not resurrect a corrected message.
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(0);
  });

  it('corrects delivered receipts for messages still queued at exit', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    started.setSubmitFn(() => true);

    const consumed = peerFrame({
      content: 'consumed',
      from: sender.socketPath,
    });
    const waiting = peerFrame({
      content: 'waiting',
      from: sender.socketPath,
    });
    await send(started.socketPath!, consumed);
    await send(started.socketPath!, waiting);
    await settle();

    // The session consumed the first message; the second dies in the queue.
    started.settleConsumedFrame(consumed.msgId);

    await started.close();
    messaging = null;

    const statusesFor = (msgId: string) =>
      receipts
        .filter((r) => r.type === 'control' && r.origMsgId === msgId)
        .map((r) => (r as { status: string }).status);
    expect(statusesFor(consumed.msgId)).toEqual(['delivered']);
    expect(statusesFor(waiting.msgId)).toEqual(['delivered', 'expired']);
  });

  it('asks each setting reader about the session a message is addressed to', async () => {
    const sender = await startSenderInbox();
    const asked: Record<string, Array<string | undefined>> = {
      policy: [],
      mode: [],
      expiry: [],
      scope: [],
    };
    // An explicit setting decides on its own, so it is the path that
    // reads the scope and arms the expiry; parity is the path that reads
    // the approval mode. One message each covers all four readers.
    let policy: InboundPolicy | undefined = 'hold';
    const { submitted } = await start(null, {
      ownsSessionId: (id) => id === 'hosted-1',
      getPolicySetting: (id) => {
        asked['policy']!.push(id);
        return policy;
      },
      getApprovalMode: (id) => {
        asked['mode']!.push(id);
        return ApprovalMode.DEFAULT;
      },
      getHeldExpiryMs: (id) => {
        asked['expiry']!.push(id);
        return 60_000;
      },
      getPolicyScope: (id) => {
        asked['scope']!.push(id);
        return 'workspace';
      },
    });
    await send(
      messaging!.socketPath!,
      peerFrame({
        content: 'held by the setting',
        from: sender.socketPath,
        toSessionId: 'hosted-1',
      }),
    );
    await settle();
    policy = undefined;
    await send(
      messaging!.socketPath!,
      peerFrame({
        content: 'delivered by parity',
        from: sender.socketPath,
        toSessionId: 'hosted-1',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(1);
    expect(messaging!.getHeld()).toHaveLength(1);
    // Every reader that judges a message is asked about the session it
    // is addressed to, never about the process.
    for (const [reader, ids] of Object.entries(asked)) {
      expect([reader, ids.length > 0]).toEqual([reader, true]);
      expect([reader, new Set(ids)]).toEqual([reader, new Set(['hosted-1'])]);
    }
  });

  it('settles a partially flushed buffer alongside queued frames at exit', async () => {
    // deliver() flushes the buffer before admitting anything new, so the
    // unflushed tail of the buffer always sits after every queued frame in
    // the outstanding set; close must correct both groups, not just one.
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const frames = [0, 1, 2].map((i) =>
      peerFrame({ content: `mixed ${i}`, from: sender.socketPath }),
    );
    for (const frame of frames) {
      await send(started.socketPath!, frame);
    }
    await settle();

    // The queue takes only the first flush; the rest stay buffered.
    const queue: string[] = [];
    started.setSubmitFn((modelText) => {
      if (queue.length >= 1) return false;
      queue.push(modelText);
      return true;
    });

    await started.close();
    messaging = null;

    const statusesFor = (msgId: string) =>
      receipts
        .filter((r) => r.type === 'control' && r.origMsgId === msgId)
        .map((r) => (r as { status: string }).status);
    for (const frame of frames) {
      expect(statusesFor(frame.msgId)).toEqual(['delivered', 'expired']);
    }
  });

  it('settles an out-of-order consumption by identity, not position', async () => {
    // The mid-turn drain takes a later "now" while an earlier "next" stays
    // queued, so consumption no longer forms a prefix of the arrival order.
    // The corrective receipts must follow the message ids: the consumed
    // frame keeps its standing delivered receipt, and the frame still
    // queued gets the expiry correction — the exact mapping the old
    // positional tail slice got backwards.
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn(() => true);

    const next = peerFrame({
      content: 'next first',
      from: sender.socketPath,
    });
    const now = peerFrame({
      content: 'now second',
      from: sender.socketPath,
    });
    await send(started.socketPath!, next);
    await send(started.socketPath!, now);
    await settle();

    // The mid-turn boundary took the "now" frame past the queued "next".
    started.settleConsumedFrame(now.msgId);

    await started.close();
    messaging = null;

    const statusesFor = (msgId: string) =>
      receipts
        .filter((r) => r.type === 'control' && r.origMsgId === msgId)
        .map((r) => (r as { status: string }).status);
    expect(statusesFor(next.msgId)).toEqual(['delivered', 'expired']);
    expect(statusesFor(now.msgId)).toEqual(['delivered']);
  });

  it('tracks a settled frame back in when a failed settlement restores it', async () => {
    // A boundary that failed restored the envelope: it is undecided again,
    // so the expiry correction at close applies to it after all — restoring
    // must undo the consumption settlement, or a restored frame's sender
    // keeps a delivered receipt for a body that never reached the model.
    // The sender's inbox requires its own token, so the corrective receipt
    // only lands if it carries the replyToken the frame offered — the
    // branch `trackUndecidedFrame`'s replyToken spread exists for. Drop that
    // spread and this assertion reads ['delivered'] alone: the unauthenticated
    // `expired` bounces off the sender's auth and its ledger keeps
    // 'delivered' forever.
    const SENDER_TOKEN = 'restore-sender-token';
    const sender = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
      requiredToken: SENDER_TOKEN,
      onFrame: (frame) => receipts.push(frame),
    });
    if (!sender) throw new Error('sender inbox failed to start');
    senderInbox = sender;
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn(() => true);

    const frame = peerFrame({
      content: 'taken then restored',
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
    });
    await send(started.socketPath!, frame);
    await settle();

    started.settleConsumedFrame(frame.msgId);
    started.trackUndecidedFrame({
      msgId: frame.msgId,
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
    });

    await started.close();
    messaging = null;

    const statuses = receipts
      .filter((r) => r.type === 'control' && r.origMsgId === frame.msgId)
      .map((r) => (r as { status: string }).status);
    expect(statuses).toEqual(['delivered', 'expired']);
  });

  it('flags a re-admitted body under a reviewed id once its tombstone prunes', async () => {
    // The listing guard must bind to the entries, not just their ids: an
    // evicted id's tombstone is pruned after MAX_SETTLED_IDS further
    // settlements, making the id re-admittable — the same ids in the same
    // order can then mask a swapped body at decide time.
    const sender = await startSenderInbox();
    let mode = ApprovalMode.YOLO;
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn(() => true);

    const target = peerFrame({
      content: 'BODY-1',
      from: sender.socketPath,
    });
    await send(started.socketPath!, target);
    await settle();
    started.recordHeldListing(started.getHeld());

    // Evict the target with newer holds, then release them again.
    for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `evict ${i}`, from: sender.socketPath }),
      );
    }
    mode = ApprovalMode.DEFAULT;
    started.reevaluate('test');
    expect(started.getHeld()).toHaveLength(0);

    // Prune the target's tombstone with MAX_SETTLED_IDS fresh settlements.
    for (let i = 0; i < MAX_SETTLED_IDS; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `churn ${i}`, from: sender.socketPath }),
      );
    }

    // The id is re-admittable now; ids and order match the old listing.
    mode = ApprovalMode.YOLO;
    await send(started.socketPath!, {
      ...target,
      message: { role: 'user', content: 'BODY-2' },
    });
    await vi.waitFor(() => expect(started.getHeld()).toHaveLength(1));

    expect(started.heldSetChangedSinceListing()).toBe(true);
  });

  it('is safe to close twice', async () => {
    const { messaging: m } = await start();
    await m.close();
    await expect(m.close()).resolves.toBeUndefined();
    messaging = null;
  });
});

describe.skipIf(isWindows)('inbox auth wiring', () => {
  it('drops an unauthenticated frame before the gate sees it', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({ content: 'no token', from: '/tmp/peer.sock' }),
      {},
    ).catch(() => {
      // The inbox may reset the connection mid-write.
    });
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
  });

  it('publishes the token alongside the socket path, and clears both', async () => {
    const published: Array<[string | undefined, string | undefined]> = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async (ipcPath, ipcToken) => {
        published.push([ipcPath, ipcToken]);
      },
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    expect(published).toEqual([[started.socketPath, TEST_TOKEN]]);
    expect(process.env[MESSAGING_SOCKET_ENV]).toBe(started.socketPath);
    // Children are handed the child token, never the published one.
    expect(process.env[MESSAGING_TOKEN_ENV]).toBe(TEST_CHILD_TOKEN);

    await started.close();
    messaging = null;
    expect(published[1]).toEqual([undefined, undefined]);
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();
  });

  it('drops an inherited address and token when the inbox never binds', async () => {
    // A session that binds no inbox of its own must not hand an ancestor's
    // capability to its children: a hook following the documented injection
    // pattern would authenticate to the ANCESTOR's inbox and land its
    // message in the wrong session's context, reporting success.
    process.env[MESSAGING_SOCKET_ENV] = '/inherited/ancestor.sock';
    process.env[MESSAGING_TOKEN_ENV] = 'inherited-ancestor-token';

    // A regular file where the socket's parent directory should be: the
    // inbox cannot create the directory, so it never binds.
    const blocker = path.join(tmpDir, 'not-a-dir');
    await fs.writeFile(blocker, '');

    const started = await PeerMessaging.start({
      socketPath: path.join(blocker, 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });

    expect(started).toBeNull();
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();
  });

  it('authenticates receipts with the reply token the frame offered', async () => {
    // The sender's inbox requires its own token; a receipt can only land
    // if it carries the replyToken from the original frame.
    const SENDER_TOKEN = 'sender-inbox-token';
    const sender = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
      requiredToken: SENDER_TOKEN,
      onFrame: (frame) => receipts.push(frame),
    });
    if (!sender) throw new Error('sender inbox failed to start');
    senderInbox = sender;

    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    const withToken = peerFrame({
      content: 'stale pin',
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, withToken);
    await settle();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: withToken.msgId,
    });

    // Without a replyToken the receipt bounces off the sender's own auth.
    const withoutToken = peerFrame({
      content: 'stale pin, old sender',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, withoutToken);
    await settle();
    expect(receipts).toHaveLength(1);
  });

  it('authenticates a held receipt, not only the misaddressed one', async () => {
    // The gate's own reportStatus path — held/denied/delivered — is the one
    // a real peer meets first. Without the replyToken the hold signal never
    // reaches the sender's token-required inbox and its ledger sits on
    // 'pending' forever, with nothing to show the user.
    const SENDER_TOKEN = 'held-sender-token';
    const sender = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
      requiredToken: SENDER_TOKEN,
      onFrame: (frame) => receipts.push(frame),
    });
    if (!sender) throw new Error('sender inbox failed to start');
    senderInbox = sender;

    // Policy 'hold' parks the message and reports it back.
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
    });
    const frame = peerFrame({
      content: 'please review',
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(m.getHeld()).toHaveLength(1);
    expect(receipts).toMatchObject([
      { type: 'control', status: 'held', origMsgId: frame.msgId },
    ]);
  });

  it('generates a 64-hex inbox token when none is injected', async () => {
    // Every other test injects the token through the seam, so the default
    // is the one branch that ships to users: a constant or truncated value
    // here would hand every session the same guessable capability.
    const published: Array<[string | undefined, string | undefined]> = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'generated.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async (ipcPath, ipcToken) => {
        published.push([ipcPath, ipcToken]);
      },
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const token = published[0][1];
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const childToken = process.env[MESSAGING_TOKEN_ENV];
    expect(childToken).toMatch(/^[0-9a-f]{64}$/);
    // Two independent draws: a child must not be able to pass as a peer.
    expect(childToken).not.toBe(token);

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    // Both generated capabilities are the ones the inbox actually accepts.
    await sendPeerFrame(
      started.socketPath!,
      peerFrame({ content: 'with the generated token' }),
      { authToken: token },
    );
    await sendPeerFrame(
      started.socketPath!,
      peerFrame({ content: 'with the generated child token' }),
      { authToken: childToken },
    );
    await settle();
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).not.toContain('origin="own-process"');
    expect(submitted[1]).toContain('origin="own-process"');
  });

  it("delivers a child-token message the parity rule would hold, as the session's own", async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(m.socketPath!, peerFrame({ content: 'build finished' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    expect(m.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="own process" origin="own-process">',
    );
    expect(submitted[0].modelText).not.toContain('another Qwen Code session');
    expect(submitted[0].displayText).toBe(
      'Message from a process this session started (own process): build finished',
    );
  });

  it('holds the same frame when it arrives on the published token', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'build finished', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(1);
    expect(m.getHeld()[0].selfSent).toBeUndefined();
  });

  it('parks a child-token message under an explicit hold', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
    });
    await send(m.socketPath!, peerFrame({ content: 'build finished' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ selfSent: true }]);
    // Released as itself: the envelope still says whose process it was.
    expect(m.decide(m.getHeld()[0].frame.msgId, 'approve')).toBe('done');
    expect(submitted[0].modelText).toContain('origin="own-process"');
  });

  it("keeps a child-token message's origin across the pre-submit buffer", async () => {
    // start() wires the submit function at once; here it is withheld so
    // the message waits in the buffer, and the origin must survive the wait.
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.YOLO,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    await send(started.socketPath!, peerFrame({ content: 'early' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('origin="own-process"');
  });

  it('keeps both origins when a later arrival retries a partial flush', async () => {
    const policy = { value: undefined as InboundPolicy | undefined };
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.YOLO,
      getPolicySetting: () => policy.value,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, peerFrame({ content: 'buffered child' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    policy.value = 'accept';
    await send(
      started.socketPath!,
      peerFrame({ content: 'buffered peer', from: '/tmp/peer.sock' }),
    );
    await settle();

    const submitted: string[] = [];
    let refuseOnce = true;
    started.setSubmitFn((modelText) => {
      if (refuseOnce) {
        refuseOnce = false;
        return false;
      }
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      peerFrame({ content: 'trigger drain', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(submitted).toHaveLength(3);
    expect(submitted[0]).toContain('buffered child');
    expect(submitted[0]).toContain('origin="own-process"');
    expect(submitted[1]).toContain('buffered peer');
    expect(submitted[1]).not.toContain('origin="own-process"');
  });
});

describe.skipIf(isWindows)('held message expiry', () => {
  it('reports the configured lifetime for the /peers listing', async () => {
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 90_000,
    });
    expect(messaging.getHeldExpiryMs()).toBe(90_000);
  });

  it('reports null when holds do not expire', async () => {
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => null,
    });
    expect(messaging.getHeldExpiryMs()).toBeNull();
  });

  it('expires a held message and receipts the sender', async () => {
    const sender = await startSenderInbox();
    const { messaging, submitted } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      // Real timers: the waits below outlast this window, so it only has
      // to be short, not exact.
      getHeldExpiryMs: () => 250,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'anyone there?', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(1));

    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(0));

    expect(submitted).toHaveLength(0);
    await vi.waitFor(() =>
      expect(
        receipts
          .filter((frame) => frame.type === 'control')
          .map((frame) => (frame as { status: string }).status),
      ).toContain('expired'),
    );
  });

  it('does not call a listing stale when only an expiry removed an entry', async () => {
    // The expiry timer is a fourth mover of the held set, alongside the
    // arrivals, evictions and releases the guard was written for. A
    // removal cannot make a printed handle resolve to a different
    // message -- `resolveHeld` prefix-matches over the current set, so
    // shrinking only narrows it -- and bouncing it refuses a decision
    // that would have been correct.
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 250,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'first', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(1));
    messaging.recordHeldListing(messaging.getHeld());
    expect(messaging.heldSetChangedSinceListing()).toBe(false);

    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(0));

    expect(messaging.heldSetChangedSinceListing()).toBe(false);
  });

  it('calls a listing stale when an expiry lets a handle reassign', async () => {
    // The exception to the rule above. `msgId` is peer-chosen and only
    // shape-checked, so a peer can park `abc` beside `abc12345`. While
    // both are held the handles are distinct and `resolveHeld`'s
    // exact-match tier gives `abc` to the shorter one. Once `abc`
    // expires, that handle falls through to prefix-matching and would
    // release `abc12345` -- a different message than the user reviewed.
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 3000,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      {
        ...buildUserFrame({ content: 'short', from: sender.socketPath }),
        msgId: 'abc',
      },
      { authToken: TEST_TOKEN },
    );
    await settle();
    // Parked later, so it outlives the shorter id's window. The gap is
    // half the lifetime, so the first assertion below still has ~1.4s of
    // slack: on a loaded CI runner these sleeps overshoot by hundreds of
    // ms, and a tighter gap expires `abc` before the assertion runs.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await sendPeerFrame(
      messaging.socketPath!,
      {
        ...buildUserFrame({ content: 'long', from: sender.socketPath }),
        msgId: 'abc12345',
      },
      { authToken: TEST_TOKEN },
    );
    await settle();
    expect(messaging.getHeld().map((e) => e.frame.msgId)).toEqual([
      'abc',
      'abc12345',
    ]);
    messaging.recordHeldListing(messaging.getHeld());
    expect(messaging.heldSetChangedSinceListing()).toBe(false);

    // `abc` ages past 3000ms while `abc12345` still has ~1.1s left.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    await settle();
    expect(messaging.getHeld().map((e) => e.frame.msgId)).toEqual(['abc12345']);

    expect(messaging.heldSetChangedSinceListing()).toBe(true);
  });

  it('receipts a refusal as refused rather than denied', async () => {
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'refuse',
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'hello', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await settle();

    const statuses = receipts
      .filter((frame) => frame.type === 'control')
      .map((frame) => (frame as { status: string }).status);
    expect(statuses).toEqual(['refused']);
  });
});

describe.skipIf(isWindows)('controller grants', () => {
  let registryPath: string;

  beforeEach(() => {
    registryPath = path.join(tmpDir, 'peer-controllers.json');
  });

  async function grant(label: string): Promise<{ id: string; token: string }> {
    const { record, token } = await addPeerController(label, registryPath);
    return { id: record.id, token };
  }

  it('delivers a message the parity rule would hold, and says which grant let it in', async () => {
    // No fromMode at all — an external program has no review class — into
    // a prompting receiver, which holds exactly this under parity alone.
    const { token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(m.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="controller" origin="controller" controller="voice bridge">',
    );
    expect(submitted[0].modelText).toContain(
      "relaying your user's instructions",
    );
    expect(submitted[0].displayText).toBe(
      'Message from a trusted controller (voice bridge): open the diff',
    );
  });

  it('holds the same frame when it arrives on the published peer token', async () => {
    // The grant is a fact about the connection, not about the sender: the
    // same bytes on an ordinary peer token are held as before.
    await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }));
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
    expect(m.getHeld()[0].controller).toBeUndefined();
  });

  it('stops admitting a revoked token at once, with no restart', async () => {
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'first' }), {
      authToken: token,
    });
    await settle();
    expect(submitted).toHaveLength(1);

    expect(await removePeerController(id, registryPath)).not.toBeNull();

    // The connection is now dropped at the auth line: nothing is
    // submitted, nothing is held, and no receipt comes back — the same
    // as any other unknown token.
    await send(m.socketPath!, buildUserFrame({ content: 'second' }), {
      authToken: token,
    }).catch(() => {});
    await settle();
    expect(submitted).toHaveLength(1);
    expect(m.getHeld()).toHaveLength(0);
  });

  it('admits a grant minted after the session started', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });
    const { token } = await grant('voice bridge');

    await send(m.socketPath!, buildUserFrame({ content: 'later' }), {
      authToken: token,
    });
    await settle();
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain('origin="controller"');
  });

  it('pins a relative controller registry path before the cwd changes', async () => {
    const originalCwd = process.cwd();
    const originalHome = process.env['QWEN_HOME'];
    const relativeHome = 'relative-qwen-home';
    try {
      process.env['QWEN_HOME'] = relativeHome;
      process.chdir(tmpDir);
      resetPeerControllerRegistryPathForTest();
      const expectedRegistry = path.join(
        tmpDir,
        relativeHome,
        'peer-controllers.json',
      );
      const { token } = await addPeerController(
        'voice bridge',
        expectedRegistry,
      );
      const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);

      process.chdir(path.dirname(tmpDir));
      await send(m.socketPath!, buildUserFrame({ content: 'after cd' }), {
        authToken: token,
      });
      await settle();

      expect(submitted).toHaveLength(1);
      expect(submitted[0].modelText).toContain('origin="controller"');
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
      resetPeerControllerRegistryPathForTest();
    }
  });

  it('keeps controller attribution while waiting for the UI submitter', async () => {
    const { token } = await grant('voice bridge');
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
      controllerRegistryPath: registryPath,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, buildUserFrame({ content: 'buffered' }), {
      authToken: token,
    });
    await settle();

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain(
      'origin="controller" controller="voice bridge"',
    );
  });

  it('parks a controller message under an explicit hold and releases it as itself', async () => {
    const { token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => 'hold',
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([
      { cause: 'explicit-setting', controller: { label: 'voice bridge' } },
    ]);
    expect(m.decide(m.getHeld()[0].frame.msgId, 'approve')).toBe('done');
    expect(submitted[0].modelText).toContain(
      'origin="controller" controller="voice bridge"',
    );
  });

  it('keeps a revoked controller message parked without controller authority', async () => {
    let policy: 'hold' | undefined = 'hold';
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => policy,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(await removePeerController(id, registryPath)).not.toBeNull();
    expect(m.forgetController(id)).toBe(1);
    expect(m.getHeld()[0].controller).toBeUndefined();

    policy = undefined;
    expect(m.reevaluate('setting cleared')).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
  });

  it('keeps an externally revoked controller message parked without controller authority', async () => {
    let policy: 'hold' | undefined = 'hold';
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => policy,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(await removePeerController(id, registryPath)).not.toBeNull();
    policy = undefined;
    expect(m.reevaluate('setting cleared')).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
    expect(m.getHeld()[0].controller).toBeUndefined();
  });

  it('removes revoked controller authority from startup-buffered messages', async () => {
    const { id, token } = await grant('voice bridge');
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
      controllerRegistryPath: registryPath,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, buildUserFrame({ content: 'buffered' }), {
      authToken: token,
    });
    await settle();
    expect(await removePeerController(id, registryPath)).not.toBeNull();

    expect(started.reevaluate('controller removed')).toBe(0);
    const submitted: Array<{ modelText: string; displayText: string }> = [];
    started.setSubmitFn((modelText, displayText) => {
      submitted.push({ modelText, displayText });
      return true;
    });

    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).not.toContain('origin="controller"');
    expect(submitted[0].displayText).toBe(
      'Message from another session (unknown session): buffered',
    );
  });

  it('is unavailable when this home has minted nothing', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });
    await send(m.socketPath!, buildUserFrame({ content: 'let me in' }), {
      authToken: `qpc_${'f'.repeat(64)}`,
    }).catch(() => {});
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
  });
});

describe.skipIf(isWindows)('PeerMessaging drops', () => {
  it('answers a flood with one receipt now and one folding the rest', async () => {
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 2 } }),
      dropReceiptTrailMs: 250,
    });

    for (let i = 0; i < 6; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    for (let waits = 0; waits < 50 && receipts.length < 4; waits++) {
      await settle();
    }

    expect(submitted).toHaveLength(2);
    const dropped = receipts.filter(
      (r): r is PeerControlFrame =>
        r.type === 'control' && r.status === 'dropped',
    );
    expect(dropped).toHaveLength(2);
    expect(dropped[0]?.dropReason).toBe('rate-limited');
    expect(dropped[0]?.droppedMsgIds).toBeUndefined();
    expect(dropped[1]?.droppedMsgIds).toHaveLength(2);
  });

  it('tells this session user once, with the count it stands for', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 0 } }),
    });
    const notices: Array<{ reason: string; suppressed: number }> = [];
    m.onDropped(({ reason, suppressed }) =>
      notices.push({ reason, suppressed }),
    );

    for (let i = 0; i < 5; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    await settle();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual({ reason: 'rate-limited', suppressed: 0 });
  });

  it('settles every id a folded receipt names, and reports once', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const emitted: Array<{
      status: string;
      dropped?: number;
      dropReason?: string;
      address: string;
    }> = [];
    m.onReceipt(({ status, dropped, dropReason, address }) =>
      emitted.push({ status, dropped, dropReason, address }),
    );

    // The receipt's `from` is the receiver's own socket path, which is
    // exactly what the send-side mirror is keyed by — so this also pins
    // that the drain reaches the right bucket.
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    trackSentPeerMessageForTest('sent-a', 'app-ab', receiverPath);
    trackSentPeerMessageForTest('sent-b', 'app-ab', receiverPath);
    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-a',
        from: receiverPath,
        dropReason: 'rate-limited',
        // One this session never sent: answered for nothing, like every
        // other receipt naming a stranger's id.
        droppedMsgIds: ['sent-b', 'never-sent'],
      }),
    );
    await settle();

    expect(emitted).toEqual([
      {
        status: 'dropped',
        dropped: 2,
        dropReason: 'rate-limited',
        address: 'app-ab',
      },
    ]);
    expect(drained).toEqual([receiverPath]);
    expect(forgotten).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-a', 'sent-b'] },
    ]);
  });

  it('corrects the per-message baseline for every dropped receipt', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    trackSentPeerMessageForTest('sent-c', 'app-ab', receiverPath);
    trackSentPeerMessageForTest('sent-d', 'app-ab', receiverPath);

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-c',
        from: receiverPath,
        dropReason: 'queue-full',
      }),
    );
    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-d',
        from: receiverPath,
        dropReason: 'duplicate',
      }),
    );
    await settle();

    // Queue-full never retained the body. Duplicate did retain the same
    // body and charged no token, so its mirror record stays as the baseline.
    expect(drained).toEqual([]);
    expect(forgotten).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-c'] },
    ]);
    expect(tokenRefunded).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-d'] },
    ]);
  });

  it('does not empty the mirror for a wall the receiver has refilled past', async () => {
    // A receipt can wait: when the window's receipt budget is spent, a
    // drop is parked in a trailing batch and answered later. By then the
    // bucket it describes may have refilled completely, and emptying the
    // mirror against it would hold this session back from sends the
    // receiver would take — the one thing a mirror must never do.
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    const refillMs =
      (PEER_ADMISSION_LIMITS.bucketCapacity /
        PEER_ADMISSION_LIMITS.refillPerSecond) *
      1000;
    let wall = 0;
    setSendPacerClockForTest(undefined, () => wall);
    try {
      trackSentPeerMessageForTest('sent-old', 'app-ab', receiverPath);
      wall = refillMs + 1;

      await send(
        m.socketPath!,
        buildDeliveryStatusFrame({
          status: 'dropped',
          origMsgId: 'sent-old',
          from: receiverPath,
          dropReason: 'rate-limited',
        }),
      );
      await settle();

      // The sender still learns the message is gone; only the throttle
      // computed from a stale level is withheld.
      expect(forgotten).toEqual([
        { ipcPath: receiverPath, messageIds: ['sent-old'] },
      ]);
      expect(drained).toEqual([]);
    } finally {
      setSendPacerClockForTest();
    }
  });

  it('empties the mirror for a receipt that still describes the level now', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    let wall = 0;
    setSendPacerClockForTest(undefined, () => wall);
    try {
      trackSentPeerMessageForTest('sent-fresh', 'app-ab', receiverPath);
      wall = 1_000;

      await send(
        m.socketPath!,
        buildDeliveryStatusFrame({
          status: 'dropped',
          origMsgId: 'sent-fresh',
          from: receiverPath,
          dropReason: 'rate-limited',
        }),
      );
      await settle();

      expect(drained).toEqual([receiverPath]);
    } finally {
      setSendPacerClockForTest();
    }
  });

  it('ignores a dropped receipt for messages it never sent', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const emitted: string[] = [];
    m.onReceipt(({ status }) => emitted.push(status));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'never-sent',
        dropReason: 'duplicate',
      }),
    );
    await settle();

    expect(emitted).toHaveLength(0);
  });

  it('sends a batch still waiting when the session closes', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 0 } }),
      // Long enough that only the close path can flush it.
      dropReceiptTrailMs: 60_000,
    });

    for (let i = 0; i < 3; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    await settle();
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped'),
    ).toHaveLength(1);

    await m.close();
    messaging = null;
    for (let waits = 0; waits < 50 && receipts.length < 2; waits++) {
      await settle();
    }

    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped'),
    ).toHaveLength(2);
  });

  it('receipts or refuses a drop that arrives while the session closes', async () => {
    // A drop noted while close() runs must not vanish: either the sender
    // gets its folded receipt, or the inbox is already gone and the send
    // itself fails. A frame accepted into silence is the one outcome
    // close() must not have.
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    let policy: InboundPolicy | undefined = 'hold';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => policy,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: new PeerAdmission({ limits: { bucketCapacity: 2 } }),
      // Long enough that only the close path can flush it.
      dropReceiptTrailMs: 60_000,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const m = started;

    // a1 parks, so settling held messages at close takes the slow path;
    // a2 lands but is never consumed, so settling the backlog does too.
    await send(
      m.socketPath!,
      peerFrame({ content: 'a1', from: slow.socketPath }),
    );
    policy = undefined;
    await send(
      m.socketPath!,
      peerFrame({ content: 'a2', from: slow.socketPath }),
    );
    // b1 and b2 spend the fast sender's bucket, b3 answers at once, and
    // b4 folds into a batch only close can flush.
    await send(
      m.socketPath!,
      peerFrame({ content: 'b1', from: sender.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'b2', from: sender.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'b3', from: sender.socketPath }),
    );
    const b4 = peerFrame({ content: 'b4', from: sender.socketPath });
    await send(m.socketPath!, b4);

    const closing = m.close();
    messaging = null;
    // Shutdown is over once the held message's expiry reaches the slow
    // inbox; the settle window — its own slow expiry receipt — is still
    // open, and the probe lands inside it.
    for (
      let waits = 0;
      waits < 50 &&
      !slow.received.some(
        (r) => r.type === 'control' && r.status === 'expired',
      );
      waits++
    ) {
      await settle();
    }
    // No further settles: the two that used to sit here let close() get
    // far enough that the listener was always gone, so the 'sent' arm
    // below could never run and a regression that really did accept a
    // frame into silence would have left this test green.
    const probeFrame = peerFrame({ content: 'late', from: sender.socketPath });
    const probe = await send(m.socketPath!, probeFrame).then(
      () => 'sent' as const,
      () => 'refused' as const,
    );
    await closing;

    // The folded batch close flushed still reached the fast sender.
    expect(
      receipts.some(
        (r) =>
          r.type === 'control' &&
          r.status === 'dropped' &&
          r.origMsgId === b4.msgId,
      ),
    ).toBe(true);

    if (probe === 'sent') {
      // The inbox took the late frame, so its drop is owed a receipt —
      // either addressed for it, or naming it among the ids a batch it
      // joined folded in. A drop noted while a batch is pending always
      // rides in `droppedMsgIds`, never in `origMsgId`.
      const answered = () =>
        receipts.some(
          (r) =>
            r.type === 'control' &&
            r.status === 'dropped' &&
            (r.origMsgId === probeFrame.msgId ||
              r.droppedMsgIds?.includes(probeFrame.msgId) === true),
        );
      for (let waits = 0; waits < 10 && !answered(); waits++) {
        await settle();
      }
      expect(answered()).toBe(true);
    }
  });

  it('flushes a folded batch whose receipt is slow before close resolves', async () => {
    // A slow-but-alive peer is still owed what was folded before close()
    // resolves: the flush waits inside the cleanup budget rather than
    // giving up while the receipt is mid-write.
    const slow = await startSlowSenderInbox(600);
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => 'hold',
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: new PeerAdmission({ limits: { bucketCapacity: 1 } }),
      // Long enough that only the close path can flush it.
      dropReceiptTrailMs: 60_000,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const m = started;

    // a1 parks; a2 and a3 are turned away by the meter — the first
    // answers at once, the second folds into a batch only close flushes.
    await send(
      m.socketPath!,
      peerFrame({ content: 'a1', from: slow.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'a2', from: slow.socketPath }),
    );
    const a3 = peerFrame({ content: 'a3', from: slow.socketPath });
    await send(m.socketPath!, a3);

    await m.close();
    messaging = null;

    // The folded receipt took the slow path (~800 ms, outside the stock
    // flush bound) and is still there when close() resolves.
    expect(
      slow.received.some(
        (r) =>
          r.type === 'control' &&
          r.status === 'dropped' &&
          r.origMsgId === a3.msgId,
      ),
    ).toBe(true);
  });
});

describe('PeerMidTurnBudget', () => {
  const T0 = 10_000_000;

  it('pays for at most the capacity of the window, then refuses', () => {
    const budget = new PeerMidTurnBudget();
    expect([
      budget.tryConsume(T0, 2),
      budget.tryConsume(T0 + 1000, 2),
      budget.tryConsume(T0 + 2000, 2),
    ]).toEqual([true, true, false]);
  });

  it('refuses every envelope at a zero capacity', () => {
    // 0 must mean "mid-turn delivery off", not "unlimited" — the ceiling
    // exists because a peer spends this session's model work.
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 0)).toBe(false);
    expect(budget.tryConsume(T0 + 1000, 0)).toBe(false);
  });

  it('frees allowance as the window rolls on', () => {
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 1)).toBe(true);
    expect(budget.tryConsume(T0 + 1000, 1)).toBe(false);
    // Still inside the window: nothing was freed.
    expect(budget.tryConsume(T0 + PEER_MID_TURN_WINDOW_MS - 1, 1)).toBe(false);
    // The first envelope has aged out, so one allowance is back.
    expect(budget.tryConsume(T0 + PEER_MID_TURN_WINDOW_MS, 1)).toBe(true);
  });

  it('opens the window when the host clock steps back', () => {
    // A stamp from the future is broken time, not a recent delivery: kept
    // alive, it pins the window shut after every step back — the silent
    // throttle on an idle queue this budget must never produce. The peek
    // and the consume share the drop, or the drain defers work it would
    // actually pay for.
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 2)).toBe(true);
    expect(budget.tryConsume(T0 + 10, 2)).toBe(true);
    expect(budget.hasAllowance(T0 + 20, 2)).toBe(false);
    expect(budget.hasAllowance(T0 - 8 * 3_600_000, 2)).toBe(true);
    expect(budget.tryConsume(T0 - 8 * 3_600_000, 2)).toBe(true);
  });

  it('counts each delivered envelope, not each drain', () => {
    // A drain may take one envelope at a time across many tool rounds; the
    // ceiling is on envelopes steered into a turn, so each costs separately.
    const budget = new PeerMidTurnBudget();
    for (let i = 0; i < 3; i++) {
      expect(budget.tryConsume(T0 + i * 100, 3)).toBe(true);
    }
    expect(budget.tryConsume(T0 + 300, 3)).toBe(false);
  });

  it('gives allowance back when a drained batch is restored', () => {
    // A submission that never reached the model cost no mid-turn delivery, so
    // cancelling turns repeatedly must not be able to starve the budget.
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 1)).toBe(true);
    expect(budget.tryConsume(T0 + 10, 1)).toBe(false);
    budget.refund(1);
    expect(budget.tryConsume(T0 + 20, 1)).toBe(true);
  });

  it('ignores a refund of nothing', () => {
    // The allowance has to be spent first. On an empty window every splice is
    // a no-op, so the assertion could not tell "gave nothing back" from "gave
    // the whole window back". With two stamps live, a refund that reached
    // splice would wipe the window at count 0 (`splice(-0)` is `splice(0)`)
    // and drop the newest stamp at count -1 (`splice(1)`).
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 2)).toBe(true);
    expect(budget.tryConsume(T0 + 10, 2)).toBe(true);
    expect(budget.tryConsume(T0 + 20, 2)).toBe(false);
    budget.refund(0);
    budget.refund(-1);
    expect(budget.tryConsume(T0 + 30, 2)).toBe(false);
  });
});

describe('PeerMidTurnBudget.hasAllowance', () => {
  const T0 = 10_000_000;

  it('says yes to an empty budget and no once the window is full', () => {
    const budget = new PeerMidTurnBudget();
    // Nothing spent yet: the first peek of the window is always free.
    expect(budget.hasAllowance(T0, 2)).toBe(true);
    expect(budget.tryConsume(T0, 2)).toBe(true);
    // One of two paid for: the window still has room for one more.
    expect(budget.hasAllowance(T0 + 10, 2)).toBe(true);
    expect(budget.tryConsume(T0 + 10, 2)).toBe(true);
    expect(budget.hasAllowance(T0 + 20, 2)).toBe(false);
  });

  it('spends nothing when it peeks', () => {
    // A peek that consumed would starve the very turn it exists to protect:
    // the drain asks, finds nothing to pop, and pays for an envelope no one
    // received. So the peeks must leave the window as they found it.
    const budget = new PeerMidTurnBudget();
    for (let i = 0; i < PEER_MID_TURN_BUDGET_DEFAULT; i++) {
      expect(budget.hasAllowance(T0, PEER_MID_TURN_BUDGET_DEFAULT)).toBe(true);
    }
    expect(budget.tryConsume(T0, PEER_MID_TURN_BUDGET_DEFAULT)).toBe(true);
    // And a spent window keeps saying no, however often it is asked.
    const drained = new PeerMidTurnBudget();
    expect(drained.tryConsume(T0, 1)).toBe(true);
    expect(drained.hasAllowance(T0 + 10, 1)).toBe(false);
    expect(drained.hasAllowance(T0 + 20, 1)).toBe(false);
    expect(drained.tryConsume(T0 + 30, 1)).toBe(false);
  });

  it('frees the peek as the window rolls on', () => {
    const budget = new PeerMidTurnBudget();
    expect(budget.tryConsume(T0, 1)).toBe(true);
    expect(budget.hasAllowance(T0 + PEER_MID_TURN_WINDOW_MS - 1, 1)).toBe(
      false,
    );
    // The envelope has aged out, so the window is open again — and the peek
    // sees it without opening the door any wider.
    expect(budget.hasAllowance(T0 + PEER_MID_TURN_WINDOW_MS, 1)).toBe(true);
    expect(budget.tryConsume(T0 + PEER_MID_TURN_WINDOW_MS, 1)).toBe(true);
  });

  it('refuses a peek at a zero or negative capacity', () => {
    // Same contract as `tryConsume`: an off budget reads as full, never as
    // unlimited, so a drain peeking at 0 must defer to the idle path.
    const budget = new PeerMidTurnBudget();
    expect(budget.hasAllowance(T0, 0)).toBe(false);
    expect(budget.hasAllowance(T0, -1)).toBe(false);
    expect(budget.hasAllowance(T0 + 1000, 0)).toBe(false);
  });
});

describe('peerMidTurnBudgetOf', () => {
  it('falls back to the default for anything unparseable', () => {
    for (const value of [undefined, null, 'lots', {}, [], NaN, Infinity]) {
      expect(peerMidTurnBudgetOf(value)).toBe(PEER_MID_TURN_BUDGET_DEFAULT);
    }
  });

  it('keeps an explicit zero, which disables mid-turn delivery', () => {
    expect(peerMidTurnBudgetOf(0)).toBe(0);
  });

  it('clamps a negative allowance to zero rather than to unlimited', () => {
    expect(peerMidTurnBudgetOf(-1)).toBe(0);
    expect(peerMidTurnBudgetOf(-1000)).toBe(0);
  });

  it('floors a fractional allowance', () => {
    expect(peerMidTurnBudgetOf(2.9)).toBe(2);
  });
});
