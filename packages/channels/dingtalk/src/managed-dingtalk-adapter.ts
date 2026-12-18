/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  fitInboundText,
  isManagedSenderAllowed,
  isValidManagedCredential,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  managedPersistErrorText,
  managedSettledDeliveryState,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelCapabilities,
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  MANAGED_CARD_PROGRESS_LIMIT,
  MANAGED_DINGTALK_PENDING_LIMIT,
  ManagedDingtalkStateStore,
  RECENT_LIMIT,
  WEBHOOK_LIMIT,
} from './managed-state.js';
import type {
  ManagedDingtalkCardProgress,
  ManagedDingtalkOutboundSegment,
  ManagedDingtalkPendingEvent,
  ManagedDingtalkState,
} from './managed-state.js';
import {
  extractDingtalkString,
  extractDingtalkTextContent,
} from './dingtalk-protocol.js';

export type { ManagedReceipt } from './managed-state.js';

export interface DingtalkReplyContext {
  conversationId: string;
  sessionWebhook: string;
  senderId: string;
  robotCode: string;
}

export interface DingtalkSettings {
  clientId: string;
  clientSecret: string;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

export interface ManagedDingtalkStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

export interface DingtalkWebhookFailure extends Error {
  definitive?: boolean;
}

export interface ManagedDingtalkAdapterDeps {
  readonly createStreamClient: (
    settings: DingtalkSettings,
    onMessage: (messageId: string, data: string) => boolean,
  ) => ManagedDingtalkStreamClient;
  readonly sendWebhook: (webhook: string, text: string) => Promise<void>;
  readonly sendCardSegment?: (input: {
    outTrackId: string;
    templateId: string;
    target: { chatId: string; isGroup: boolean };
    body: string;
    create: boolean;
  }) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedDingtalkAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedDingtalkAdapterDeps;
  readonly pollLoop?: boolean;
}

export const MANAGED_CARD_CONTENT_LIMIT = 20_000;

export function managedCardOutTrackId(deliveryId: string): string {
  return `qwen-managed-${createHash('sha256')
    .update(deliveryId)
    .digest('hex')
    .slice(0, 32)}`;
}

export function dingtalkCardTemplateId(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = config['cardTemplateId'];
  if (!isValidManagedCredential(raw)) return undefined;
  return raw.trim();
}

interface InboxItem {
  messageId: string;
  data: string;
}

type CardDecision =
  | { render: 'text'; fallback?: ManagedDingtalkCardProgress }
  | { render: 'card'; outTrackId: string; body: string; create: boolean };

interface ResolvedDingtalkTarget {
  readonly conversationId: string;
  readonly webhook: string;
  readonly senderId: string;
}

export function dingtalkSettings(
  config: Readonly<Record<string, unknown>>,
): DingtalkSettings {
  const clientId = config['clientId'];
  const clientSecret = config['clientSecret'];
  if (!isValidManagedCredential(clientId))
    throw new Error('DingTalk channel requires a clientId.');
  if (!isValidManagedCredential(clientSecret))
    throw new Error('DingTalk channel requires a clientSecret.');
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    clientId: clientId.trim(),
    clientSecret: clientSecret.trim(),
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedDingtalkAdapter {
  readonly settings: DingtalkSettings;
  readonly policy: ManagedChannelPolicy;
  readonly capabilities: ManagedChannelCapabilities = { cards: true };
  private readonly cardTemplateId?: string;
  private readonly store: ManagedDingtalkStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedDingtalkAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedDingtalkPendingEvent,
    ManagedDingtalkOutboundSegment
  >;
  private state?: ManagedDingtalkState;
  private stream?: ManagedDingtalkStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private loggedAcceptFailure = false;
  private loggedNoReplyTarget = false;

  constructor(options: ManagedDingtalkAdapterOptions) {
    this.settings = dingtalkSettings(options.config);
    this.cardTemplateId = dingtalkCardTemplateId(options.config);
    this.policy = resolveManagedPrivatePolicy(
      'dingtalk',
      options.config,
      'DingTalk',
    );
    this.store = new ManagedDingtalkStateStore(
      options.name,
      options.cwd,
      this.settings.clientId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed DingTalk pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    if (
      options.config['cardTemplateId'] !== undefined &&
      this.cardTemplateId === undefined
    ) {
      this.log(
        'Managed DingTalk cardTemplateId is configured but unusable (not a non-empty string, or it contains CR/LF/NUL); cards are disabled and replies use the text path.',
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'DingTalk',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      formatPersistErrorWithCause: true,
      rollbackOnSettlePersistFailure: true,
      containRefusalPersistFailure: true,
      logFreshStallReset: false,
      latchRegistrationErrors: false,
      containTransientOrphanRefusal: false,
    });
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  private get registeredGeneration(): number | undefined {
    return this.driver.registeredGeneration;
  }

  private set registeredGeneration(value: number | undefined) {
    this.driver.registeredGeneration = value;
  }

  private get instanceStalled(): boolean {
    return this.driver.instanceStalled;
  }

  private set instanceStalled(value: boolean) {
    this.driver.instanceStalled = value;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed DingTalk adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        this.ownershipLost = true;
        this.log(
          'Managed DingTalk state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'DingTalk state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      const legacy = this.store.strandedLegacyLedger();
      if (legacy) {
        const pendingLabel = legacy.readable ? legacy.pending : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read, so any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0)
            consequence +=
              ' Its staged-but-unadmitted claims were acked to the provider and are lost.';
          if (legacy.outbound > 0)
            consequence +=
              ' Its un-receipted outbound segments were dropped, so their delivery status is unknown.';
        }
        this.log(
          `Managed DingTalk upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      this.state = loaded ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        webhooks: {},
      };
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.loggedAcceptFailure = false;
      this.loggedNoReplyTarget = false;
      this.driver.resetSessionState();
      this.stream = this.deps.createStreamClient(
        this.settings,
        (messageId, data) => this.onMessage(messageId, data),
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      await this.driver.ensureRegistered(
        'dingtalk',
        this.settings.clientId,
        this.state.generation,
      );
      await this.reportOrphanedOutbound();
      if (!this.running || this.ownershipLost)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      if (legacy) {
        const archived = this.store.archiveStrandedLegacy();
        if (archived) {
          this.log(
            `Managed DingTalk archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        }
      }
      if (this.pollLoop) {
        this.loop = this.driver.runPollLoop({
          tick: () => this.tick(),
          getIntervalMs: () => this.settings.pollInterval,
          signal: this.abort.signal,
          onFinally: () => this.stop(),
        });
      }
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'dingtalk',
      this.settings.clientId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  private onMessage(messageId: string, data: string): boolean {
    if (!this.running || this.ownershipLost) return false;
    if (
      this.instanceStalled ||
      this.registeredGeneration === 0 ||
      (this.state?.pending.length ?? 0) >= MANAGED_DINGTALK_PENDING_LIMIT
    ) {
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          `Managed DingTalk has no durable claim slot; message ${messageId} is left unacked for redelivery.`,
        );
      }
      return false;
    }
    try {
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.loggedAcceptFailure = false;
        this.loggedNoReplyTarget = false;
      }
      return true;
    } catch (error) {
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed DingTalk could not durably accept message ${messageId}: ${managedPersistErrorText(error)}; it is left unacked for redelivery.`,
        );
      }
      return false;
    }
  }

  private stageInbound(item: InboxItem): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(
        `Managed DingTalk message ${item.messageId} is not JSON; skipped.`,
      );
      return false;
    }
    const conversationId = extractDingtalkString(parsed['conversationId']);
    const sessionWebhook = extractDingtalkString(parsed['sessionWebhook']);
    const senderId =
      extractDingtalkString(parsed['senderStaffId']) ??
      extractDingtalkString(parsed['senderId']) ??
      '';
    const msgId = extractDingtalkString(parsed['msgId']) ?? item.messageId;
    const conversationType = extractDingtalkString(parsed['conversationType']);
    const rawText = extractDingtalkTextContent(parsed);
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `dingtalk:${msgId}`;
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      this.persist();
    };
    if (conversationType === '2') {
      this.log(
        `Managed DingTalk group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!conversationId || !senderId || !text) {
      const msgtype = extractDingtalkString(parsed['msgtype']);
      const missing = [
        !conversationId ? 'conversationId' : undefined,
        !senderId ? 'senderId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        msgtype &&
        msgtype !== 'text'
          ? `is not a text frame (msgtype ${msgtype})`
          : `is missing ${missing.join(', ')}`;
      this.log(
        `Managed DingTalk message ${item.messageId} ${reason}; skipped.`,
      );
      skip();
      return false;
    }
    if (!isManagedSenderAllowed(this.policy, senderId)) {
      this.log(
        `Managed DingTalk sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
    if (sessionWebhook) {
      this.touchWebhook(conversationId, sessionWebhook);
    }
    const cached = this.cachedWebhook(conversationId);
    if (cached === undefined) {
      if (!this.loggedNoReplyTarget) {
        this.loggedNoReplyTarget = true;
        this.log(
          `Managed DingTalk message ${item.messageId} has no sessionWebhook and none cached for conversation ${conversationId}; skipped.`,
        );
      }
      skip();
      return false;
    }
    if (!sessionWebhook) {
      this.touchWebhook(conversationId, cached);
    }
    if (
      state.recent.includes(eventId) ||
      state.pending.some((entry) => entry.eventId === eventId)
    ) {
      return false;
    }
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: conversationId,
        threadId: conversationId,
      },
      senderId,
      chatId: conversationId,
      threadId: conversationId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        conversationId,
        sessionWebhook: sessionWebhook ?? cached,
        senderId,
        robotCode: this.settings.clientId,
      } satisfies DingtalkReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_DINGTALK_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  private async pullOutbox(): Promise<void> {
    const state = this.state;
    if (!state) return;
    await this.driver.pullOutbox<
      ResolvedDingtalkTarget,
      {
        readonly messageId: string;
        readonly card: CardDecision;
        readonly rollback: () => void;
      }
    >(state, {
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<DingtalkReplyContext> | null;
        const conversationId = context?.conversationId;
        const webhook =
          (conversationId ? this.cachedWebhook(conversationId) : undefined) ??
          context?.sessionWebhook;
        const senderId = context?.senderId ?? '';
        if (
          !conversationId ||
          !webhook ||
          !isManagedSenderAllowed(this.policy, senderId)
        ) {
          return { ok: false };
        }
        return {
          ok: true,
          target: { conversationId, webhook, senderId },
        };
      },
      onDeliveryRejected: (delivery) => {
        this.pruneCardProgress(delivery.deliveryId);
        try {
          this.persist();
        } catch (error) {
          this.log(
            `Managed DingTalk could not persist the card prune for ${delivery.deliveryId}: ${managedPersistErrorText(error)}.`,
          );
        }
      },
      prepareSegment: (delivery, segment) => {
        const card = this.cardDecision(delivery.deliveryId, segment);
        const messageId =
          card.render === 'card' ? card.outTrackId : randomUUID();
        const previousCards = state.cards && { ...state.cards };
        if (card.render === 'card') {
          this.touchCardProgress(delivery.deliveryId, {
            outTrackId: card.outTrackId,
            body: card.body,
            mode: 'card',
          });
        } else if (card.fallback) {
          this.touchCardProgress(delivery.deliveryId, {
            ...card.fallback,
            body: '',
            mode: 'text',
          });
        }
        return {
          messageId,
          card,
          rollback: () => {
            state.cards = previousCards;
          },
        };
      },
      sendSegment: async (delivery, segment, target, prepared) => {
        const { card, messageId } = prepared;
        try {
          if (card.render === 'card') {
            await this.deps.sendCardSegment!({
              outTrackId: card.outTrackId,
              templateId: this.cardTemplateId!,
              target: { chatId: target.senderId, isGroup: false },
              body: card.body,
              create: card.create,
            });
          } else {
            await this.deps.sendWebhook(target.webhook, segment.text);
          }
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: messageId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          const definitive = (error as DingtalkWebhookFailure).definitive;
          if (
            card.render === 'text' &&
            definitive &&
            this.cachedWebhook(target.conversationId) === target.webhook
          ) {
            delete state.webhooks[target.conversationId];
            this.log(
              `Managed DingTalk evicted the cached webhook for conversation ${target.conversationId} after a definitive send refusal; the next frame must commit a fresh webhook.`,
            );
          }
          if (card.render === 'card' && definitive) {
            this.log(
              `Managed DingTalk card send for ${delivery.deliveryId} was definitively refused; the delivery is rejected.`,
            );
          }
          return definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
        }
      },
      onSegmentOutcome: (delivery, _segment, outcome) => {
        if (outcome.outcome !== 'accepted') {
          this.pruneCardProgress(delivery.deliveryId);
        }
      },
      onSegmentReported: (delivery, _segment, outcome, settled) => {
        if (
          outcome.outcome === 'accepted' &&
          managedSettledDeliveryState(settled) === 'delivered'
        ) {
          this.pruneCardProgress(delivery.deliveryId);
        }
      },
    });
  }

  private async reportOrphanedOutbound(): Promise<void> {
    await this.driver.reportOrphanedOutbound(
      this.state,
      (entry, replay, settled, dropped) => {
        if (
          dropped ||
          replay.outcome !== 'accepted' ||
          managedSettledDeliveryState(settled) === 'delivered'
        ) {
          this.pruneCardProgress(entry.deliveryId);
        }
      },
    );
  }

  private cachedWebhook(conversationId: string): string | undefined {
    const webhooks = this.state!.webhooks;
    return Object.hasOwn(webhooks, conversationId)
      ? webhooks[conversationId]
      : undefined;
  }

  private touchWebhook(conversationId: string, value: string): void {
    const state = this.state!;
    delete state.webhooks[conversationId];
    Object.defineProperty(state.webhooks, conversationId, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(state.webhooks);
    if (keys.length > WEBHOOK_LIMIT) delete state.webhooks[keys[0]!];
    this.persist();
  }

  private cardDecision(
    deliveryId: string,
    segment: { ordinal: number; text: string },
  ): CardDecision {
    if (
      !this.capabilities.cards ||
      !this.cardTemplateId ||
      !this.deps.sendCardSegment
    ) {
      return { render: 'text' };
    }
    const progress = this.cardProgress(deliveryId);
    if (progress?.mode === 'text') return { render: 'text' };
    if (segment.ordinal === 0) {
      if (segment.text.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: managedCardOutTrackId(deliveryId),
        body: segment.text,
        create: !progress,
      };
    }
    if (progress?.mode === 'card') {
      const body = progress.body + segment.text;
      if (body.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: progress.outTrackId,
        body,
        create: false,
      };
    }
    return { render: 'text' };
  }

  private cardProgress(
    deliveryId: string,
  ): ManagedDingtalkCardProgress | undefined {
    const cards = this.state!.cards;
    return cards && Object.hasOwn(cards, deliveryId)
      ? cards[deliveryId]
      : undefined;
  }

  private touchCardProgress(
    deliveryId: string,
    progress: ManagedDingtalkCardProgress,
  ): void {
    const state = this.state!;
    const cards = state.cards ?? {};
    delete cards[deliveryId];
    Object.defineProperty(cards, deliveryId, {
      value: progress,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(cards);
    if (keys.length > MANAGED_CARD_PROGRESS_LIMIT) delete cards[keys[0]!];
    state.cards = cards;
  }

  private pruneCardProgress(deliveryId: string): void {
    const cards = this.state!.cards;
    if (cards && Object.hasOwn(cards, deliveryId)) {
      delete cards[deliveryId];
      if (Object.keys(cards).length === 0) this.state!.cards = undefined;
    }
  }

  private persist(): void {
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  private stop(): void {
    this.running = false;
    this.abort?.abort();
    try {
      this.stream?.disconnect();
    } catch {
      // The stream may already be closed; stopping is best-effort.
    }
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
