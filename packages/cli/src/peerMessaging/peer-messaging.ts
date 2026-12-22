/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session-side owner of cross-session messaging.
 *
 * Binds the local socket, runs each arriving message through the inbound
 * gate, and hands accepted ones to the TUI's message queue. Nothing here
 * decides policy — that is {@link InboundGate}'s job — and nothing here
 * renders; the UI subscribes.
 *
 * The submit function arrives late (AppContainer wires it once the queue
 * exists), so messages accepted before then are buffered rather than
 * dropped: a peer that messaged during startup should not have to guess
 * that it needed to wait.
 *
 * Rate limiting lives in the gate, but its two reports are wired here:
 * the receipts that tell a sender it is being dropped travel over the
 * same socket this owns, and the notices that tell the user go to the
 * same listeners the held-message notices do.
 */

import { randomBytes } from 'node:crypto';
import {
  clearInheritedPeerMessagingEnv,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
} from './env.js';
import type {
  ApprovalMode,
  DropNotice,
  HeldMessage,
  InboundPolicy,
  PeerAdmission,
  PolicyScope,
  PeerControlFrame,
  PeerDeliveryStatus,
  PeerDropReason,
  PeerFrame,
  PeerInbox,
  PeerOrigin,
  PeerUserFrame,
  SettledPeerReceipt,
} from '@qwen-code/qwen-code-core';
import {
  InboundGate,
  MAX_HELD_MESSAGES,
  peerSenderKey,
} from '@qwen-code/qwen-code-core/ipc/inbound-gate.js';
import { PEER_ADMISSION_LIMITS } from '@qwen-code/qwen-code-core/ipc/peer-admission.js';
import {
  getPeerControllerRegistryPath,
  readPeerControllerRegistrySync,
  resolveControllerToken,
} from '@qwen-code/qwen-code-core/ipc/peer-controllers.js';
import {
  DropNoticeThrottle,
  DropReceiptCoalescer,
} from '@qwen-code/qwen-code-core/ipc/peer-drop-reports.js';
import {
  formatPeerDisplay,
  formatPeerEnvelope,
} from '@qwen-code/qwen-code-core/ipc/peer-envelope.js';
import {
  canonicalizeMsgId,
  type PeerMessagePriority,
} from '@qwen-code/qwen-code-core/ipc/peer-frames.js';
import {
  drainSendPacer,
  forgetSendPacerMessages,
  refundSendPacerMessage,
  refundSendPacerToken,
  settleSentPeerMessage,
} from '@qwen-code/qwen-code-core/ipc/peer-send.js';
import {
  MAX_CONCURRENT_SENDS,
  sendDeliveryStatus,
} from '@qwen-code/qwen-code-core/ipc/uds-client.js';
import { startPeerInbox } from '@qwen-code/qwen-code-core/ipc/uds-inbox.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  PEER_MID_TURN_BUDGET_DEFAULT,
  PEER_MID_TURN_WINDOW_MS,
} from '@qwen-code/settings/config/mid-turn-constants.js';

const debugLogger = createDebugLogger('PEER_MESSAGING');

/**
 * What the drain needs about a queued frame: identity to re-check its recipient
 * against, plus the sender's stated urgency. Only the receiver acts on it, under
 * its own settings, so a sender proposing `"now"` cannot promote itself.
 */
export interface PeerQueuedDelivery {
  msgId: string;
  admissionKey?: string;
  from?: string;
  replyToken?: string;
  toSessionId?: string;
  priority?: PeerMessagePriority;
}

/**
 * The receipt identity of an accepted frame whose fate is not settled yet —
 * what `settleUnconsumed` needs to correct the frame's 'delivered' receipt at
 * close. The queue and the restore path both carry this much in a
 * `PeerQueuedDelivery`, so neither has to hand back a full frame.
 */
interface UndecidedPeerFrame {
  msgId: string;
  from?: string;
  replyToken?: string;
}

export {
  clearInheritedPeerMessagingEnv,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
} from './env.js';

/**
 * Submit an already-formatted message into the session's input queue.
 * Returns false when the queue is too full to take it — the frame is then
 * refused with an honest receipt instead of accumulating unboundedly.
 */
export type PeerSubmitFn = (
  modelText: string,
  displayText: string,
  delivery?: PeerQueuedDelivery,
) => boolean;

/**
 * Cap on accepted messages waiting to be consumed.
 *
 * Symmetric with the held cap: accepted frames drain at one per model
 * turn while arriving at socket speed, so without a ceiling a chatty
 * peer grows the input queue without bound during a long busy turn —
 * the same leak the hold buffer's ceiling exists to prevent.
 */
export const MAX_ACCEPTED_BACKLOG = MAX_HELD_MESSAGES;

/**
 * Reads the budget setting without trusting it. A negative or unparseable value
 * cannot mean "unlimited" — the ceiling exists because a peer can spend this
 * session's model work — so anything unreadable falls back to the default.
 * `0` is a real number and legitimately turns mid-turn delivery off.
 */
export function peerMidTurnBudgetOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return PEER_MID_TURN_BUDGET_DEFAULT;
  }
  return value < 0 ? 0 : Math.floor(value);
}

/**
 * Ceiling on peer messages steered into a session's running turn: at most
 * `capacity` per rolling `PEER_MID_TURN_WINDOW_MS`. Past the allowance an
 * envelope is not lost, it waits for the idle drain.
 */
export class PeerMidTurnBudget {
  private stamps: number[] = [];

  /**
   * A stamp counts only inside the window and not from the future: a host
   * clock step back would otherwise keep every stamp alive forever, pinning
   * the window shut on an idle queue — the silent throttle the pause notice
   * exists to prevent. Both comparisons share this predicate.
   */
  private isLive(stamp: number, now: number): boolean {
    const age = now - stamp;
    return age >= 0 && age < PEER_MID_TURN_WINDOW_MS;
  }

