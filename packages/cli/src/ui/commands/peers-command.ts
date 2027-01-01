/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `/peers` — review messages other sessions sent this one.
 *
 * A held message is invisible to the model by design, so this is the only
 * place it can be seen and released. Kept as a text command rather than a
 * modal dialog: a message can be held while the session is mid-turn, and
 * interrupting the user with a blocking prompt for something a peer chose
 * to send would be the wrong trade.
 */

import type {
  HeldMessage,
  PeerControllerRecord,
} from '@qwen-code/qwen-code-core';
import { describeHoldCause } from '@qwen-code/qwen-code-core/ipc/inbound-gate.js';
import {
  listPeerControllers,
  removePeerController,
} from '@qwen-code/qwen-code-core/ipc/peer-controllers.js';
import { flattenPeerLabel } from '@qwen-code/qwen-code-core/ipc/peer-envelope.js';
import { canonicalizeMsgId } from '@qwen-code/qwen-code-core/ipc/peer-frames.js';
import {
  describePeerInboxFailure,
  getLastPeerInboxFailure,
} from '@qwen-code/qwen-code-core/ipc/uds-inbox.js';
import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import {
  crossSessionMessagingOffScope,
  type CrossSessionMessagingOffScope,
  crossSessionMessagingSuppression,
  type CrossSessionMessagingSuppression,
  isCrossSessionMessagingActive,
  isCrossSessionMessagingEnabled,
} from '../../peerMessaging/enabled.js';
import { t } from '../../i18n/index.js';
import { CommandKind } from './types.js';

/** Short handle shown to the user, so nobody has to type a full UUID. */
export function shortId(msgId: string): string {
  return msgId.replace(/-/g, '').slice(0, 6);
}

/**
 * The shortest canonicalized prefix that distinguishes this id from every
 * other held id, at least the short handle long. The list must print a
 * handle the user can type back to decide exactly this message: two ids
 * sharing their first six characters would otherwise be a dead end only
 * `all` can act on.
 */
function displayHandle(
  entry: HeldMessage,
  held: readonly HeldMessage[],
): string {
  const own = canonicalizeMsgId(entry.frame.msgId);
  let length = Math.min(shortId(entry.frame.msgId).length, own.length);
  const collides = (len: number) =>
    held.some(
      (other) =>
        other !== entry &&
        canonicalizeMsgId(other.frame.msgId).startsWith(own.slice(0, len)),
    );
  while (length < own.length && collides(length)) {
    length += 1;
  }
  return own.slice(0, length);
}

