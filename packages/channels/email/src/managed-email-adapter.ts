import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImapFlow } from 'imapflow';
import type { ParsedMail, simpleParser } from 'mailparser';
import type { Transporter } from 'nodemailer';
import {
  isManagedDeterministicInboundRefusal,
  isManagedRegistrationRefusal,
  isManagedSenderAllowed,
  MANAGED_INSTANCE_REFUSAL_DROP_LIMIT,
  MANAGED_INSTANCE_SCOPED_REFUSALS,
  ManagedChannelDriver,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import { addressList, emailSettings } from './config.js';
import type { EmailSettings } from './config.js';
import {
  acceptedHeaderSender,
  boundedText,
  noReplyAddress,
  replyRoute,
} from './message.js';
import type { ReplyRoute } from './state.js';
import {
  MANAGED_PENDING_LIMIT,
  ManagedEmailStateStore,
  digest,
} from './managed-state.js';
import type {
  ManagedEmailState,
  ManagedOutboundSegment,
  ManagedPendingEvent,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// H5b/H5c of #12827: the email reference adapter on the managed path. It
// never drives a model: an inbound message becomes one platform event the
// control plane admits (route binding + input + wake in the Session
// journal), and a reply comes back through the receipted outbox the
// adapter pulls. Every claim persists before its side effect, so a
// restart replays the same event or reports the same segment as unknown —
// never a second input, never a second send. See
// docs/design/2026-10-07-managed-channel-runtime.md.

export type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
};

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface EmailReplyContext {
  to: string;
  threadId: string;
  parent: string;
  references: string[];
  subject: string;
}

export interface ManagedEmailAdapterDeps {
  readonly createImap: (settings: EmailSettings) => Promise<ImapFlow>;
  readonly createSmtp: (settings: EmailSettings) => Promise<Transporter>;
  readonly parse: () => Promise<typeof simpleParser>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedEmailAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedEmailAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

const SUBMIT_RETRY_MS = 5_000;

/**
 * The control plane carries an attachment as one base64 string bounded at
 * 2,000,000 characters — 1,500,000 decoded bytes — so an upload beyond
 * that can never be admitted and meets a deterministic 400. The upload
 * bound is clamped to what the wire can carry, and the funnel lists
 * anything over the inline staging bound as `omitted: 'too_large'`.
 */
const MAX_UPLOAD_ATTACHMENT_BYTES = 1_500_000;

/**
 * The wire's text bound (the Jakarta `@Size` and `maxTextChars` agree).
 * The adapter's own `maxTextLength` truncates first but never widens past
 * the wire: a configured 40,000 meets the same deterministic 400 a
 * 32,001 does, so the clamp caps at what the wire admits.
 */
const MAX_WIRE_TEXT_CHARS = 32_000;
// The envelope's byte line at the Harness, mirrored locally to keep this
// package free of core imports (managed-channel-operations.ts:36).
const ENVELOPE_BYTE_LIMIT = 64 * 1024;
// Allowance of the envelope's JSON metadata around the text — identity,
// reply context, subject and attachment listings, plus escaping headroom (F2).
const TEXT_ENVELOPE_OVERHEAD_BYTES = 4096;

export class ManagedEmailAdapter {
  readonly settings: EmailSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedEmailStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedEmailAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedPendingEvent,
    ManagedOutboundSegment
  >;
  private state?: ManagedEmailState;
  private imap?: ImapFlow;
  private smtp?: Transporter;
  private parse?: typeof simpleParser;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private abort = new AbortController();
  private loop?: Promise<void>;

  constructor(options: ManagedEmailAdapterOptions) {
    this.settings = emailSettings(options.config);
    const senderPolicy = resolvePrivatePolicy(options.config);
    this.policy = {
      adapter: 'email',
      senderPolicy:
        senderPolicy === 'disabled' || senderPolicy === 'open'
          ? senderPolicy
          : 'allowlist',
      allowedSenders: addressList(
        options.config['allowedUsers'],
        'allowedUsers',
      ),
      dispatchMode:
        options.config['dispatchMode'] === 'steer' ? 'steer' : 'followup',
    };
    this.store = new ManagedEmailStateStore(
      options.name,
      options.cwd,
      this.settings,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'email',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      formatPersistErrorWithCause: false,
      onRegisterError: (generation, error) => {
        const status = (error as { status?: unknown }).status;
        // A 4xx verdict is a refusal, not an unanswered answer: say so before
        // throwing, or the log claims the exact opposite of a deterministic 409.
        this.log(
          typeof status === 'number' && status >= 400 && status < 500
            ? `Managed email register of generation ${generation} was refused (${status}): ${String(error)}`
            : `Managed email register of generation ${generation} did not answer; the next poll re-drives it: ${String(error)}`,
        );
      },
    });
  }

  get stateFile(): string {
    return this.store.file;
  }

  /** The current account generation, once connected. */
  get generation(): number | undefined {
    return this.state?.generation;
  }

  /**
   * The account generation the control plane last acknowledged. An event
   * whose generation is not registered there is a poll-level registration
   * claim — re-register, then re-drive — never a per-message drop.
   */
  private get registeredGeneration(): number | undefined {
    return this.driver.registeredGeneration;
  }

  private set registeredGeneration(value: number | undefined) {
    this.driver.registeredGeneration = value;
  }

  /**
   * Set when the persisted refusal streak passes the limit; gates the
   * search in poll(). In-memory only: a restart re-derives it from a
   * persisted held claim, so an epoch change that emptied pending
   * starts the new generation clean. True only while a held claim is
   * still pending: the claim can also leave without proving the
   * binding — dropped on a per-message verdict, settled by a replayed
   * answer, or un-rebuildable after a restart — and a stall that
   * outlived it would have no probe left to lift it.
   */
  private get instanceStalled(): boolean {
    return this.driver.instanceStalled;
  }

  private set instanceStalled(value: boolean) {
    this.driver.instanceStalled = value;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed email adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the mailbox: stop
        // rather than keep polling as its silent twin, and stop persisting —
        // an in-flight tick or the shutdown drain must not rewrite the state
        // file the new owner now holds (parity with DingTalk R7-2, #17173).
        this.ownershipLost = true;
        this.log(
          'Managed email state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Email state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      // The upgrade to per-registration ledgers strands the legacy
      // managed-state.json: make the drop explicit, never silent. Detect it
      // even when a keyed ledger already exists — a rollback to the
      // pre-upgrade build can stage fresh legacy claims after the upgrade. The
      // legacy ledger is not adopted — that would replay one registration's
      // pending into another. It is archived only once the start succeeds
      // (below), so a failed first start leaves the file for a rollback to
      // recover.
      const legacy = this.store.strandedLegacyLedger();
      this.state = loaded;
      // The stall flag is in-memory, so a restart zeroes it: derive the
      // stall from a persisted held claim, or the search re-opens behind
      // it and the mail the stall promised to keep is admitted to its
      // destruction. Keyed on a claim still pending, never a persisted
      // flag, so an epoch change that emptied pending starts the new
      // generation's stall clean.
      if (this.state?.pending.some((entry) => entry.held)) {
        // A state file written before the streak persisted can hold a
        // claim with no count behind it: rearmStallIfHeld floors the streak
        // past the limit so the next verdict re-holds instead of dropping a
        // fresh message as a first occurrence.
        this.driver.rearmStallIfHeld(this.state);
        this.log(
          `Managed email stopped admitting for ${this.settings.address}: the instance's workspace binding is broken. Held mail is kept; check the instance's --workspace and --actor flags.`,
        );
      }
      this.parse = await this.deps.parse();
      this.smtp = await this.deps.createSmtp(this.settings);
      this.abort = new AbortController();
      this.running = true;
      this.driver.resetSessionState();
      await this.openMailbox();
      if (!this.running)
        throw new Error('Managed email adapter stopped during connection.');
      // openMailbox clamped a fresh or epoch-changed ledger to the durable
      // high-water before registering. A loaded ledger whose epoch already
      // matches can still lag the shared (tenant_id, channel_id) row — it missed
      // epoch changes another registration counted — so heal it here too. The
      // row is monotonic and >= every sibling generation, so when the high-water
      // sits above this ledger's generation its staged claims are already dead
      // (their generation can never be registered): drop them visibly — never
      // re-offer them at a raised generation, which would change their dedupe
      // key — and raise the counter, mirroring the epoch branch. An unreadable
      // generation source is named, not dropped silently. No cursor adoption.
      // openMailbox already named any unreadable generation source this start,
      // so the heal reads only the number (no second log line per start).
      const { generation: highWater } = this.store.highestSiblingGeneration();
      if (this.state && highWater > this.state.generation) {
        if (this.state.pending.length) {
          this.log(
            `Managed email account generation healed from ${this.state.generation} to ${highWater} to meet the shared control-plane row; ${this.state.pending.length} staged claim(s) of the old generation admit nothing further.`,
          );
          this.state.pending = [];
          this.state.instanceRefusals = 0;
          this.instanceStalled = false;
        }
        this.state.generation = highWater;
        this.persist();
      }
      // Report the stranded legacy now that the cursor is pinned, so the
      // offline-window clause consults the ACTUAL window: a fresh ledger pins to
      // the mailbox tip, and a quiescent upgrade whose tip equals the legacy
      // cursor skipped nothing — reporting a loss there would be a false alarm
      // on the common clean-shutdown path. The pending claims sit at/below the
      // legacy cursor (stranded once the cursor reaches it; always stranded on a
      // fresh upgrade). The offline window begins at legacy cursor + 1, so it is
      // skipped only when the pinned cursor is STRICTLY past it — at equality the
      // next poll admits that mail. These are reporting gates keyed on the
      // cursors, not on load-ness, so the retry after a failed first start (whose
      // ledger is already pinned to the tip) still reports; the cursor itself is
      // never seeded from the legacy.
      if (legacy) {
        const pendingLabel = legacy.readable ? legacy.pending : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        const cursor = legacy.lastUid;
        const pinned = this.state!.lastUid;
        const pendingStranded =
          loaded === undefined || (cursor !== undefined && pinned >= cursor);
        const offlineSkipped = cursor !== undefined && pinned > cursor;
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read; restore or repair it before restarting — the account generation it carried is the only local copy, and any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0 && pendingStranded)
            consequence +=
              loaded === undefined
                ? ' Its staged-but-unadmitted claims are stranded; the fresh ledger starts at the current mailbox tip and does not re-fetch them.'
                : ` Its staged-but-unadmitted claims are stranded; this ledger's cursor (UID ${pinned}) is already past them, so they are not re-fetched.`;
          if (legacy.outbound > 0)
            consequence +=
              ' Its outbound segments with an unknown delivery status were dropped.';
          if (offlineSkipped)
            consequence += ` Mail between the legacy cursor (UID ${cursor}) and the pinned cursor (UID ${pinned}) was never listed and will not be admitted.`;
        }
        this.log(
          `Managed email upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      await this.ensureRegistered(this.state!);
      // Segments sent before a crash took their receipt: the provider may
      // hold them, so each is reported unknown — never sent again.
      await this.reportOrphanedOutbound();
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy-looking start for a
      // stopped, deaf adapter the CLI would then park on.
      if (!this.running || this.ownershipLost)
        throw new Error('Managed email adapter stopped during connection.');
      // The start succeeded, so archive the reported legacy: a static legacy is
      // not re-announced on every later start, and a second registration of the
      // mailbox is not told the first registration's claims were its own. A
      // failed start above leaves it untouched for a rollback to recover; the
      // notice then simply repeats on the retry. An UNREADABLE legacy is kept in
      // place, not archived: the notice told the operator to repair it at that
      // path, and archiving would invalidate the instruction it printed.
      if (legacy && legacy.readable) {
        const archived = this.store.archiveStrandedLegacy();
        // The notice above names the legacy path, which this rename moves; name
        // the archived path too so an operator following the notice can still
        // find the preserved claims instead of hitting ENOENT.
        if (archived) {
          this.log(
            `Managed email archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        } else {
          this.log(
            `Managed email could not archive the legacy ledger ${legacy.path}; it remains in place and will be reported again on the next start.`,
          );
        }
      }
      if (this.pollLoop) this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // The remote close completes while this process still holds the
    // mailbox lock: freeing the lock first would let a replacement
    // register, and our delayed unfenced disconnect would then revoke
    // the fresh registration (R8 P1).
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  /** One inbound poll and one outbound pull, for callers that drive the adapter. */
  async tick(): Promise<void> {
    if (!this.imap?.usable) await this.openMailbox();
    await this.poll();
    // A receipt whose HTTP answer died is re-driven from the persisted
    // outcome on every poll, not only at restart, so the window where
    // the ledger says unknown about a proven send stays far below the
    // claim lease.
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  private async openMailbox(): Promise<void> {
    const client = await this.deps.createImap(this.settings);
    this.imap = client;
    client.on('error', () => client.close());
    await client.connect();
    const mailbox = await client.mailboxOpen(this.settings.folder, {
      readOnly: true,
    });
    if (!this.running) {
      client.close();
      return;
    }
    const uidValidity = String(mailbox.uidValidity);
    // The control plane fences account_generation on a (tenant_id, channel_id)
    // row shared by every registration of the mailbox, so a ledger that missed
    // one or more epoch changes while down must jump to the durable high-water,
    // not merely +1, or its register is refused channel_generation_stale before
    // any later seed can heal it. Clamp both the fresh and the epoch generation
    // to it here, before this branch registers.
    const { generation: highWater, skipped } =
      this.store.highestSiblingGeneration();
    // Name every unreadable generation source here too: tick()/poll() re-enter
    // openMailbox without going through connect()'s own start path, so the
    // diagnostic must not live only in connect().
    for (const path of skipped) {
      this.log(
        `Managed email could not read the generation source ${path}; its generation is not carried this start.`,
      );
    }
    if (!this.state) {
      this.state = {
        version: 1,
        uidValidity,
        generation: Math.max(1, highWater),
        lastUid: mailbox.uidNext - 1,
        pending: [],
        outbound: [],
        recent: [],
        routes: [],
      };
      this.persist();
      return;
    }
    if (this.state.uidValidity !== uidValidity) {
      // A mailbox epoch change is an account re-key: the old generation's
      // in-flight events cannot be re-fetched (their UIDs are gone), so
      // they are dropped visibly, and the next generation starts clean.
      if (this.state.pending.length) {
        this.log(
          `Managed email mailbox epoch changed with ${this.state.pending.length} in-flight event(s) of generation ${this.state.generation}; they admit nothing further.`,
        );
      }
      this.state = {
        ...this.state,
        uidValidity,
        generation: Math.max(this.state.generation + 1, highWater),
        lastUid: mailbox.uidNext - 1,
        instanceRefusals: 0,
        pending: [],
        recent: [],
      };
      this.persist();
      // The epoch change dropped every claim the stall held, so a stall
      // that kept gating the new epoch's search would wedge the mailbox
      // with nothing left to re-probe it: the streak starts clean.
      this.instanceStalled = false;
      await this.ensureRegistered(this.state);
    }
  }

  private async ensureRegistered(state: ManagedEmailState): Promise<void> {
    await this.driver.ensureRegistered(
      'email',
      this.settings.address,
      state.generation,
    );
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    if (this.ownershipLost) return;
    if (!this.state) throw new Error('Managed email state is unavailable.');
    this.store.save(this.state);
  }

  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          await this.tick();
        } catch (error) {
          if (this.running) {
            this.log(
              `Managed email polling failed; reconnecting without advancing unhandled mail: ${String(error)}`,
            );
            this.imap?.close();
          }
        }
        if (this.running)
          await delay(this.settings.pollInterval, undefined, {
            signal: this.abort.signal,
          }).catch(() => {});
      }
    } finally {
      // Ownership is never the run loop's to hand back: disconnect()
      // completes the remote close while this process still holds it, and
      // releases only after — otherwise a replacement can register while
      // the old owner's unfenced disconnect is still on the wire (R10).
      this.stop();
    }
  }

  private async poll(): Promise<void> {
    const client = this.imap;
    const state = this.state;
    if (!client || !state) return;
    const mailbox = await client.status(this.settings.folder, {
      uidNext: true,
      uidValidity: true,
      messages: true,
    });
    if (
      !mailbox ||
      !Number.isSafeInteger(mailbox.uidNext) ||
      !mailbox.uidNext ||
      !mailbox.uidValidity
    )
      throw new Error('Email mailbox status is unavailable.');
    if (String(mailbox.uidValidity) !== state.uidValidity) {
      client.close();
      await this.openMailbox();
      return;
    }
    // Registration first: an event whose generation the control plane
    // never admitted is re-driven only once the server knows the account.
    await this.ensureRegistered(state);
    // In-flight events first: an admission whose answer was lost is
    // re-driven before any new mail, so the journal sees them in order.
    await this.resubmitPending();
    const upper = mailbox.uidNext - 1;
    // A stalled instance binding leaves the search at lastUid while it
    // holds a claim: the mail above it is re-searched once the held
    // claim's re-drive proves the binding answers again, never admitted
    // to its destruction meanwhile. The flag is true only while a held
    // claim is still pending — liftStallWhenNothingHeld clears it the
    // moment the claim leaves without proving the binding — and the
    // streak, still above the limit, re-holds the next instance-scoped
    // refusal without an extra drop.
    if (
      upper <= state.lastUid ||
      state.pending.length >= MANAGED_PENDING_LIMIT ||
      this.instanceStalled
    )
      return;
    const found = await client.search(
      { uid: `${state.lastUid + 1}:${upper}` },
      { uid: true },
    );
    if (!found) throw new Error('Email UID search failed.');
    const uids = found
      .filter((uid) => uid > state.lastUid && uid <= upper)
      .sort((a, b) => a - b)
      .slice(0, 100);
    const batchEnd = uids.length === 100 ? uids[uids.length - 1] : upper;
    const messages = uids.length
      ? await client.fetchAll(uids, { uid: true, size: true }, { uid: true })
      : [];
    for (const message of messages.sort((a, b) => a.uid - b.uid)) {
      if (!this.running || state.pending.length >= MANAGED_PENDING_LIMIT)
        return;
      if (message.uid <= state.lastUid || message.uid > upper) continue;
      await this.admit(message.uid, message.size);
      // A registration refusal reset the generation, or the instance
      // stall engaged: no further submit converges this tick. Return —
      // never break: lastUid must stay at the last admitted message so
      // the next poll re-searches the rest.
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
    if (this.running) {
      state.lastUid = batchEnd;
      this.persist();
    }
  }

  private async parsed(source: Buffer): Promise<ParsedMail> {
    const options = {
      skipHtmlToText: false,
      skipTextToHtml: true,
      skipImageLinks: true,
      maxHtmlLengthToParse: this.settings.maxMessageBytes,
      keepDeliveryStatus: true,
    };
    const mail = await this.parse!(source, options);
    if (!mail.text && mail.html) {
      const { convert } = await import('html-to-text');
      mail.text = convert(mail.html.slice(0, this.settings.maxMessageBytes), {
        wordwrap: false,
        limits: {
          maxInputLength: this.settings.maxMessageBytes,
          maxDepth: 64,
          maxChildNodes: 10000,
        },
      });
    }
    return mail;
  }

  private senderAllowed(sender: string): boolean {
    return isManagedSenderAllowed(this.policy, sender);
  }

  private async admit(uid: number, size: number | undefined): Promise<void> {
    const state = this.state!;
    const skip = () => {
      if (this.running) {
        state.lastUid = uid;
        this.persist();
      }
    };
    if (!size || size > this.settings.maxMessageBytes) {
      skip();
      return;
    }
    const header = await this.imap!.fetchOne(
      uid,
      { headers: true },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !header ||
      !header.headers ||
      header.uid !== uid ||
      header.headers.length > 64 * 1024
    ) {
      skip();
      return;
    }
    let mail: ParsedMail;
    try {
      mail = await this.parsed(header.headers);
    } catch {
      skip();
      return;
    }
    const sender = acceptedHeaderSender(mail, this.settings.address);
    if (!sender || !this.senderAllowed(sender) || noReplyAddress(sender)) {
      skip();
      return;
    }
    // The Legacy dedupe window: one (sender, Message-ID) is one message
    // even when the store delivers it under two UIDs.
    const identity = mail.messageId
      ? digest(`${sender}\0${mail.messageId}`)
      : undefined;
    if (identity && state.recent.includes(identity)) {
      skip();
      return;
    }
    const source = await this.imap!.fetchOne(
      uid,
      { source: { start: 0, maxLength: this.settings.maxMessageBytes + 1 } },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !source ||
      source.uid !== uid ||
      !source.source ||
      source.source.length > this.settings.maxMessageBytes
    ) {
      skip();
      return;
    }
    try {
      mail = await this.parsed(source.source);
    } catch {
      skip();
      return;
    }
    if (
      acceptedHeaderSender(mail, this.settings.address) !== sender ||
      mail.attachments.some((attachment) =>
        /^(message\/|text\/calendar)/i.test(attachment.contentType),
      )
    ) {
      skip();
      return;
    }
    const eventId = `${state.uidValidity}:${uid}`;
    const route = replyRoute(
      mail,
      sender,
      eventId,
      state.routes,
      this.store.directory,
    );
    const text = this.fitInboundText(mail.text ?? '');
    const attachments = mail.attachments
      .slice(0, 16)
      .filter(
        (part) =>
          part.size <=
          Math.min(
            this.settings.maxAttachmentBytes,
            MAX_UPLOAD_ATTACHMENT_BYTES,
          ),
      )
      .map((part) => ({
        fileName: (part.filename ?? 'attachment')
          .replace(/[\r\n\0]/g, '')
          .slice(0, 128),
        mimeType: part.contentType,
        bytesBase64: part.content.toString('base64'),
      }));
    if (!text && !attachments.length) {
      skip();
      return;
    }
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: sender,
        threadId: route.threadId,
      },
      senderId: sender,
      chatId: sender,
      threadId: route.threadId,
      subject: route.subject,
      text,
      attachments,
      replyContext: {
        to: sender,
        threadId: route.threadId,
        parent: route.parent,
        references: route.references,
        subject: route.subject,
      },
    };
    // The durable claim precedes the admission: a crash from here on
    // re-drives the same event, which the control plane answers by its
    // identity.
    state.routes = [
      ...state.routes.filter(
        (entry) => entry.threadId !== route.threadId || entry.sender !== sender,
      ),
      route,
    ].slice(-256);
    if (identity) state.recent = [...state.recent, identity].slice(-1024);
    state.pending.push({ uid, eventId });
    state.lastUid = uid;
    this.persist();
    await this.submit(uid, event);
  }

  private async submit(uid: number, event: ManagedInboundEvent): Promise<void> {
    const state = this.state!;
    try {
      const admitted = await this.controlPlane.submitInbound(event);
      // The marker of the settling claim, captured before it leaves
      // pending: the held claim's fresh admission is the one proof the
      // instance's workspace binding answers again, so only it resets
      // the drop streak and lifts the stall, and the next poll's search
      // resumes above lastUid. Any other fresh admission resolves its
      // workspace through an existing binding row, which the broken
      // binding never decided, and a replayed answer is the idempotent
      // echo of an earlier admission: neither proves the binding, so
      // neither re-grants the episode's sacrifice (R10-1). A replay can
      // still settle the held claim itself — the admission whose own
      // answer was lost — and with nothing held the stall lifts, while
      // the streak stands.
      const wasHeld = state.pending.some(
        (entry) => entry.uid === uid && entry.held === true,
      );
      state.pending = state.pending.filter((entry) => entry.uid !== uid);
      if (!admitted.replayed && wasHeld) {
        state.instanceRefusals = 0;
        if (this.instanceStalled) {
          this.instanceStalled = false;
          this.log(
            `Managed email admission for ${this.settings.address} resumed; the instance's workspace answers again.`,
          );
        }
      } else {
        this.liftStallWhenNothingHeld();
      }
      this.persist();
      if (admitted.replayed) {
        this.log(
          `Managed email event ${event.platformEventId} was already admitted as ${admitted.inputId}.`,
        );
      }
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (isManagedRegistrationRefusal(error)) {
        // The server lost our registration (a restart, a wipe) or an
        // unfenced disconnect flipped the instance under this adapter: a
        // fresh register is the only heal of `connected`, so that is a
        // poll-level claim — re-register before the next drive, never a
        // per-message drop. It is a refusal, not an unanswered answer:
        // say so, and keep the event so the re-drive never rebuilds it.
        this.registeredGeneration = 0;
        this.log(
          `Managed email admission of ${event.platformEventId} was refused as not registered (${String(status)} ${String(code)}); the next poll re-registers and re-drives it.`,
        );
        this.pendingEvents.set(uid, event);
        return;
      }
      if (isManagedDeterministicInboundRefusal(error)) {
        if (MANAGED_INSTANCE_SCOPED_REFUSALS.has(String(code))) {
          state.instanceRefusals = (state.instanceRefusals ?? 0) + 1;
          const entry = state.pending.find((pending) => pending.uid === uid);
          if (
            entry?.held ||
            state.instanceRefusals > MANAGED_INSTANCE_REFUSAL_DROP_LIMIT
          ) {
            // Instance-scoped, so every message meets the verdict
            // identically and no retry heals it: the claim is held and
            // the poll stalls — the mail above lastUid stays
            // re-searchable — instead of dropping every inbound message
            // behind one routine log line while the channel reports
            // connected. The held claim's re-drive is the probe that
            // lifts the stall once the binding answers again.
            this.pendingEvents.set(uid, event);
            if (!entry?.held) {
              // Persist the hold with the claim: the marker re-arms the
              // in-memory stall flag after a restart, and the claim
              // itself never drops while it is set — the mail the stall
              // promised to keep.
              state.pending = state.pending.map((pendingEntry) =>
                pendingEntry.uid === uid
                  ? { ...pendingEntry, held: true }
                  : pendingEntry,
              );
              this.persist();
            }
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed email stopped admitting for ${this.settings.address}: every message is refused with ${status} ${String(code)}, so the workspace this channel instance binds to is gone, drained, or unreadable by its actor; check the instance's --workspace and --actor flags. Held mail is kept and admission resumes once the workspace answers.`,
              );
            }
            return;
          }
        }
        // A deterministic refusal (a failing body, a closed actor scope, a
        // dead route or generation, a route session or workspace gone
        // under a live instance): re-driving the identical event can
        // never converge, and a claim that outlives the pending limit
        // would stall the whole mailbox, so the event is dropped visibly
        // instead. A 404 drops only on a classified code: the
        // instance-gone one is the registration claim above, and an
        // unrecognized one says nothing about the mail, so it falls
        // through to the re-drive like a lost answer or a reset
        // listener.
        this.log(
          `Managed email admission of ${event.platformEventId} was refused (${status}); the message is skipped.`,
        );
        state.pending = state.pending.filter((entry) => entry.uid !== uid);
        this.pendingEvents.delete(uid);
        this.liftStallWhenNothingHeld();
        this.persist();
        return;
      }
      // The claim stays pending with its event; the next poll re-drives it.
      this.log(
        `Managed email admission of ${event.platformEventId} did not answer; it will be re-driven: ${String(error)}`,
      );
      this.pendingEvents.set(uid, event);
    }
  }

  private readonly pendingEvents = new Map<number, ManagedInboundEvent>();

  /**
   * The stall exists to be lifted by the held claim's probe: when the
   * last held claim leaves without proving the binding — dropped on a
   * per-message verdict, settled by a replayed answer, or un-rebuildable
   * after a restart — no probe remains, and a flag kept armed would gate
   * every later poll to a single admit and pin settled events in the
   * cache behind resubmitPending's stall return. The refusal streak is
   * NOT reset here: only the held claim's fresh admission proves the
   * binding (R10-1), so the next instance-scoped refusal re-holds
   * without paying a new first-occurrence drop (R7-1).
   */
  private liftStallWhenNothingHeld(): void {
    if (
      this.instanceStalled &&
      !this.state!.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        `Managed email admission for ${this.settings.address} resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.`,
      );
    }
  }

  private async resubmitPending(): Promise<void> {
    const state = this.state!;
    // Probe held claims first: the stall lifts only on a held claim's
    // fresh admission, and the held entry is always the last push (the
    // admit that armed the stall), so push order lets an earlier claim
    // whose answer never comes shadow the one probe per poll — wedging
    // the mailbox across restarts (R9-1). The sort is stable: unheld
    // claims keep their uid order.
    for (const entry of [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    )) {
      if (!this.running) return;
      let event = this.pendingEvents.get(entry.uid);
      if (event === undefined) {
        // A restart: re-fetch the immutable platform copy and rebuild the
        // same event; a message gone from the store leaves a visible gap.
        event = await this.rebuildEvent(entry.uid);
        if (event === undefined) {
          this.log(
            `Managed email event ${entry.eventId} can no longer be rebuilt from the platform copy; its claim drops.`,
          );
          state.pending = state.pending.filter(
            (pending) => pending.uid !== entry.uid,
          );
          this.liftStallWhenNothingHeld();
          this.persist();
          continue;
        }
      }
      await this.submit(entry.uid, event);
      // A registration refusal reset the generation, or the instance
      // stall engaged: no further submit converges this tick — the next
      // poll re-registers or re-probes, then re-drives. The stall also
      // skips the retry delay: one probe per poll is what lifts it.
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
      if (state.pending.some((pending) => pending.uid === entry.uid)) {
        await delay(SUBMIT_RETRY_MS, undefined, {
          signal: this.abort.signal,
        }).catch(() => {});
      } else {
        this.pendingEvents.delete(entry.uid);
      }
    }
  }

  private async rebuildEvent(
    uid: number,
  ): Promise<ManagedInboundEvent | undefined> {
    const state = this.state!;
    const source = await this.imap!.fetchOne(
      uid,
      { source: { start: 0, maxLength: this.settings.maxMessageBytes + 1 } },
      { uid: true },
    );
    if (
      !source ||
      source.uid !== uid ||
      !source.source ||
      source.source.length > this.settings.maxMessageBytes
    )
      return undefined;
    const mail = await this.parsed(source.source);
    const sender = acceptedHeaderSender(mail, this.settings.address);
    if (!sender) return undefined;
    const eventId = `${state.uidValidity}:${uid}`;
    if (!this.senderAllowed(sender) || noReplyAddress(sender)) {
      // The policy moved on since the claim, or the sender is a no-reply
      // address that send() refuses to answer: the pending event drops
      // visibly rather than drive a Session whose reply cannot be sent.
      this.log(
        `Managed email event ${eventId} is refused by the current sender policy; its claim drops.`,
      );
      return undefined;
    }
    if (
      mail.attachments.some((attachment) =>
        /^(message\/|text\/calendar)/i.test(attachment.contentType),
      )
    ) {
      return undefined;
    }
    const route = replyRoute(
      mail,
      sender,
      eventId,
      state.routes,
      this.store.directory,
    );
    return {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: sender,
        threadId: route.threadId,
      },
      senderId: sender,
      chatId: sender,
      threadId: route.threadId,
      subject: route.subject,
      text: this.fitInboundText(mail.text ?? ''),
      attachments: mail.attachments
        .slice(0, 16)
        .filter(
          (part) =>
            part.size <=
            Math.min(
              this.settings.maxAttachmentBytes,
              MAX_UPLOAD_ATTACHMENT_BYTES,
            ),
        )
        .map((part) => ({
          fileName: (part.filename ?? 'attachment')
            .replace(/[\r\n\0]/g, '')
            .slice(0, 128),
          mimeType: part.contentType,
          bytesBase64: part.content.toString('base64'),
        })),
      replyContext: {
        to: sender,
        threadId: route.threadId,
        parent: route.parent,
        references: route.references,
        subject: route.subject,
      },
    };
  }

  /**
   * F2: a multibyte input can sit under the character line yet overflow
   * the Harness's 64 KiB *byte* envelope at submit. Clamp by bytes with a
   * code-point cut, mirroring the character cap's own silent slice — so an
   * in-bound email is admitted truncated instead of refused deterministically.
   */
  private fitInboundText(text: string): string {
    const bounded = boundedText(
      text,
      Math.min(this.settings.maxTextLength, MAX_WIRE_TEXT_CHARS),
    );
    const byteLimit = ENVELOPE_BYTE_LIMIT - TEXT_ENVELOPE_OVERHEAD_BYTES;
    if (Buffer.byteLength(bounded, 'utf8') <= byteLimit) return bounded;
    const bytes = Buffer.from(bounded, 'utf8');
    let end = byteLimit;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString('utf8');
  }

  private async reportOrphanedOutbound(): Promise<void> {
    await this.driver.reportOrphanedOutbound(this.state);
  }

  private async pullOutbox(): Promise<void> {
    const state = this.state;
    if (!state) return;
    await this.driver.pullOutbox<
      {
        readonly recipient: string;
        readonly threadId: string | undefined;
        readonly parent: string;
        readonly references: string[];
        readonly subject: string;
      },
      { readonly messageId: string; readonly rollback: () => void }
    >(state, {
      canSendSegment: () => !!this.smtp,
      onClaimRegistrationRefusal: (status, code) => {
        // The claim answers with the same poll-level refusal shape as an
        // inbound submit: an unfenced disconnect flips the instance under
        // this adapter, and only a fresh register heals `connected`. Skip
        // this pull — the next poll's ensureRegistered re-registers and the
        // claim resumes with it; the claim lease keeps this tick alive
        // either way (R3-3's outbound half).
        this.log(
          `Managed email outbox claim was refused (${String(status)} ${String(code)}); the next poll re-registers first.`,
        );
      },
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<EmailReplyContext> | null;
        const recipient = context?.to;
        if (
          !recipient ||
          !this.senderAllowed(recipient) ||
          noReplyAddress(recipient) ||
          typeof context.parent !== 'string' ||
          !Array.isArray(context.references)
        ) {
          // The committed target is the only target: anything else is a
          // definitive refusal, never a guess at a recipient.
          return { ok: false };
        }
        return {
          ok: true,
          target: {
            recipient,
            threadId:
              typeof context.threadId === 'string'
                ? context.threadId
                : undefined,
            parent: context.parent,
            references: context.references,
            subject: String(context.subject ?? ''),
          },
        };
      },
      prepareSegment: (_delivery, _segment, target) => {
        const messageId = `<${randomUUID()}@${this.settings.address.split('@')[1]}>`;
        // The thread route learns our Message-ID before the send, so a reply
        // referencing it maps back to the same thread. Snapshot the prior
        // ids so a failed pre-send ledger persist rolls the route back too.
        const snapshots: Array<{ route: ReplyRoute; ids: string[] }> = [];
        for (const route of state.routes) {
          if (
            route.sender === target.recipient &&
            (target.threadId !== undefined
              ? route.threadId === target.threadId
              : route.parent === target.parent)
          ) {
            snapshots.push({ route, ids: route.ids });
            route.ids = [
              route.ids[0]!,
              ...[...route.ids.slice(1), messageId].slice(-63),
            ];
          }
        }
        return {
          messageId,
          rollback: () => {
            for (const snapshot of snapshots) {
              snapshot.route.ids = snapshot.ids;
            }
          },
        };
      },
      sendSegment: async (_delivery, segment, target, prepared) => {
        try {
          await this.smtp!.sendMail({
            from: {
              name: 'Qwen Code Agent',
              address: this.settings.address,
            },
            to: target.recipient,
            envelope: {
              from: this.settings.address,
              to: [target.recipient],
            },
            subject: `Re: ${target.subject.replace(/^Re:\s*/i, '')}`,
            text: segment.text,
            messageId: prepared.messageId,
            inReplyTo: target.parent,
            references: target.references,
            headers: {
              'Auto-Submitted': 'auto-replied',
              'X-Qwen-Code-Agent': 'email-channel',
              'X-Auto-Response-Suppress': 'All',
            },
            disableFileAccess: true,
            disableUrlAccess: true,
          });
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: prepared.messageId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          // A definitive SMTP refusal (5xx) rejects; anything else — a
          // timeout, a dropped connection — leaves the provider's state
          // unknown, and nothing retries it.
          const code = (error as { responseCode?: unknown }).responseCode;
          return typeof code === 'number' && code >= 500 && code < 600
            ? { outcome: 'rejected' }
            : { outcome: 'unknown' };
        }
      },
    });
  }

  private stop(): void {
    this.running = false;
    this.abort.abort();
    this.imap?.close();
    this.smtp?.close();
  }

  private async release(): Promise<void> {
    this.stop();
    const release = this.releaseLock;
    this.releaseLock = undefined;
    await release?.();
  }
}