  /** True when one more envelope may join the turn in flight. */
  tryConsume(now: number, capacity: number): boolean {
    if (capacity <= 0) return false;
    this.stamps = this.stamps.filter((stamp) => this.isLive(stamp, now));
    if (this.stamps.length >= capacity) return false;
    this.stamps.push(now);
    return true;
  }

  /**
   * Read-only `tryConsume`: whether a drain could pay for one envelope right
   * now. Callers use it to skip a pop they already know will be restored; it
   * prunes nothing — the next real consume still does that.
   */
  hasAllowance(now: number, capacity: number): boolean {
    if (capacity <= 0) return false;
    return (
      this.stamps.filter((stamp) => this.isLive(stamp, now)).length < capacity
    );
  }

  /**
   * Gives back allowance for envelopes whose submission did not deliver them.
   *
   * A restored batch is delivered later by the idle drain, so it never spent a
   * mid-turn model run; charging it anyway would let repeated cancellations
   * starve the budget while nothing reached the model.
   */
  refund(count = 1): void {
    if (count <= 0) return;
    this.stamps.splice(-count);
  }
}

/**
 * How long `close()` waits for folded drop receipts to reach their
 * senders.
 *
 * Nothing here can make three rounds of best-effort receipts fit the exit
 * path's per-entry budget: each individual send may take up to
 * `SEND_TIMEOUT_MS`, which is already longer than the budget on its own.
 * What is choosable is the order, and these receipts go last — so this
 * bound spends only what the corrective ones left, and a slow but living
 * peer still gets its answer.
 */
const CLOSE_DROP_FLUSH_BOUND_MS = 1_000;

/** Drop notices held for a listener that has not subscribed yet. */
const MAX_UNHEARD_DROP_NOTICES = 20;

/**
 * How long the wall a `rate-limited` receipt describes can still stand.
 *
 * A receiver refuses at an empty bucket and refills it in this long, so
 * a receipt older than one refill says nothing about the level now.
 * Derived from the limits rather than written down, so a retune of
 * either cannot leave this stale.
 */
const RECEIVER_REFILL_MS =
  (PEER_ADMISSION_LIMITS.bucketCapacity /
    PEER_ADMISSION_LIMITS.refillPerSecond) *
  1000;

/**
 * A delivery receipt for a message this session sent, as surfaced to
 * the UI: which address it went to and what became of it there.
 */
export interface PeerReceipt {
  status: PeerDeliveryStatus;
  address: string;
  origMsgId: string;
  /** The state the message was in before this receipt. */
  previous: PeerDeliveryStatus | 'pending';
  /** Which wall a dropped message met. Only set for `status: 'dropped'`. */
  dropReason?: PeerDropReason;
  /**
   * How many of this session's messages this receipt settled, at least
   * one. A `dropped` receipt stands for a burst, so the transcript says
   * how many rather than repeating the line — only set for that status.
   */
  dropped?: number;
}

export interface PeerMessagingOptions {
  /**
   * The four settings readers take the session a message is addressed to
   * (its `toSessionId`). A process holding one session ignores it; one
   * hosting several reads the settings of that session. See the gate.
   */
  getApprovalMode: (sessionId?: string) => ApprovalMode | null;
  getPolicySetting: (sessionId?: string) => InboundPolicy | undefined;
  /**
   * How long a held message waits, in milliseconds, or null for "until
   * the session ends". Omitted in tests, which take the default.
   */
  getHeldExpiryMs?: (sessionId?: string) => number | null;
  /** Which scope set the policy, for wording a hold cause. See the gate. */
  getPolicyScope?: (sessionId?: string) => PolicyScope | undefined;
  updateSessionRegistryIpcPath: (
    ipcPath: string | undefined,
    ipcToken?: string,
  ) => Promise<void>;
  /**
   * Apply a receipt to the send it answers, returning the send only when
   * the receipt moved it to a new state. Defaults to the send-side
   * ledger; injectable so the wiring can be tested without a real send.
   */
  settleSentMessage?: (
    msgId: string,
    status: PeerDeliveryStatus,
  ) => SettledPeerReceipt | undefined;
  /**
   * Re-assert this session's registry record. Called when a frame arrives
   * pinned to a session id this process does not hold, because the record
   * — not only the sender's directory — may be the stale side.
   */
  reassertSessionRecord?: () => Promise<void>;
  /**
   * This session's current id. A getter, not a value: /clear and /resume
   * swap the id under a running process, and a frame pinned to the id a
   * sender read from the registry must be judged against the id this
   * session holds now. Absent means frames are never checked against it.
   */
  getSessionId?: () => string;
  /**
   * For a process hosting several sessions: whether `id` is one of them.
   *
   * Wired instead of `getSessionId` — the two are mutually exclusive,
   * because a process either has one session to name or a set to test
   * against. With this set, a frame naming no session at all is
   * misaddressed: an unpinned frame could have meant the one session a
   * single-session process holds, and here it could mean any of several.
   */
  ownsSessionId?: (id: string) => boolean;
  /** See `InboundGateOptions.presentsHolds`. */
  presentsHolds?: boolean;
  /**
   * Where accepted messages go, installed before the socket binds. A host
   * that knows this up front never buffers: a buffered message whose
   * session had gone would block every message behind it.
   */
  submit?: PeerSubmitFn;
  socketPath?: string;
  /**
   * Overrides the generated inbox token. A test seam like `socketPath`:
   * a frame staged before `start` resolves must already authenticate,
   * and the generated token is not observable until after.
   */
  ipcToken?: string;
  /** Overrides the generated child token. Same seam, same reason. */
  childToken?: string;
  /**
   * Read controller grants from here instead of the Qwen home. A test
   * seam only: production reads the one file per home, which is what
   * makes a grant apply to whichever sessions the user is running.
   */
  controllerRegistryPath?: string;
  /**
   * Meter arrivals with this instead of a fresh one. A test seam: the
   * limits are minutes wide, so a suite that wants to see a drop injects
   * a clock rather than sending thirty real messages.
   */
  admission?: PeerAdmission;
  /** How long a dropped-receipt batch waits. A test seam; see the gate. */
  dropReceiptTrailMs?: number;
  /**
   * Empty this session's send-side mirror for an address. Defaults to the
   * real pacer; injectable for the same reason `settleSentMessage` is —
   * the wiring from a receipt to the drain is a decision this class
   * makes, and it should be observable without staging a real send.
   */
  drainMirror?: (ipcPath: string) => void;
  /** Remove messages the receiver confirmed never reached its model. */
  forgetMirror?: (ipcPath: string, messageIds: readonly string[]) => void;
  /** Refund a message rejected before the receiver's admission meter. */
  refundMirror?: (ipcPath: string, messageId: string) => void;
  /** Refund a duplicate's token while retaining its body baseline. */
  refundMirrorToken?: (ipcPath: string, messageId: string) => void;
}

