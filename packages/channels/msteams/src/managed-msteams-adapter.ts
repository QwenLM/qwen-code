/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  isManagedSenderAllowed,
  isValidManagedCredential,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  managedPersistErrorText,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
} from '@qwen-code/channel-base';
import {
  MANAGED_TEAMS_PENDING_LIMIT,
  ManagedTeamsStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  ManagedTeamsOutboundSegment,
  ManagedTeamsPendingEvent,
  ManagedTeamsState,
} from './managed-state.js';
import {
  isValidTeamsReplyContext,
  splitTeamsText,
  TEAMS_MAX_WEBHOOK_BYTES,
  TeamsDeliveryError,
  teamsInboundToManagedEvent,
  validateTeamsTargetSnapshot,
} from './msteams-protocol.js';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsTarget,
} from './types.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed Microsoft Teams adapter built on the shared ManagedLedgerStore +
// ManagedChannelDriver foundation: it never drives a model. An authenticated
// Teams Activity becomes one platform event admitted by the control plane, and
// each claimed reply segment goes out through the Teams connector with an
// explicit accepted/rejected/unknown receipt. Every claim persists before its
// side effect so a restart replays the same event or reports the same segment
// unknown — never a second input, never a second send.

export type TeamsManagedGroupPolicy = 'disabled' | 'open' | 'allowlist';

export interface TeamsSettings {
  appId: string;
  appPassword: string;
  tenantId: string;
  webhookPort: number;
  webhookPath: string;
  groupPolicy: TeamsManagedGroupPolicy;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

export interface TeamsMessenger {
  sendMessage(target: TeamsTarget, text: string): Promise<string>;
}

export interface ManagedTeamsAdapterDeps {
  readonly createIngress: (
    name: string,
    credentials: TeamsCredentials,
    acceptInbound: (event: TeamsInboundEvent) => Promise<void>,
    config?: Readonly<Record<string, unknown>>,
  ) => TeamsIngress;
  readonly createMessenger: (credentials: TeamsCredentials) => TeamsMessenger;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedTeamsAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly rawConfig?: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedTeamsAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

interface TeamsGroupConfig {
  senders?: unknown;
  allowedUsers?: unknown;
}

function asTeamsGroupConfig(
  value: unknown,
): TeamsGroupConfig | undefined | null {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as TeamsGroupConfig;
  }
  return null;
}

function isValidTeamsWebhookPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.includes('?')
  ) {
    return false;
  }
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || /\s/.test(char)) return false;
  }
  return true;
}