function preview(text: string, max = 100): string {
  const oneLine = flattenPeerLabel(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * How much of a message's hold is left, in words.
 *
 * The sender is waiting on this decision and stops waiting when the hold
 * runs out, so the listing has to say how long the user has — a review
 * screen that hides its own deadline invites decisions that arrive too
 * late to mean anything. Rounded up, so "1 minute left" never means
 * "already gone", and floored at "less than a minute" rather than
 * counting seconds nobody can act on.
 */
function describeRemaining(
  entry: HeldMessage,
  expiryMs: number | null,
): string {
  if (expiryMs === null) return '';
  // Aged the way the gate ages it: `InboundGate.ageOf` takes the larger
  // of the wall-clock and monotonic elapsed times, so reading the wall
  // clock alone here would promise time the gate will not grant. After a
  // backward NTP correction four minutes into a five-minute hold the
  // gate expires the message in about a minute while a wall-only
  // reading prints "61 minutes left".
  const wallAge = Date.now() - entry.heldAt;
  const age =
    entry.monotonicAt === undefined
      ? wallAge
      : Math.max(wallAge, performance.now() - entry.monotonicAt);
  const remaining = expiryMs - age;
  if (remaining <= 0) return ', expiring now';
  const minutes = Math.ceil(remaining / 60_000);
  return remaining < 60_000
    ? ', less than a minute left'
    : `, ${minutes} minute${minutes === 1 ? '' : 's'} left`;
}

export function formatHeldList(
  held: readonly HeldMessage[],
  /**
   * How long the given message has left, asked per message: each is
   * judged on the lifetime configured for the session it is addressed
   * to, and the countdown shown has to be the one that will happen.
   */
  expiryFor: (entry: HeldMessage) => number | null = () => null,
): string {
  if (held.length === 0) return 'No messages from other sessions are waiting.';

  const lines = held.map((entry) => {
    // Every field below is peer-controlled, and this is the screen where
    // the user decides untrusted messages: a forged listing line or a
    // terminal-rewriting ESC sequence here spoofs the review itself.
    // A controller is named by the label its user gave it, never by the
    // frame's `fromName`: this is the screen where a grant is judged, and
    // a sender that could choose that string could dress itself as one.
    const peerLabel = entry.controller
      ? flattenPeerLabel(entry.controller.label)
      : flattenPeerLabel(
          entry.frame.fromName ??
            entry.frame.from ??
            (entry.selfSent ? 'this session' : 'unknown session'),
        );
    const origin = entry.controller
      ? '[controller]'
      : entry.selfSent
        ? '[own process]'
        : '[peer]';
    const who = `${origin} ${peerLabel}`;
    const handle = flattenPeerLabel(displayHandle(entry, held));
    return (
      `  ${handle}  ${who}\n` +
      `      ${preview(entry.frame.message.content)}\n` +
      `      held because ${describeHoldCause(entry.cause, entry.policyScope)}` +
      describeRemaining(entry, expiryFor(entry))
    );
  });

  return [
    `${held.length} message${held.length === 1 ? '' : 's'} waiting for your review:`,
    ...lines,
    '',
    'Release with /peers accept <id|all>, or drop with /peers deny <id|all>.',
  ].join('\n');
}

/**
 * Resolve a user-typed handle against the held set.
 *
 * Accepts the short handle or any unique prefix of the full id. An
 * ambiguous prefix is an error rather than a guess — picking one of two
 * messages to inject into the session is not a coin flip worth taking.
 */
export function resolveHeld(
  held: readonly HeldMessage[],
  token: string,
): { kind: 'one'; msgId: string } | { kind: 'none' } | { kind: 'ambiguous' } {
  // Lowercased on both sides: a peer picks its own msgId, so the handle
  // printed by /peers can contain uppercase, and a handle the user
  // cannot retype is a dead end. Canonicalized (dashes stripped) on both
  // sides for the same reason: the printed handles have no dashes.
  const needle = token.toLowerCase();

  // An exact match wins outright: it is what lets the user pick the
  // shorter of two ids where one canonicalized id extends the other.
  const exact = held.filter(
    (entry) => canonicalizeMsgId(entry.frame.msgId) === needle,
  );
  if (exact.length === 1) return { kind: 'one', msgId: exact[0]!.frame.msgId };

  const matches = held.filter(
    (entry) =>
      canonicalizeMsgId(entry.frame.msgId).startsWith(needle) ||
      entry.frame.msgId.toLowerCase().startsWith(needle),
  );
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous' };
  return { kind: 'one', msgId: matches[0]!.frame.msgId };
}

/**
 * Read the grants, reporting a failure as a line rather than throwing:
 * a listing that cannot be produced is information, and `/peers` has
 * nowhere to throw to.
 */
async function listControllers(): Promise<
  PeerControllerRecord[] | { error: string }
> {
  try {
    return await listPeerControllers();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatControllerList(
  controllers: PeerControllerRecord[] | { error: string },
): string {
  if (!Array.isArray(controllers)) {
    return `Could not read the trusted controllers: ${controllers.error}`;
  }
  if (controllers.length === 0) {
    return (
      'No trusted controllers. Without an explicit "accept" setting, a message that asserts no review class is held for your review, except one from a process this session started, which is always accepted. A sender\'s own review-class claim is not authenticated; set agents.crossSessionInbound to "hold" to review every inbound message.\n' +
      'Add one with: qwen sessions controllers add --label <name>'
    );
  }
  const lines = controllers.map(
    (record) =>
      `  ${record.id}  ${flattenPeerLabel(record.label)}  added ${formatCreated(
        record.createdAt,
      )}`,
  );
  return [
    `${controllers.length} trusted controller${
      controllers.length === 1 ? '' : 's'
    }. Messages presenting one of these tokens are delivered without per-message review unless crossSessionInbound is "hold" or "refuse". A process this session started is always accepted; other senders' review-class claims are not authenticated, so set crossSessionInbound to "hold" to review every inbound message:`,
    ...lines,
    '',
    'Revoke with /peers revoke <id>.',
  ].join('\n');
}

function formatCreated(createdAt: number): string {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime())
    ? 'unknown'
    : date.toISOString().replace('T', ' ').slice(0, 16);
}

export const peersCommand: SlashCommand = {
  name: 'peers',
  kind: CommandKind.BUILT_IN,
  get description() {
    return t(
      'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)',
    );
  },
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);

    // Controller grants live in the Qwen home, independently of whether
    // this session managed to start a peer inbox.
    if (verb === 'controllers') {
      return {
        type: 'message',
        messageType: 'info',
        content: formatControllerList(await listControllers()),
      };
    }

    if (verb === 'revoke') {
      const id = rest[0];
      if (id === undefined) {
        return {
          type: 'message',
          messageType: 'error',
          content:
            'Which controller? Use /peers revoke <id> — /peers controllers lists the ids.',
        };
      }
      let removed: PeerControllerRecord | null;
      try {
        removed = await removePeerController(id);
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: `Could not revoke that controller: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      if (!removed) {
        return {
          type: 'message',
          messageType: 'error',
          content: `No controller has the id "${flattenPeerLabel(id)}". Run /peers controllers to see them.`,
        };
      }
      const forgotten =
        context.services.peerMessaging?.forgetController(removed.id) ?? 0;
      const backlog =
        forgotten === 0
          ? 'No held messages in this session used that grant.'
          : `${forgotten} held message${forgotten === 1 ? '' : 's'} from it ${
              forgotten === 1 ? 'remains' : 'remain'
            } parked for review as ${
              forgotten === 1
                ? 'an ordinary peer message'
                : 'ordinary peer messages'
            }.`;
      return {
        type: 'message',
        messageType: 'info',
        content:
          `Revoked the controller "${flattenPeerLabel(removed.label)}" (${removed.id}). ` +
          `Running sessions revalidate active connections, and new connections can no longer use its token. ${backlog}`,
      };
    }

    const peerMessaging = context.services.peerMessaging;
    if (!peerMessaging) {
      // Absent for two different reasons, and telling a user to enable a
      // setting they already enabled sends them nowhere: the inbox is also
      // absent when the session failed to register or the socket failed to
      // bind (path too long, unwritable runtime dir).
      const settings = context.services.settings;
      const runtime = context.services.config;
      // The setting is not the whole gate: `--bare` and `--safe-mode` turn
      // messaging off for the session whatever it says, and the same
      // predicate is what interactive startup binds the inbox on. Reading
      // the setting alone would call a deliberately off session "on, no
      // inbox" and hand it a bind failure to explain.
      if (!isCrossSessionMessagingActive(settings?.merged, runtime)) {
        // Name every cause that actually fired instead of guessing: a
        // suppression is a startup flag no settings edit can undo, while the
        // setting being off has a scope-shaped remedy. When both are in
        // force, naming only the flag sends the user to a restart that
        // leaves messaging off and never names the cause that outlives it.
        const suppression = crossSessionMessagingSuppression(runtime);
        const offScope = settings
          ? crossSessionMessagingOffScope(settings)
          : undefined;
        const off = describeMessagingOff(offScope);
        let content: string;
        if (!suppression) {
          content = off;
        } else if (isCrossSessionMessagingEnabled(settings?.merged)) {
          content = describeMessagingSuppressed(suppression);
        } else {
          // The setting leads: it is the cause a settings edit can fix.
          content = `${off} ${describeSuppressionAlso(suppression)}`;
        }
        return { type: 'message', messageType: 'info', content };
      }
      const failure = getLastPeerInboxFailure();
      // A platform with no inbox transport is not a fault in this session,
      // and the switch is on by default, so most people who see this never
      // turned anything on: say what is true, as information, without the
      // failure's own advice to disable a setting they never enabled.
      if (failure?.cause === 'unsupported_platform') {
        return {
          type: 'message',
          messageType: 'info',
          content:
            'Cross-session messaging is not available on this platform, so this session has no inbox and other sessions cannot reach it.',
        };
      }
      return {
        type: 'message',
        messageType: 'error',
        content: failure
          ? `Cross-session messaging is on, but this session has no inbox — it failed to bind its socket: ${describePeerInboxFailure(failure)}`
          : 'Cross-session messaging is on, but this session has no inbox: it failed to register in the session registry, or the inbox is still starting. Re-run with DEBUG=1 to see the registration error.',
      };
    }

    const held = peerMessaging.getHeld();

    if (verb === undefined || verb === 'list') {
      // Decisions bind to this listing: record exactly which messages
      // the user is reviewing so a later accept/deny can refuse when the
      // set has shifted underneath.
      peerMessaging.recordHeldListing(held);
      return {
        type: 'message',
        messageType: 'info',
        content: formatHeldList(held, (entry) =>
          peerMessaging.getHeldExpiryMs(entry.frame.toSessionId),
        ),
      };
    }

    if (verb !== 'accept' && verb !== 'deny') {
      return {
        type: 'message',
        messageType: 'error',
        content: `Unknown subcommand "${verb}". Use /peers, /peers accept <id|all>, /peers deny <id|all>, /peers controllers, or /peers revoke <id>.`,
      };
    }

    const decision = verb === 'accept' ? 'approve' : 'deny';
    const target = rest[0];

    if (target === undefined) {
      return {
        type: 'message',
        messageType: 'error',
        content: `Which message? Use /peers ${verb} <id|all> — /peers lists the ids.`,
      };
    }

    // The held set moves between listing and decision (arrivals,
    // evictions, releases): a handle that uniquely named the message the
    // user reviewed can resolve to a different one by now. Refuse
    // instead of deciding on a stale review.
    if (peerMessaging.heldSetChangedSinceListing()) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'The waiting list changed since you listed it — run /peers again to review what is waiting now.',
      };
    }

    if (held.length === 0) {
      return {
        type: 'message',
        messageType: 'info',
        content: 'No messages from other sessions are waiting.',
      };
    }

    // Lowercased: the keyword and id resolution both fold case, so an
    // uppercase ALL must still mean every message, not degrade into an
    // id-prefix lookup that silently decides one of them.
    if (target.toLowerCase() === 'all') {
      // Snapshot first: deciding mutates the held list underneath us.
      const ids = held.map((entry) => entry.frame.msgId);
      let count = 0;
      let failed = 0;
      // Counted separately, never folded into `failed`: a message that
      // expired is settled and its sender already has an `expired`
      // receipt, while a failed release is still waiting. `getHeld()`
      // does not sweep, so a listing can show entries as "expiring now"
      // and the first `decide()` then sweeps the whole overdue backlog --
      // which makes every remaining id come back 'gone'. Without this the
      // user reads "Released 0 messages." and is told nothing at all.
      let gone = 0;
      for (const msgId of ids) {
        const outcome = peerMessaging.decide(msgId, decision);
        if (outcome === 'done') count += 1;
        else if (outcome === 'failed') failed += 1;
        else if (outcome === 'gone') gone += 1;
      }
      // The user now knows what remains; bind later decisions to it.
      peerMessaging.recordHeldListing(peerMessaging.getHeld());
      return {
        type: 'message',
        messageType: 'info',
        content:
          `${verb === 'accept' ? 'Released' : 'Dropped'} ${count} message${
            count === 1 ? '' : 's'
          }.` +
          (failed > 0
            ? ` ${failed} could not be delivered and ${
                failed === 1 ? 'is' : 'are'
              } still waiting — try again once the session catches up.`
            : '') +
          (gone > 0
            ? ` ${gone} had already expired or been decided — run /peers to see what is waiting now.`
            : ''),
      };
    }

    const resolved = resolveHeld(held, target);
    if (resolved.kind === 'none') {
      return {
        type: 'message',
        messageType: 'error',
        content: `No held message matches "${target}". Run /peers to see what is waiting.`,
      };
    }
    if (resolved.kind === 'ambiguous') {
      return {
        type: 'message',
        messageType: 'error',
        content: `"${target}" matches more than one held message. Use more characters of the id.`,
      };
    }

    const outcome = peerMessaging.decide(resolved.msgId, decision);
    // The user now knows what remains; bind later decisions to it.
    peerMessaging.recordHeldListing(peerMessaging.getHeld());
    if (outcome === 'gone') {
      return {
        type: 'message',
        messageType: 'info',
        content:
          'That message is no longer waiting — it may have expired or already been decided.',
      };
    }
    if (outcome === 'failed') {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'The session could not take the message just now — its input queue is full, or it could not confirm it still holds the session. It is still waiting; try again in a moment.',
      };
    }

    return {
      type: 'message',
      messageType: 'info',
      content:
        verb === 'accept'
          ? 'Released to this session. It will be picked up on the next turn.'
          : 'Dropped. The sending session has been told.',
    };
  },
};

/**
 * Why messaging is off, with the remedy that works for the scope that
 * turned it off. Never states the value itself: anything but `true` or an
 * unset key reads as off, so "set to false" would be a claim about a file
 * the user may open and find something else in.
 */
function describeMessagingOff(
  scope: CrossSessionMessagingOffScope | undefined,
): string {
  switch (scope) {
    case 'workspace':
      return 'Cross-session messaging is off: this repository\'s .qwen/settings.json turns "agents.crossSessionMessaging" off. A workspace may only make that setting stricter, so your user settings cannot turn it back on here. Remove the entry from that file, then restart.';
    case 'system':
      return 'Cross-session messaging is off: system settings set "agents.crossSessionMessaging", and system settings override every other scope. Whoever manages them can remove the entry.';
    case 'system-defaults':
      return 'Cross-session messaging is off: the system defaults turn "agents.crossSessionMessaging" off. Set it to true in your user settings, then restart.';
    case 'user':
      return 'Cross-session messaging is off: your user settings turn "agents.crossSessionMessaging" off (only true, or leaving it unset, turns it on). Remove that entry, then restart.';
    default:
      return 'Cross-session messaging is off because of the "agents.crossSessionMessaging" setting (only true, or leaving it unset, turns it on). Remove that entry, then restart.';
  }
}

/**
 * The user-visible name of each suppression, with both channels that reach
 * it: the flag and the environment variable are named together because a
 * user who only set the latter would otherwise not recognize the cause.
 */
const SUPPRESSION_PROSE = {
  'safe-mode': {
    mode: 'safe mode',
    channels: '--safe-mode, or QWEN_CODE_SAFE_MODE',
    effect: 'which closes the surfaces other processes can reach',
  },
  bare: {
    mode: 'bare mode',
    channels: '--bare, or QWEN_CODE_SIMPLE',
    effect: 'which skips implicit startup work',
  },
} as const;

/**
 * Why a session whose setting is on still has no inbox: a startup flag
 * closed the surface, and no settings edit can undo it.
 *
 * Kept apart from {@link describeMessagingOff} rather than folded into its
 * scope union: that one answers "which settings file turned it off", and a
 * startup flag is not a file.
 */
function describeMessagingSuppressed(
  suppression: CrossSessionMessagingSuppression,
): string {
  const { mode, channels, effect } = SUPPRESSION_PROSE[suppression];
  return `Cross-session messaging is off: this session runs in ${mode} (${channels}), ${effect}. The "agents.crossSessionMessaging" setting cannot turn it back on; restart without ${mode}.`;
}

/**
 * The same suppression as a *second* cause, for a session whose setting is
 * off too — a follow-on sentence, not another {@link describeMessagingOff}
 * lead-in.
 *
 * Its remedy has to differ from the single-cause one: "restart without the
 * flag" is precisely the restart that leaves this user with messaging still
 * off, because their own settings entry is the cause that survives it. So
 * the sentence says both fixes are needed instead of naming one.
 */
function describeSuppressionAlso(
  suppression: CrossSessionMessagingSuppression,
): string {
  const { mode, channels, effect } = SUPPRESSION_PROSE[suppression];
  return `This session also runs in ${mode} (${channels}), ${effect}, so fixing the setting alone will not bring messaging back: restart without ${mode} as well.`;
}