/** An accepted message waiting for the TUI's submit function. */
interface BufferedDelivery {
  frame: PeerUserFrame;
  origin: PeerOrigin;
}

export class PeerMessaging {
  private inbox: PeerInbox | null = null;
  private gate: InboundGate | null = null;
  private updateSessionRegistryIpcPath: (
    ipcPath: string | undefined,
    ipcToken?: string,
  ) => Promise<void> = async () => {};
  private getSessionId: (() => string) | null = null;
  private ownsSessionId: ((id: string) => boolean) | null = null;
  private settleSentMessage: (
    msgId: string,
    status: PeerDeliveryStatus,
  ) => SettledPeerReceipt | undefined = settleSentPeerMessage;
  private reassertSessionRecord: (() => Promise<void>) | null = null;
  private drainMirror: (ipcPath: string) => void = drainSendPacer;
  private forgetMirror: (
    ipcPath: string,
    messageIds: readonly string[],
  ) => void = forgetSendPacerMessages;
  private refundMirror: (ipcPath: string, messageId: string) => void =
    refundSendPacerMessage;
  private refundMirrorToken: (ipcPath: string, messageId: string) => void =
    refundSendPacerToken;
  private readonly receiptListeners = new Set<(receipt: PeerReceipt) => void>();
  private readonly dropListeners = new Set<(notice: DropNotice) => void>();
  /** Notices raised before anything subscribed; see `onDropped`. */
  private readonly unheardDrops: DropNotice[] = [];
  /** Folds dropped receipts so a flood draws few connections, not many. */
  private dropReceipts: DropReceiptCoalescer | null = null;
  private submitFn: PeerSubmitFn | null = null;
  private readonly buffered: BufferedDelivery[] = [];
  private controllerRegistryPath: string | null = null;
  private validControllerIds: ReadonlySet<string> | null = null;
  /**
   * Accepted frames whose 'delivered' receipt has not been earned yet:
   * still buffered here, still queued in the session's input queue, or
   * popped and awaiting a boundary settlement. Consumption and rejection
   * settle a frame out of this set; everything still in it dies unconsumed
   * at close and is settled with a corrective receipt there.
   */
  private readonly outstanding: UndecidedPeerFrame[] = [];
  private readonly heldListeners = new Set<
    (held: readonly HeldMessage[]) => void
  >();
  private listedHeld: ReadonlyArray<{ id: string; heldAt: number }> | null =
    null;
  private closed = false;

  // Options are consumed by `start`, which wires them into the gate and the
  // inbox; the instance itself holds none of them.
  private constructor() {}