function isValidTeamsCredential(value: unknown): value is string {
  if (!isValidManagedCredential(value)) return false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function resolveTeamsGroupPolicy(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): TeamsManagedGroupPolicy {
  const rawValue = rawConfig?.['groupPolicy'];
  const configValue = config['groupPolicy'];
  if (rawValue === 'pairing' || configValue === 'pairing') {
    throw new Error(
      'The managed Microsoft Teams path does not support groupPolicy "pairing"; use "disabled", "open", or "allowlist".',
    );
  }
  if (
    configValue !== undefined &&
    configValue !== 'disabled' &&
    configValue !== 'open' &&
    configValue !== 'allowlist'
  ) {
    throw new Error(
      'Microsoft Teams channel groupPolicy must be one of: disabled, allowlist, pairing, open.',
    );
  }
  const value = rawConfig !== undefined ? rawValue : configValue;
  if (value === undefined || value === 'disabled') return 'disabled';
  if (value === 'open' || value === 'allowlist') return value;
  throw new Error(
    'Microsoft Teams channel groupPolicy must be one of: disabled, allowlist, pairing, open.',
  );
}

export function msteamsSettings(
  config: Readonly<Record<string, unknown>>,
  rawConfig?: Readonly<Record<string, unknown>>,
): TeamsSettings {
  const appId = config['appId'];
  const appPassword = config['appPassword'];
  const tenantId = config['tenantId'];
  if (!isValidTeamsCredential(appId))
    throw new Error('Microsoft Teams channel requires an appId.');
  if (!isValidTeamsCredential(appPassword))
    throw new Error('Microsoft Teams channel requires an appPassword.');
  if (!isValidTeamsCredential(tenantId))
    throw new Error('Microsoft Teams channel requires a tenantId.');
  const rawPort = config['webhookPort'];
  const webhookPort =
    rawPort === undefined || rawPort === null ? 3978 : rawPort;
  if (
    !Number.isInteger(webhookPort) ||
    (webhookPort as number) < 1 ||
    (webhookPort as number) > 65535
  ) {
    throw new Error(
      'Microsoft Teams channel requires webhookPort to be an integer between 1 and 65535.',
    );
  }
  const rawPath = config['webhookPath'];
  const webhookPath =
    rawPath === undefined || rawPath === null ? '/api/messages' : rawPath;
  if (!isValidTeamsWebhookPath(webhookPath)) {
    throw new Error(
      'Microsoft Teams channel requires webhookPath to start with "/" and contain no query, whitespace, or control characters.',
    );
  }
  const groupPolicy = resolveTeamsGroupPolicy(config, rawConfig);
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    appId: appId.trim(),
    appPassword: appPassword.trim(),
    tenantId: tenantId.trim(),
    webhookPort: webhookPort as number,
    webhookPath,
    groupPolicy,
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedTeamsAdapter {
  readonly settings: TeamsSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly name: string;
  private readonly config: Readonly<Record<string, unknown>>;
  private readonly credentials: TeamsCredentials;
  private readonly groups: Record<string, TeamsGroupConfig | undefined>;
  private readonly groupsMalformed: boolean;
  private readonly store: ManagedTeamsStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedTeamsAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedTeamsPendingEvent,
    ManagedTeamsOutboundSegment
  >;
  private state?: ManagedTeamsState;
  private ingress?: TeamsIngress;
  private messenger?: TeamsMessenger;
  private server?: Server;
  private closingServer?: Promise<void>;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedPendingFull = false;
  private loggedAcceptFailure = false;

  constructor(options: ManagedTeamsAdapterOptions) {
    this.settings = msteamsSettings(options.config, options.rawConfig);
    const rawPrivatePolicy = options.rawConfig?.['privatePolicy'];
    this.policy = resolveManagedPrivatePolicy(
      'msteams',
      rawPrivatePolicy !== undefined
        ? { ...options.config, privatePolicy: rawPrivatePolicy }
        : options.config,
      'Microsoft Teams',
    );
    this.name = options.name;
    this.config = options.config;
    this.credentials = {
      appId: this.settings.appId,
      appPassword: this.settings.appPassword,
      tenantId: this.settings.tenantId,
    };
    const rawGroups = options.rawConfig?.['groups'] ?? options.config['groups'];
    if (rawGroups === undefined || rawGroups === null) {
      this.groups = {};
      this.groupsMalformed = false;
    } else if (typeof rawGroups === 'object' && !Array.isArray(rawGroups)) {
      this.groups = rawGroups as Record<string, TeamsGroupConfig | undefined>;
      this.groupsMalformed = false;
    } else {
      this.groups = {};
      this.groupsMalformed = true;
    }
    this.store = new ManagedTeamsStateStore(
      options.name,
      options.cwd,
      this.settings.appId,
      this.settings.tenantId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed Microsoft Teams pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'Microsoft Teams',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      isPendingAllowed: (event) => {
        const replyContext = event.replyContext;
        if (!isValidTeamsReplyContext(replyContext)) return false;
        return (
          this.policyRejectionReason(
            replyContext.senderId,
            replyContext.isGroup,
            event.chatId,
          ) === undefined
        );
      },
      policyDropReason: 'the current sender or group policy',
      latchRegistrationErrors: true,
      containTransientOrphanRefusal: true,
    });
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  get accountId(): string {
    return `${this.settings.tenantId.toLowerCase()}:${this.settings.appId}`;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed Microsoft Teams adapter is already connected.');
    this.ownershipLost = false;
    this.closingServer = undefined;
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the file
        // the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed Microsoft Teams state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Microsoft Teams state is owned by another process; managed adapter not started.',
      );
    }
    try {
      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
      };
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedPendingFull = false;
      this.loggedAcceptFailure = false;
      this.driver.resetSessionState();
      await this.driver.ensureRegistered(
        'msteams',
        this.accountId,
        this.state.generation,
      );
      if (!this.running || this.ownershipLost)
        throw new Error(
          'Managed Microsoft Teams adapter stopped during connection.',
        );
      await this.driver.reportOrphanedOutbound(this.state);
      if (!this.running || this.ownershipLost)
        throw new Error(
          'Managed Microsoft Teams adapter stopped during connection.',
        );
      this.ingress = this.deps.createIngress(
        this.name,
        this.credentials,
        (event) => this.acceptInbound(event),
        this.config,
      );
      this.messenger = this.deps.createMessenger(this.credentials);
      await this.startListener();
      if (!this.running || this.ownershipLost)
        throw new Error(
          'Managed Microsoft Teams adapter stopped during connection.',
        );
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
      await this.stopListener();
      if (
        !this.ownershipLost &&
        this.state &&
        this.driver.registeredGeneration === this.state.generation
      ) {
        await this.controlPlane.disconnect().catch(() => undefined);
      }
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.stopListener();
    await this.loop;
    // A lock-compromised adapter no longer owns the shared channel row:
    // disconnecting it would deregister the new owner.
    if (!this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. */
  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'msteams',
      this.accountId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.driver.pullOutbox<TeamsTarget, { readonly messageId: string }>(
      this.state,
      {
        resolveTarget: (delivery) => {
          const context = delivery.replyContext;
          if (!validateTeamsTargetSnapshot(this.credentials, context)) {
            return { ok: false };
          }
          if (
            this.policyRejectionReason(
              context.senderId,
              context.isGroup,
              context.target.chatId,
            )
          ) {
            return { ok: false };
          }
          return { ok: true, target: context.target };
        },
        prepareSegment: () => ({ messageId: randomUUID() }),
        sendSegment: async (_delivery, segment, target) => {
          if (!segment.text.trim()) return { outcome: 'rejected' };
          let chunks: string[];
          try {
            chunks = splitTeamsText(segment.text);
          } catch (error) {
            if (
              error instanceof TeamsDeliveryError &&
              error.state === 'known_failed'
            ) {
              return { outcome: 'rejected' };
            }
            return { outcome: 'unknown' };
          }
          if (chunks.length === 0) return { outcome: 'rejected' };
          const messenger = this.messenger;
          if (!messenger) return { outcome: 'unknown' };
          let lastReceiptId = '';
          let sentChunks = 0;
          try {
            for (const chunk of chunks) {
              if (!this.running || this.ownershipLost) {
                return { outcome: 'unknown' };
              }
              const receiptId = await messenger.sendMessage(target, chunk);
              sentChunks += 1;
              if (typeof receiptId !== 'string' || !receiptId) {
                throw new Error(
                  'Microsoft Teams did not return a message receipt.',
                );
              }
              lastReceiptId = receiptId;
            }
          } catch {
            // The Microsoft SDK cannot reliably distinguish a permanent
            // rejection from a transient failure, so every send failure —
            // including the first chunk — stays unknown. Only local
            // pre-validation (blank text, oversized reply, invalid target) is
            // a definitive rejected.
            return { outcome: 'unknown' };
          }
          if (this.ownershipLost) {
            return { outcome: 'unknown' };
          }
          if (sentChunks === 0 || sentChunks !== chunks.length) {
            return { outcome: 'unknown' };
          }
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: lastReceiptId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        },
      },
    );
  }

  private policyRejectionReason(
    senderId: string,
    isGroup: boolean,
    chatId: string,
  ): string | undefined {
    if (isGroup) {
      if (this.settings.groupPolicy === 'disabled') {
        return 'group messages are disabled by groupPolicy';
      }
      if (this.groupsMalformed) {
        return 'the group configuration is malformed';
      }
      if (
        this.settings.groupPolicy === 'allowlist' &&
        !Object.hasOwn(this.groups, chatId)
      ) {
        return 'the group is not in the configured groups allowlist';
      }
      const groupConfig = Object.hasOwn(this.groups, chatId)
        ? asTeamsGroupConfig(this.groups[chatId])
        : undefined;
      const defaultConfig = Object.hasOwn(this.groups, '*')
        ? asTeamsGroupConfig(this.groups['*'])
        : undefined;
      if (groupConfig === null || defaultConfig === null) {
        return 'the group configuration is malformed';
      }
      const senders = groupConfig?.senders ?? defaultConfig?.senders ?? 'open';
      if (senders !== 'open') {
        if (senders !== 'allowlist') {
          return 'the group sender policy is not supported';
        }
        const configured =
          groupConfig?.allowedUsers !== undefined
            ? groupConfig.allowedUsers
            : defaultConfig?.allowedUsers !== undefined
              ? defaultConfig.allowedUsers
              : [];
        if (!Array.isArray(configured)) {
          return 'the group configuration is malformed';
        }
        const allowed = configured.filter(
          (entry): entry is string => typeof entry === 'string',
        );
        if (!allowed.includes(senderId)) {
          return 'the sender is not in the group allowedUsers';
        }
      }
      // Legacy applies privatePolicy/allowedUsers only to personal messages;
      // group traffic is governed solely by groupPolicy and groups.
      return undefined;
    }
    if (!isManagedSenderAllowed(this.policy, senderId)) {
      return 'the sender is not allowed by the channel sender policy';
    }
    return undefined;
  }

  // The authenticated ingress awaits this before acknowledging the webhook, so
  // acceptance is durable staging on disk before returning. A full claim table
  // or a save failure rejects with 503 so Teams retries instead of silently
  // losing the message.
  private async acceptInbound(event: TeamsInboundEvent): Promise<void> {
    if (!this.running || this.ownershipLost) {
      throw new Error('Managed Microsoft Teams adapter is stopped.');
    }
    const state = this.state;
    if (!state) {
      throw new Error('Managed Microsoft Teams adapter is not connected.');
    }
    const eventId = `msteams:${event.eventId}`;
    if (
      state.recent.includes(eventId) ||
      state.pending.some((entry) => entry.eventId === eventId)
    ) {
      return;
    }
    const rejection = this.policyRejectionReason(
      event.envelope.senderId,
      event.envelope.isGroup,
      event.envelope.chatId,
    );
    if (rejection) {
      this.log(
        `Managed Microsoft Teams event ${eventId} is skipped: ${rejection}.`,
      );
      this.recordRecent(state, eventId);
      return;
    }
    if (state.pending.length >= MANAGED_TEAMS_PENDING_LIMIT) {
      if (!this.loggedPendingFull) {
        this.loggedPendingFull = true;
        this.log(
          `Managed Microsoft Teams pending claim table is full (${MANAGED_TEAMS_PENDING_LIMIT}); inbound events are refused until pending events are admitted.`,
        );
      }
      throw new Error('Microsoft Teams pending claim table is full.');
    }
    const managedEvent = teamsInboundToManagedEvent(
      this.name,
      event,
      state.generation,
    );
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event: managedEvent }];
    try {
      this.persist();
    } catch (error) {
      // Roll back on save failure so dedupe does not drop a later retry of an
      // event that was never durably accepted.
      state.pending = previousPending;
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed Microsoft Teams could not durably accept event ${eventId}: ${managedPersistErrorText(error)}; the webhook was not acknowledged.`,
        );
      }
      throw error;
    }
    this.loggedPendingFull = false;
    this.loggedAcceptFailure = false;
  }

  private recordRecent(state: ManagedTeamsState, eventId: string): void {
    state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
    try {
      this.persist();
    } catch (error) {
      this.log(
        `Managed Microsoft Teams could not record skipped event ${eventId}: ${managedPersistErrorText(error)}; nothing was lost.`,
      );
    }
  }

  private async startListener(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response);
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.settings.webhookPort, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = undefined;
      try {
        server.close();
      } catch {
        // The server never started listening; nothing to close.
      }
      throw error;
    }
  }

  private stopListener(): Promise<void> {
    const server = this.server;
    if (!server) return this.closingServer ?? Promise.resolve();
    this.server = undefined;
    const closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    this.closingServer = closing;
    return closing;
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.method !== 'POST' ||
      request.url?.split('?')[0] !== this.settings.webhookPath
    ) {
      response.writeHead(404).end();
      return;
    }
    try {
      let length = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length > TEAMS_MAX_WEBHOOK_BYTES) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(buffer);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        response.writeHead(400).end();
        return;
      }
      const ingress = this.ingress;
      if (!ingress) {
        response.writeHead(503).end();
        return;
      }
      const result = await ingress.handleWebhook({
        headers: request.headers,
        body: body as Record<string, unknown>,
      });
      response.writeHead(result.status, result.headers);
      response.end(
        result.body === undefined ? undefined : JSON.stringify(result.body),
      );
    } catch {
      if (!response.headersSent) response.writeHead(503);
      response.end();
    }
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  private stop(): void {
    this.running = false;
    this.abort?.abort();
    void this.stopListener();
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