  /**
   * Bind the socket and start accepting messages.
   *
   * Returns null when the inbox could not be bound. Callers treat that as
   * "this session is not reachable" and carry on — it is never fatal.
   */
  static async start(
    options: PeerMessagingOptions,
  ): Promise<PeerMessaging | null> {
    if (options.getSessionId && options.ownsSessionId) {
      // A configuration mistake rather than a runtime condition: one asks
      // which session this process is, the other which sessions it hosts,
      // and a process that answered both would judge pins against
      // whichever happened to be checked first.
      throw new Error(
        'PeerMessaging: pass getSessionId or ownsSessionId, not both',
      );
    }
    const messaging = new PeerMessaging();
    const controllerRegistryPath =
      options.controllerRegistryPath ?? getPeerControllerRegistryPath();
    messaging.controllerRegistryPath = controllerRegistryPath;

    // Reads `messaging.inbox` at send time rather than capturing it: the
    // socket is bound below, and a drop can happen before it resolves.
    const dropReceipts = new DropReceiptCoalescer(
      ({ frame, reason, droppedMsgIds }) => {
        if (!frame.from) return;
        return sendDeliveryStatus(
          frame.from,
          {
            status: 'dropped',
            origMsgId: frame.msgId,
            from: messaging.inbox?.socketPath,
            dropReason: reason,
            droppedMsgIds,
          },
          frame.replyToken,
        );
      },
      options.dropReceiptTrailMs !== undefined
        ? { trailMs: options.dropReceiptTrailMs }
        : {},
    );
    messaging.dropReceipts = dropReceipts;
    const dropNotices = new DropNoticeThrottle((notice) =>
      messaging.emitDropped(notice),
    );

    const gate = new InboundGate({
      getApprovalMode: options.getApprovalMode,
      getPolicySetting: options.getPolicySetting,
      ...(options.getHeldExpiryMs !== undefined
        ? { getHeldExpiryMs: options.getHeldExpiryMs }
        : {}),
      ...(options.getPolicyScope
        ? { getPolicyScope: options.getPolicyScope }
        : {}),
      isControllerValid: (id) => messaging.validControllerIds?.has(id) ?? true,
      ...(options.admission ? { admission: options.admission } : {}),
      getSessionId: options.getSessionId,
      ...(options.ownsSessionId
        ? { ownsSessionId: options.ownsSessionId }
        : {}),
      ...(options.presentsHolds !== undefined
        ? { presentsHolds: options.presentsHolds }
        : {}),
      deliver: (frame, origin) => messaging.deliver(frame, origin),
      reportDropped: (frame, reason, origin) =>
        dropReceipts.note(frame, origin ?? { selfSent: false }, reason),
      onDropped: (frame, origin, reason) =>
        dropNotices.note(frame, origin, reason),
      reportStatus: (frame, status) => {
        if (!frame.from) return;
        return sendDeliveryStatus(
          frame.from,
          {
            status,
            origMsgId: frame.msgId,
            from: messaging.inbox?.socketPath,
          },
          frame.replyToken,
        );
      },
      onHeldChange: (held) => messaging.emitHeldChange(held),
    });

    // Wire the gate before the socket binds: startPeerInbox resolves only
    // after its post-listen chmod, and frames arriving in that window are
    // already dispatched. A frame that reaches a null gate is dropped
    // without a receipt, and the sender has no way to tell.
    messaging.gate = gate;
    // Same reason for these: a frame in that window is judged against the
    // session id and the send ledger this process holds, not against the
    // nulls a later assignment would leave in place.
    messaging.getSessionId = options.getSessionId ?? null;
    messaging.ownsSessionId = options.ownsSessionId ?? null;
    messaging.submitFn = options.submit ?? null;
    messaging.settleSentMessage =
      options.settleSentMessage ?? settleSentPeerMessage;
    messaging.reassertSessionRecord = options.reassertSessionRecord ?? null;
    messaging.drainMirror = options.drainMirror ?? drainSendPacer;
    messaging.forgetMirror = options.forgetMirror ?? forgetSendPacerMessages;
    messaging.refundMirror = options.refundMirror ?? refundSendPacerMessage;
    messaging.refundMirrorToken =
      options.refundMirrorToken ?? refundSendPacerToken;

    // Any pair still in the environment at this point was inherited from an
    // ancestor session, and every exit below this line other than a bound
    // inbox must leave nothing for children to pick up. Dropped before the
    // bind rather than on each failure branch so a future early return
    // cannot reintroduce the leak; the success path re-exports this
    // session's own pair once the socket is accepting.
    clearInheritedPeerMessagingEnv();

    // Two tokens for two audiences. The first is published in the registry
    // record for peers; the second proves descent from a single session.
    // A shared host cannot prove which session started a child.
    const ipcToken = options.ipcToken ?? randomBytes(32).toString('hex');
    const childToken = options.ownsSessionId
      ? undefined
      : (options.childToken ?? randomBytes(32).toString('hex'));
    const inbox = await startPeerInbox({
      ...(options.socketPath !== undefined
        ? { socketPath: options.socketPath }
        : {}),
      requiredToken: ipcToken,
      ...(childToken !== undefined ? { childToken } : {}),
      // Read from disk per auth line rather than captured here: a grant
      // the user mints or revokes mid-session must take effect on the
      // next connection, with nothing to restart.
      resolveController: (presented) =>
        resolveControllerToken(presented, controllerRegistryPath),
      onFrame: (frame, auth, controller) =>
        messaging.onFrame(frame, {
          selfSent: auth === 'child',
          ...(controller ? { controller } : {}),
        }),
    });
    if (!inbox) return null;

    messaging.inbox = inbox;
    messaging.updateSessionRegistryIpcPath =
      options.updateSessionRegistryIpcPath;

    // Advertise the address only once the socket is actually accepting.
    // Publishing it earlier would hand peers an address that refuses
    // connections, which reads to them as "the session just exited".
    // The token travels in the same record: discovering the address and
    // being able to authenticate to it are one capability.
    await messaging.updateSessionRegistryIpcPath(inbox.socketPath, ipcToken);

    // Exported even if the registry publish above failed: children inherit
    // the environment, not the record, and the inbox is accepting either
    // way. Children get the child token, never the published one: what
    // makes a child's message recognizable as the session's own is that
    // nothing else ever holds this value.
    if (childToken !== undefined) {
      process.env[MESSAGING_SOCKET_ENV] = inbox.socketPath;
      process.env[MESSAGING_TOKEN_ENV] = childToken;
    }

    return messaging;
  }

  get socketPath(): string | undefined {
    return this.inbox?.socketPath;
  }

  /**
   * Register the TUI's submit function and flush anything accepted before
   * the queue existed.
   */
  setSubmitFn(fn: PeerSubmitFn): void {
    if (this.closed) return;
    this.withControllerValidity(() => {
      this.submitFn = fn;
      // A refused frame means the queue is full; leave it and the rest
      // buffered — `deliver` retries them, in order, on the next arrival.
      while (this.buffered.length > 0) {
        const head = this.buffered[0];
        if (!head || !this.submit(head.frame, head.origin)) break;
        this.buffered.shift();
      }
    });
  }

  /**
   * A frame is final — it reached the model, or a receipt above already gave
   * the sender the definitive answer (the misaddressed reject settles here
   * too) — so no corrective receipt is owed at close.
   */
  settleConsumedFrame(msgId: string): void {
    for (let i = this.outstanding.length - 1; i >= 0; i--) {
      if (this.outstanding[i]?.msgId === msgId) this.outstanding.splice(i, 1);
    }
  }

  /**
   * A settled-out frame came back: an admission or boundary settlement
   * failed and the envelope was restored to the queue, so it is undecided
   * again and the corrective receipt at close applies to it after all.
   * Idempotent: a frame still tracked is left alone rather than duplicated.
   */
  trackUndecidedFrame(delivery: PeerQueuedDelivery): void {
    if (this.outstanding.some((frame) => frame.msgId === delivery.msgId)) {
      return;
    }
    this.outstanding.push({
      msgId: delivery.msgId,
      ...(delivery.from !== undefined ? { from: delivery.from } : {}),
      ...(delivery.replyToken !== undefined
        ? { replyToken: delivery.replyToken }
        : {}),
    });
  }

  getHeld(): readonly HeldMessage[] {
    return this.withControllerValidity(() => this.gate?.getHeld() ?? []);
  }

  /**
   * How long a held message addressed to `sessionId` has to live, in
   * milliseconds, or null when holds do not expire for it. Used by
   * `/peers` to show what is left, and asked per message: a process
   * holding several sessions gives each its own lifetime.
   */
  getHeldExpiryMs(sessionId?: string): number | null {
    return this.gate?.getHeldExpiryMs(sessionId) ?? null;
  }

  /**
   * Remember the held entries the `/peers` listing just showed the user.
   *
   * Accept/deny decisions are bound to this snapshot: the held set moves
   * between listing and decision (arrivals, evictions, releases), and a
   * handle that uniquely named the message the user reviewed must not
   * resolve to a different one by decide time. The snapshot pins each
   * entry's `heldAt` as well as its id: once an id's eviction tombstone
   * is pruned from the gate's bounded settled-memory, a peer can re-send
   * it with a swapped body, and only the fresh hold timestamp tells the
   * re-admitted entry apart from the one the user reviewed.
   */
  recordHeldListing(heldEntries: readonly HeldMessage[]): void {
    this.listedHeld = heldEntries.map((entry) => ({
      id: entry.frame.msgId,
      heldAt: entry.heldAt,
    }));
  }

  /**
   * True when the held set no longer matches the last recorded listing.
   *
   * Entries *leaving* the set are not a change. The expiry timer removes
   * them with no peer or user activity -- a fourth mover the rationale
   * above does not name -- and a shrinking set can never make a printed
   * handle resolve to a different message: `resolveHeld` prefix-matches
   * over the current set, so removing entries only narrows it. Bouncing
   * those refuses a decision that would have been correct, and tells the
   * user the list changed when what they can still uniquely name is
   * exactly what they reviewed.
   *
   * Dropping an expired entry is safe because the gate tombstones it
   * before it leaves the set, so a re-admitted id arrives with a fresh
   * `heldAt` and still mismatches the pin below.
   *
   * What must still bounce: an arrival, and a re-sent id whose body may
   * have been swapped, which the `heldAt` pin is what catches.
   */
  heldSetChangedSinceListing(): boolean {
    const listed = this.listedHeld;
    if (listed === null) return true;
    const pinned = new Map(listed.map((entry) => [entry.id, entry.heldAt]));
    const current = this.getHeld();
    if (current.some((entry) => pinned.get(entry.frame.msgId) !== entry.heldAt))
      return true;

    // A departure is normally harmless -- `resolveHeld` prefix-matches
    // over the current set, so a smaller set only narrows what a printed
    // handle can mean. The exception is an id that *extends* the departed
    // one: `msgId` is peer-chosen and only shape-checked, so a peer can
    // park `abc` beside `abc12345`. While both are held the handles are
    // distinct, and `resolveHeld`'s exact-match tier gives `abc` to the
    // shorter. Once `abc` expires, that same handle falls through to
    // prefix-matching and silently decides `abc12345` -- a different
    // message than the one the user reviewed, released under the reviewed
    // one's handle.
    //
    // Canonicalized the way `resolveHeld` canonicalizes, or the check
    // would miss the dashed forms it matches on.
    const liveIds = current.map((entry) =>
      canonicalizeMsgId(entry.frame.msgId),
    );
    const liveSet = new Set(liveIds);
    for (const id of pinned.keys()) {
      const departed = canonicalizeMsgId(id);
      if (liveSet.has(departed)) continue;
      if (liveIds.some((live) => live.startsWith(departed))) return true;
    }
    return false;
  }

  decide(
    msgId: string,
    decision: 'approve' | 'deny',
  ): 'done' | 'failed' | 'gone' {
    return this.withControllerValidity(
      () => this.gate?.decide(msgId, decision) ?? 'gone',
    );
  }

  /** Remove a revoked grant's authority from messages already waiting. */
  forgetController(id: string): number {
    return this.withControllerValidity(
      () => this.gate?.forgetController(id) ?? 0,
    );
  }

  /** Release everything the gate now considers acceptable. */
  reevaluate(reason: string): number {
    return this.withControllerValidity(
      () => this.gate?.reevaluate(reason) ?? 0,
    );
  }

  onHeldChange(listener: (held: readonly HeldMessage[]) => void): () => void {
    this.heldListeners.add(listener);
    // Replay the current state: start() binds the socket before it
    // returns, so messages can be held before the first listener
    // subscribes, and the gate only emits on change — without a replay
    // those holds would never be announced.
    try {
      listener(this.getHeld());
    } catch (error) {
      debugLogger.debug(
        `held-change listener threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return () => this.heldListeners.delete(listener);
  }

  /** Subscribe to receipts for messages this session sent. */
  onReceipt(listener: (receipt: PeerReceipt) => void): () => void {
    this.receiptListeners.add(listener);
    return () => this.receiptListeners.delete(listener);
  }

  /**
   * Subscribe to notices about messages this session turned away.
   *
   * Already throttled when they get here: one per sender per minute,
   * carrying the count of what it stands for.
   */
  onDropped(listener: (notice: DropNotice) => void): () => void {
    const first = this.dropListeners.size === 0;
    this.dropListeners.add(listener);
    // The socket is accepting before the UI subscribes, and a notice
    // raised in that window has already spent its sender's once-a-minute
    // budget — so dropping it would cost the user the line *and* delay
    // the next one by a full window. Replayed as it was, never re-noted,
    // so the throttle that produced it stays the only thing rationing
    // these. The same replay `onHeldChange` does, for the same reason.
    if (first && this.unheardDrops.length > 0) {
      const unheard = this.unheardDrops.splice(0, this.unheardDrops.length);
      for (const notice of unheard) {
        try {
          listener(notice);
        } catch (error) {
          debugLogger.debug(
            `drop listener threw on replay: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return () => this.dropListeners.delete(listener);
  }

  private emitDropped(notice: DropNotice): void {
    if (this.dropListeners.size === 0) {
      // Bounded: one per sender and reason is all the throttle can raise
      // in a window anyway, and the startup gap is far shorter than that.
      if (this.unheardDrops.length < MAX_UNHEARD_DROP_NOTICES) {
        this.unheardDrops.push(notice);
      }
      return;
    }
    for (const listener of this.dropListeners) {
      try {
        listener(notice);
      } catch (error) {
        debugLogger.debug(
          `drop listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  private emitReceipt(receipt: PeerReceipt): void {
    for (const listener of this.receiptListeners) {
      try {
        listener(receipt);
      } catch (error) {
        debugLogger.debug(
          `receipt listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  async close(deliveries: readonly PeerQueuedDelivery[] = []): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // The exit path gives this whole method one bounded slot, and three
    // separate rounds of best-effort receipts want to travel in it, each
    // send of which may take longer than the slot on its own. So the
    // order is the decision, and it is made by what a lost receipt costs:
    //
    //  - `gate.shutdown()` tells senders their parked messages expired.
    //    Its bounded burst is awaited before the corrective burst below,
    //    so both get the whole outbound-send ceiling instead of racing for
    //    the same slots.
    //  - the inbox closes next, so no new drop can be noted into a
    //    coalescer that is about to be flushed.
    //  - The input queue corrections update receipts this host already sent
    //    as `delivered` for messages it never read. Those are the only
    //    ones that are actively *wrong* rather than merely missing, so
    //    they go before the drop receipts.
    //  - the registry and environment clears come next; leaving a socket
    //    path advertised after the socket is gone makes this session look
    //    reachable to every peer that lists.
    //  - the folded drop receipts last, under their own bound.
    //
    // Outbound receipts do not need the listening socket: each opens its
    // own connection, and `socketPath` survives `close()`.
    const shuttingDown = this.gate?.shutdown();
    await this.inbox?.close();
    await shuttingDown;
    // Frames named for expiry are settled by `expireQueued` below; drop them
    // from the undecided set first so the corrective pass does not send a
    // second expired receipt for the same frame.
    for (const delivery of deliveries) {
      this.settleConsumedFrame(delivery.msgId);
    }
    await this.settleUnconsumed();
    await this.expireQueued(deliveries);
    // Same pair, same removal as the startup scrub — one writer for it.
    clearInheritedPeerMessagingEnv();
    await this.updateSessionRegistryIpcPath(undefined);
    await this.dropReceipts?.flush(CLOSE_DROP_FLUSH_BOUND_MS);
    this.dropReceipts?.dispose();
  }

  /**
   * Correct the 'delivered' receipts of accepted messages the session
   * never consumed. Outstanding holds exactly those: every consumption or
   * rejection settled its frame out of the set, so the whole set is
   * corrected here. Without this, a sender told "delivered" about a
   * message that dies in the buffer or the input queue at exit cannot
   * tell that from "delivered and read" — the distinction the receipts
   * exist to carry.
   */
  private async settleUnconsumed(): Promise<void> {
    const receipts = this.outstanding
      .filter((frame) => frame.from !== undefined)
      .map((frame) =>
        sendDeliveryStatus(
          frame.from!,
          {
            status: 'expired',
            origMsgId: frame.msgId,
            from: this.inbox?.socketPath,
          },
          frame.replyToken,
        ),
      );
    await Promise.allSettled(receipts);
  }

  /**
   * Apply a receipt that says a burst of this session's messages was
   * turned away at the far inbox.
   *
   * Every id it names is settled, but only ids this session actually sent
   * and has not settled already — the same rule every other receipt
   * follows, applied to a list. A receipt that moves nothing is noise
   * from a stranger, or a repeat, and says nothing to the user.
   *
   * One notice for the whole batch: the point of folding the receipt was
   * that a flood must not become a flood of lines, and unfolding it here
   * would undo that.
   */
  private onDroppedReceipt(frame: PeerControlFrame): void {
    const ids = [frame.origMsgId, ...(frame.droppedMsgIds ?? [])];
    let first: SettledPeerReceipt | undefined;
    let settledCount = 0;
    const settledByPath = new Map<
      string,
      { ids: string[]; freshestAgeMs: number }
    >();
    for (const id of ids) {
      const settled = this.settleSentMessage(id, 'dropped');
      if (!settled) continue;
      first ??= settled;
      settledCount += 1;
      const entry = settledByPath.get(settled.ipcPath) ?? {
        ids: [],
        freshestAgeMs: Number.POSITIVE_INFINITY,
      };
      entry.ids.push(id);
      entry.freshestAgeMs = Math.min(entry.freshestAgeMs, settled.ageMs);
      settledByPath.set(settled.ipcPath, entry);
    }
    if (!first) {
      debugLogger.debug(
        `ignoring dropped receipt for ${frame.origMsgId}: unknown message or repeated receipt`,
      );
      return;
    }
    debugLogger.debug(
      `dropped receipt from ${first.address} (${frame.dropReason ?? 'unspecified'}) settled ${settledCount} message(s)`,
    );
    // A duplicate was rejected before charging the receiver, but it remains
    // that receiver's latest-body baseline. Other drops do not leave a
    // baseline, so the mirror forgets those bodies entirely.
    if (frame.dropReason === 'duplicate') {
      for (const [ipcPath, entry] of settledByPath) {
        for (const id of entry.ids) this.refundMirrorToken(ipcPath, id);
      }
    } else {
      for (const [ipcPath, entry] of settledByPath) {
        this.forgetMirror(ipcPath, entry.ids);
      }
    }
    if (frame.dropReason === 'rate-limited') {
      for (const [ipcPath, entry] of settledByPath) {
        // The mirror bucket also said there was room and the receiver
        // disagreed: empty it so the next send waits for the rate the
        // receiver actually refills at rather than for the one guessed
        // here. Keyed by the path the ledger recorded, which is the one
        // the mirror reserved against.
        //
        // Only while the wall it describes can still be standing. A
        // receipt can wait out a spent receipt budget on the far side,
        // and one that describes a bucket the receiver has since
        // refilled would hold this session back from sends that session
        // would take. The ids are settled either way: a sender told
        // nothing cannot tell a drop from a delivery.
        if (entry.freshestAgeMs <= RECEIVER_REFILL_MS)
          this.drainMirror(ipcPath);
      }
    }
    this.emitReceipt({
      status: 'dropped',
      address: first.address,
      origMsgId: frame.origMsgId,
      // A drop can only follow `pending`; the ledger enforced that above.
      previous: 'pending',
      ...(frame.dropReason ? { dropReason: frame.dropReason } : {}),
      dropped: settledCount,
    });
  }

  /**
   * `origin` is what the transport established from the connection's auth
   * line — the child token, or a controller grant the user minted. None
   * of it is ever read off the frame.
   */
  private onFrame(frame: PeerFrame, origin: PeerOrigin): void {
    if (frame.type === 'control') {
      // One dropped receipt can answer for a burst, so it settles a list
      // of ids and reports once.
      if (frame.status === 'dropped') {
        this.onDroppedReceipt(frame);
        return;
      }
      // A receipt for a message this session sent. Any process that can
      // reach the socket can write one for any id, so only ids the
      // send-side ledger knows are surfaced; the rest are logged and
      // dropped.
      const settled = this.settleSentMessage(frame.origMsgId, frame.status);
      if (!settled) {
        debugLogger.debug(
          `ignoring delivery status ${frame.status} for ${frame.origMsgId}: unknown message or repeated receipt`,
        );
        return;
      }
      debugLogger.debug(
        `delivery status from ${settled.address}: ${settled.previous} -> ${frame.status} for ${frame.origMsgId}`,
      );
      if (frame.status !== 'held' && frame.status !== 'delivered') {
        if (frame.status === 'misaddressed') {
          this.refundMirror(settled.ipcPath, frame.origMsgId);
        } else {
          this.forgetMirror(settled.ipcPath, [frame.origMsgId]);
        }
      }
      this.emitReceipt({
        status: frame.status,
        address: settled.address,
        origMsgId: frame.origMsgId,
        previous: settled.previous,
      });
      return;
    }
    // The socket address is keyed by PID and PIDs get reused, so a frame
    // can arrive here that was written for whoever held this address when
    // the sender last looked. One pinned to a different session id is not
    // ours to act on — refuse it with a receipt that says exactly that, so
    // the sender learns its directory is stale instead of reading silence
    // as delivery or a refusal as a human's decision. The registry record
    // may be the stale side (a skipped /clear patch), so it is re-asserted
    // too; otherwise every later send here would be refused the same way.
    const ownSessionId = this.getSessionId?.();
    const ownsSessionId = this.ownsSessionId;
    const misaddressed = ownsSessionId
      ? // Hosting several sessions: a frame has to say which, and name one
        // this process still holds.
        frame.toSessionId === undefined || !ownsSessionId(frame.toSessionId)
      : frame.toSessionId !== undefined &&
        ownSessionId !== undefined &&
        frame.toSessionId !== ownSessionId;
    if (misaddressed) {
      debugLogger.debug(
        `refusing peer message ${frame.msgId}: addressed to session ${
          frame.toSessionId ?? '(unspecified)'
        }, this process does not hold it`,
      );
      if (frame.from) {
        void sendDeliveryStatus(
          frame.from,
          {
            status: 'misaddressed',
            origMsgId: frame.msgId,
            from: this.inbox?.socketPath,
          },
          frame.replyToken,
        );
      }
      void this.reassertSessionRecord?.().catch((error) => {
        debugLogger.debug(
          `re-asserting the session record failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return;
    }
    this.gate?.admit(frame, origin);
  }

  private deliver(frame: PeerUserFrame, origin: PeerOrigin): void {
    if (!this.submitFn) {
      if (this.buffered.length >= MAX_ACCEPTED_BACKLOG) {
        throw new Error('accepted-message backlog is full');
      }
      this.buffered.push({ frame, origin });
      this.trackOutstanding(frame);
      return;
    }
    if (this.buffered.length > 0) {
      this.withControllerValidity(() => {
        while (this.buffered.length > 0) {
          const head = this.buffered[0];
          if (!head || !this.submit(head.frame, head.origin)) {
            throw new Error('accepted-message backlog is full');
          }
          this.buffered.shift();
        }
      });
    }
    if (!this.submit(frame, origin)) {
      throw new Error('accepted-message backlog is full');
    }
    this.trackOutstanding(frame);
  }

  private trackOutstanding(frame: PeerUserFrame): void {
    this.outstanding.push({
      msgId: frame.msgId,
      ...(frame.from !== undefined ? { from: frame.from } : {}),
      ...(frame.replyToken !== undefined
        ? { replyToken: frame.replyToken }
        : {}),
    });
    // Every consumption settles its frame out, so what remains is bounded
    // by the backlog here plus what the input queue holds. The bound keeps
    // a long session from growing the set without end; past it, the oldest
    // undecided frame's corrective receipt is skipped rather than sent.
    while (this.outstanding.length > 2 * MAX_ACCEPTED_BACKLOG) {
      this.outstanding.shift();
    }
  }

  private withControllerValidity<T>(action: () => T): T {
    if (this.controllerRegistryPath === null || this.validControllerIds) {
      return action();
    }
    this.validControllerIds = new Set(
      readPeerControllerRegistrySync(
        this.controllerRegistryPath,
      ).controllers.map((controller) => controller.id),
    );
    for (const delivery of this.buffered) {
      const controller = delivery.origin.controller;
      if (controller && !this.validControllerIds.has(controller.id)) {
        delete delivery.origin.controller;
      }
    }
    try {
      return action();
    } finally {
      this.validControllerIds = null;
    }
  }

  private submit(frame: PeerUserFrame, origin: PeerOrigin): boolean {
    // A script injecting into its own session rarely listens for a reply,
    // so it usually has no address to give; say what it is instead. A
    // controller often has none either — it drives the session rather
    // than conversing with it.
    const from =
      frame.from ??
      (origin.controller
        ? 'controller'
        : origin.selfSent
          ? 'own process'
          : 'unknown session');
    const attribution = {
      selfSent: origin.selfSent,
      ...(origin.controller ? { controller: origin.controller } : {}),
    };
    return (
      this.submitFn?.(
        formatPeerEnvelope({
          from,
          ...(frame.fromName !== undefined ? { fromName: frame.fromName } : {}),
          content: frame.message.content,
          ...attribution,
        }),
        formatPeerDisplay({
          from,
          ...(frame.fromName !== undefined ? { fromName: frame.fromName } : {}),
          content: frame.message.content,
          ...attribution,
        }),
        {
          msgId: frame.msgId,
          admissionKey: peerSenderKey(frame, origin),
          ...(frame.from !== undefined ? { from: frame.from } : {}),
          ...(frame.replyToken !== undefined
            ? { replyToken: frame.replyToken }
            : {}),
          ...(frame.toSessionId !== undefined
            ? { toSessionId: frame.toSessionId }
            : {}),
          // Only the non-default urgency is stored: absence already means
          // `"next"`, and the drain tests for `"now"` alone.
          ...(frame.priority === 'now' ? { priority: frame.priority } : {}),
        },
      ) ?? false
    );
  }

  /**
   * Tell the senders of accepted messages that were still queued when
   * their session went that nobody read them. For a host of several
   * sessions, which names the messages rather than counting them: its
   * queues drain independently, so `setQueuedPeerCount` cannot say which
   * ones are left. Wait for send slots shared with other outbound frames.
   */
  async expireQueued(deliveries: readonly PeerQueuedDelivery[]): Promise<void> {
    for (
      let start = 0;
      start < deliveries.length;
      start += MAX_CONCURRENT_SENDS
    ) {
      await Promise.allSettled(
        deliveries
          .slice(start, start + MAX_CONCURRENT_SENDS)
          .map((delivery) => {
            if (delivery.admissionKey !== undefined) {
              this.gate?.forgetAdmittedMessage(
                delivery.admissionKey,
                delivery.msgId,
              );
            }
            // The expired receipt is definitive, so a frame expired here no
            // longer owes the close-time corrective receipt.
            this.settleConsumedFrame(delivery.msgId);
            if (!delivery.from) return undefined;
            return sendDeliveryStatus(
              delivery.from,
              {
                status: 'expired',
                origMsgId: delivery.msgId,
                from: this.inbox?.socketPath,
              },
              delivery.replyToken,
              { waitForCapacity: true },
            );
          }),
      );
    }
  }

  /** Drop a queued frame if an in-process session swap invalidated its pin. */
  drainQueuedFrame(delivery: PeerQueuedDelivery | undefined): boolean {
    const ownSessionId = this.getSessionId?.();
    if (
      delivery?.toSessionId === undefined ||
      ownSessionId === undefined ||
      delivery.toSessionId === ownSessionId
    ) {
      return true;
    }
    debugLogger.debug(
      `dropping queued peer message ${delivery.msgId}: addressed to session ${delivery.toSessionId}, this is ${ownSessionId}`,
    );
    if (delivery.from) {
      void sendDeliveryStatus(
        delivery.from,
        {
          status: 'misaddressed',
          origMsgId: delivery.msgId,
          from: this.inbox?.socketPath,
        },
        delivery.replyToken,
      );
    }
    if (delivery.admissionKey !== undefined) {
      this.gate?.forgetAdmittedMessage(delivery.admissionKey, delivery.msgId);
    }
    // The reject is final — the misaddressed receipt above settles it — so
    // the frame leaves the undecided set instead of collecting an extra
    // corrective receipt at close.
    this.settleConsumedFrame(delivery.msgId);
    return false;
  }

  private emitHeldChange(held: readonly HeldMessage[]): void {
    for (const listener of this.heldListeners) {
      try {
        listener(held);
      } catch (error) {
        debugLogger.debug(
          `held-change listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
