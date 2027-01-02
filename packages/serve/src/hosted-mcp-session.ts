/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FunctionDeclaration } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  managedSessionJsonDigest,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { PublicChildMcpGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { ExtensionRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import {
  parseMcpConfiguration,
  parseMcpOperation,
  type McpConfiguration,
  type McpOperation,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import {
  MANAGED_MCP_TOOL,
  type ManagedMcpCatalog,
  type ManagedMcpControl,
  type ManagedMcpInvoke,
  type ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  fencedMountHandback,
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBrokerOptions,
  isRuntimeTerminated,
} from './hosted-workspace-broker.js';
import { waitForTurn } from './hosted-turn-wait.js';

export const HOSTED_MCP_PROFILE = 'hosted-workspace-mcp/1';
const RUNTIME_TERMINATED = 'managed_mcp_runtime_terminated';

export {
  parseHostedMcpServers,
  type HostedMcpServerPin,
} from './hosted-mcp-definitions.js';
import { type HostedMcpServerPin } from './hosted-mcp-definitions.js';
import type {
  HostedMcpSettings,
  HostedMcpSelection,
  HostedMcpCommandStatus,
} from './hosted-mcp-settings.js';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const DURABLE_MCP_OWNER_PREFIX = 'mcp-';

/**
 * The MCP owner named after the durable configuration ids. Every load of the
 * same records recomputes it, so a terminal release tombstones the id the next
 * load must re-acquire. One builder for the producer, beside the predicate
 * that recognises it.
 */
export function hostedDurableMcpOwnerId(
  sessionKey: ManagedSessionKey,
  configurationIdsDigest: string | undefined,
): string {
  return `${DURABLE_MCP_OWNER_PREFIX}${digest([sessionKey, configurationIdsDigest])}`;
}

/**
 * Recognises an id built by `hostedDurableMcpOwnerId`. Only trustworthy for
 * ids the Harness constructed, never for a client-chosen input id.
 */
export function isHostedDurableMcpOwner(runtimeSessionId: string): boolean {
  return runtimeSessionId.startsWith(DURABLE_MCP_OWNER_PREFIX);
}

export class HostedMcpRecoveryRequiredError extends Error {
  constructor() {
    super('MCP requires reconciliation of its original operation.');
  }
}

export class HostedMcpConflictError extends Error {}

export class HostedMcpConnectionQuotaError extends Error {
  constructor() {
    super('managed_mcp_connection_quota');
  }
}

type ResourceRequest = Exclude<
  ManagedMcpInvoke['request'],
  { kind: 'tool_call' }
>;

export class HostedMcpSession {
  readonly broker: HostedWorkspaceBroker;
  private ready?: Promise<void>;
  private initializing = false;
  private refreshing = 0;
  private readonly configuring = new Set<string>();
  private acquired = false;
  private ownerReady = false;
  private settings?: HostedMcpSettings;

  /**
   * Whether this Session's MCP owner currently holds the Workspace
   * mount — the tool turn must not mistake that hold for its own
   * acquisition-free state when a foreground child would need the mount.
   */
  get mountHeld(): boolean {
    return this.acquired;
  }

  /**
   * The recovery-blocked turn's handback of this Session-scoped mount
   * (#13800), under the claim of the acquire that holds it now. Only MCP
   * work proven settled lets it go — the Broker cannot see an MCP
   * operation, nor a Hook run that shares this owner (`hookWorkUnproven`)
   * — and its next acquire claims the mount again (a lookup that finds it
   * gone re-acquires). The owner stays booked as acquired, so the close
   * still runs the full release.
   */
  mountHandback(
    hookWorkUnproven: () => boolean,
  ): (() => Promise<void>) | undefined {
    const claim = this.broker.mountClaim();
    if (claim === undefined) return undefined;
    return async () => {
      if (
        this.initializing ||
        this.refreshing > 0 ||
        this.configuring.size > 0 ||
        this.recoveryBlocked ||
        hookWorkUnproven()
      )
        throw new Error('MCP work on the Workspace mount is unproven.');
      await this.broker.releaseMount(claim);
    };
  }

  private grantsRenewed = false;
  private readonly revalidating = new Set<string>();
  private readonly bindings = new Map<
    string,
    { configuration: McpConfiguration; catalog: ManagedMcpCatalog }
  >();
  private readonly catalogs = new Map<
    string,
    { configuration: McpConfiguration; catalog: ManagedMcpCatalog }
  >();
  private readonly inputSchemaDigests = new WeakMap<object, string>();
  private extensionServers?: readonly HostedMcpServerPin[];

  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly session: ManagedSession,
    private readonly admissionServers: readonly HostedMcpServerPin[],
    settings?: HostedMcpSettings,
    sharedBroker?: HostedWorkspaceBroker,
    extensionView = false,
  ) {
    this.settings = settings;
    if (extensionView) this.extensionServers = admissionServers;
    const configurations = this.configurations();
    const owners = new Set(
      configurations
        .filter((entry) => entry.releaseState !== 'released')
        .map((entry) => entry.runtimeSessionId),
    );
    if (owners.size > 1) throw new HostedMcpRecoveryRequiredError();
    const hookOwner =
      settings && !owners.size
        ? session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter((entry) => entry.run.runtime !== null)
            .map((entry) => parseHookExecution(entry.record).runtimeSessionId)
            .at(-1)
        : undefined;
    this.acquired = owners.size > 0 || sharedBroker?.acquired === true;
    const previous = configurations.length
      ? digest(
          configurations.map((entry) => entry.configurationId).sort(),
        ).slice(0, 32)
      : undefined;
    this.broker =
      sharedBroker ??
      new HostedWorkspaceBroker(
        options,
        session.authority.sessionHeader.sessionKey,
        owners.values().next().value ??
          hookOwner ??
          hostedDurableMcpOwnerId(
            session.authority.sessionHeader.sessionKey,
            previous,
          ),
      );
    this.broker.beforeRequest ??= () =>
      this.session.authority.sendHeldCommits();
  }

  private get canBatchCommits(): boolean {
    return !this.options.lifecycleAuthority?.();
  }

  /**
   * A non-terminal discard (the extension-drain drop and the owner-moved swap)
   * releases the instance but leaves its rows 'drained' under the old owner:
   * releasing them at discard time could strand an apply that later fails and
   * leaves the durable active naming the previous revision (R14-1). Once a newer
   * bundle is durably active, though, those superseded rows would make the
   * reload's constructor see owners.size>1 over non-released rows and throw
   * (R15-3). At cold load, advance every drained row whose owner is NOT the
   * active bundle's owner to released. The active owner's own drained rows are
   * left untouched for the reload to re-initialize (R15-1), so a failed apply
   * (old owner still active) is never stranded.
   */
  static async releaseSupersededDrained(
    session: ManagedSession,
    activeOwnerId: string,
  ): Promise<void> {
    for (const entry of session.authority.extensionRecordsInDomain(
      'mcp_configuration',
    )) {
      const configuration = parseMcpConfiguration(entry.record);
      if (
        configuration.releaseState !== 'drained' ||
        configuration.runtimeSessionId === activeOwnerId
      )
        continue;
      const released = { ...configuration, releaseState: 'released' as const };
      await session.authority.commitExtensionRecord(
        {
          operation: 'commitMcpRecord',
          commandId: `${configuration.configurationId}:${entry.revision + 1}`,
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: digest(released),
        },
        { domain: 'mcp_configuration', record: released },
        { class: 'trusted_entry' },
      );
    }
  }

  get servers(): readonly HostedMcpServerPin[] {
    if (this.extensionServers) return this.extensionServers;
    return [
      ...new Map(
        [...this.admissionServers, ...(this.settings?.servers ?? [])].map(
          (pin) => [pin.serverId, pin],
        ),
      ).values(),
    ];
  }

  get selectedServers(): readonly HostedMcpSelection[] {
    if (this.extensionServers)
      return this.extensionServers.map((pin) => ({
        ...pin,
        state: 'enabled' as const,
      }));
    return (
      this.settings?.servers ??
      this.admissionServers.map((pin) => ({
        ...pin,
        state: 'enabled' as const,
      }))
    );
  }

  get managementRevision(): number {
    return this.settings?.revision ?? 0;
  }

  private enabled(serverId: string): boolean {
    return this.selectedServers.some(
      (pin) => pin.serverId === serverId && pin.state === 'enabled',
    );
  }

  managementStatus(settings: HostedMcpSettings): HostedMcpCommandStatus {
    const { command } = settings;
    const configurations = this.configurations().filter(
      (entry) => entry.serverId === command.serverId,
    );
    let state: HostedMcpCommandStatus['state'] = 'pending';
    if (
      settings.servers.find((pin) => pin.serverId === command.serverId)
        ?.state !== 'enabled'
    ) {
      const beforeIntent = configurations.filter((entry) => {
        const openedBy = this.session.authority.extensionRecord(
          'mcp_configuration',
          entry.configurationId,
        )!.operationId;
        const event = this.session.authority
          .eventsInSequenceRange(1, this.session.authority.committedSequence)
          .find(
            (event) =>
              event.kind === 'domain.committed' &&
              event.payload['domain'] === 'mcp_configuration' &&
              event.payload['operationId'] === openedBy,
          );
        if (!event) throw new HostedMcpRecoveryRequiredError();
        return event.sequence < settings.sequence;
      });
      if (
        beforeIntent.every((entry) =>
          ['drained', 'released'].includes(entry.releaseState),
        )
      )
        state = 'settled';
      else if (
        beforeIntent.some(
          (entry) =>
            entry.releaseState === 'releasing' ||
            !['settled', 'failed', 'cancelled'].includes(entry.run.state),
        )
      )
        state = 'recovery_required';
    } else {
      const configuration = configurations.find(
        (entry) => entry.configurationId === command.operationId,
      );
      if (
        configuration?.run.state === 'failed' ||
        configuration?.run.state === 'cancelled'
      )
        state = 'failed';
      else if (configuration?.run.state === 'settled') state = 'settled';
      else if (
        configuration ||
        configurations.some((entry) => entry.releaseState === 'releasing')
      )
        state = 'recovery_required';
    }
    return {
      operationId: command.operationId,
      action: command.action,
      serverId: command.serverId,
      revision: settings.revision,
      state,
      ...(state === 'failed'
        ? { error: { code: 'managed_mcp_configuration_failed' } }
        : {}),
    };
  }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.configuring.size)
      throw new HostedMcpConflictError('MCP configuration is in progress.');
    this.ready ??= (
      this.extensionServers
        ? this.installExtensionServers(
            this.extensionServers,
            `extension-load-${digest(this.extensionServers).slice(0, 24)}`,
            signal,
          )
        : this.initialize(signal)
    ).catch((cause: unknown) => {
      this.ready = undefined;
      throw cause;
    });
    await waitForTurn(this.ready, signal);
  }

  async drainForExtensionConfiguration(
    servers: readonly HostedMcpServerPin[],
    forceServerId?: string,
  ): Promise<void> {
    await this.reconcileEffects();
    const changed = this.configurations().filter(
      (entry) =>
        entry.releaseState !== 'released' &&
        (entry.serverId === forceServerId ||
          !servers.some(
            (pin) =>
              pin.serverId === entry.serverId &&
              pin.serverRevision === entry.serverRevision &&
              pin.definitionDigest === entry.run.definition?.definitionDigest,
          )),
    );
    await this.drainConfigurations(changed);
    for (const entry of changed) {
      const latest = this.configurations().find(
        (value) => value.configurationId === entry.configurationId,
      )!;
      if (latest.releaseState !== 'released')
        await this.commitConfiguration({ ...latest, releaseState: 'released' });
      this.catalogs.delete(entry.serverId);
      for (const [key, binding] of this.bindings)
        if (binding.configuration.serverId === entry.serverId)
          this.bindings.delete(key);
    }
    this.extensionServers = servers;
    this.settings = undefined;
  }

  async enableExtensionConfiguration(
    servers: readonly HostedMcpServerPin[],
    operationId: string,
  ): Promise<void> {
    this.extensionServers = servers;
    this.settings = undefined;
    await this.installExtensionServers(servers, operationId);
    this.ready = Promise.resolve();
  }

  private async installExtensionServers(
    servers: readonly HostedMcpServerPin[],
    operationId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const pin of servers) {
      const matching = this.configurations()
        .filter(
          (entry) =>
            entry.serverId === pin.serverId &&
            entry.serverRevision === pin.serverRevision &&
            entry.run.definition?.definitionDigest === pin.definitionDigest &&
            entry.releaseState === 'active' &&
            entry.run.state === 'settled',
        )
        .at(-1);
      if (matching) {
        if (
          this.catalogs.get(pin.serverId)?.configuration.configurationId !==
          matching.configurationId
        )
          await this.install(pin, matching, undefined, undefined, signal);
        continue;
      }
      const id = `extension-mcp-${digest([operationId, pin.serverId]).slice(0, 48)}`;
      const previous = this.session.authority.extensionRecord(
        'mcp_configuration',
        id,
      );
      const revision = previous
        ? parseMcpConfiguration(previous.record).configRevision - 1
        : Math.max(
            0,
            ...this.configurations()
              .filter((entry) => entry.serverId === pin.serverId)
              .map((entry) => entry.configRevision),
          );
      await this.configure(id, pin, revision, signal);
    }
  }

  async refresh(signal?: AbortSignal): Promise<void> {
    this.refreshing++;
    try {
      signal?.throwIfAborted();
      await this.ensureReady(signal);
      signal?.throwIfAborted();
      await this.acquireOwner();
      for (const { configuration, catalog } of this.catalogs.values()) {
        signal?.throwIfAborted();
        if (this.configuring.has(catalog.serverId))
          throw new Error('Runtime MCP configuration is in progress.');
        const revalidate = this.revalidating.has(configuration.configurationId);
        const response = await this.dispatch(
          {
            kind: 'mcp-discover',
            sessionKey: this.key,
            operationId: randomUUID(),
            serverId: catalog.serverId,
            serverRevision: catalog.serverRevision,
            connectionGeneration: catalog.connectionGeneration,
            ...(revalidate ? { revalidate: true as const } : {}),
            grant: this.grant(
              'mcp_configuration',
              configuration.configurationId,
            ),
          },
          signal,
        );
        signal?.throwIfAborted();
        if (this.configuring.has(catalog.serverId))
          throw new Error('Runtime MCP configuration is in progress.');
        if (
          this.catalogs.get(catalog.serverId)?.configuration.configurationId !==
          configuration.configurationId
        )
          continue;
        if (response.state !== 'settled')
          throw new Error('Runtime MCP discovery failed.');
        this.revalidating.delete(configuration.configurationId);
        if (response.catalog && digest(response.catalog) === digest(catalog))
          continue;
        if (
          response.error &&
          !['managed_mcp_retiring', 'managed_mcp_binding_conflict'].includes(
            response.error.code,
          )
        )
          throw new Error('Runtime MCP discovery failed.');
        await this.configure(
          randomUUID(),
          {
            serverId: catalog.serverId,
            serverRevision: catalog.serverRevision,
            definitionDigest: catalog.definitionDigest,
          },
          Math.max(
            ...this.configurations()
              .filter((entry) => entry.serverId === catalog.serverId)
              .map((entry) => entry.configRevision),
          ),
          signal,
        );
        // Retired only after the replacement lands: a refused replacement
        // leaves the row active so the next load can try again.
        if (
          response.error?.code === 'managed_mcp_binding_conflict' ||
          (revalidate && response.error?.code === 'managed_mcp_retiring')
        )
          await this.retire(configuration.configurationId);
      }
    } finally {
      this.refreshing--;
    }
  }

  private async retire(configurationId: string): Promise<void> {
    const current = () =>
      this.configurations().find(
        (entry) => entry.configurationId === configurationId,
      )!;
    await this.drainConfigurations([current()]);
    await this.commitConfiguration({ ...current(), releaseState: 'released' });
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    this.initializing = true;
    try {
      if (
        this.settings &&
        this.managementStatus(this.settings).state !== 'settled'
      )
        throw new HostedMcpRecoveryRequiredError();
      for (const pin of this.selectedServers.filter(
        (entry) => entry.state === 'enabled',
      )) {
        signal?.throwIfAborted();
        const history = this.session.authority
          .extensionRecordsInDomain('mcp_configuration')
          .map((entry) => parseMcpConfiguration(entry.record))
          .filter((entry) => entry.serverId === pin.serverId)
          .sort((a, b) => a.configRevision - b.configRevision);
        const latest = history
          .filter((entry) => !['failed', 'cancelled'].includes(entry.run.state))
          .at(-1);
        const previous =
          latest?.releaseState === 'released' ? undefined : latest;
        const effective = latest?.run.definition;
        await this.install(
          effective
            ? {
                serverId: pin.serverId,
                serverRevision: effective.definitionRevision,
                definitionDigest: effective.definitionDigest,
              }
            : pin,
          previous,
          randomUUID(),
          (history.at(-1)?.configRevision ?? 0) + 1,
          signal,
        );
      }
    } finally {
      this.initializing = false;
    }
  }

  async configure(
    operationId: string,
    pin: HostedMcpServerPin,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.initializing || this.configuring.has(pin.serverId))
      throw new HostedMcpConflictError('MCP configuration is in progress.');
    this.configuring.add(pin.serverId);
    try {
      if (!this.servers.some((server) => server.serverId === pin.serverId))
        throw new Error('MCP server is not allowed by this Session.');
      if (
        this.settings &&
        !this.selectedServers.some(
          (server) =>
            server.state === 'enabled' &&
            server.serverId === pin.serverId &&
            server.serverRevision === pin.serverRevision &&
            server.definitionDigest === pin.definitionDigest,
        )
      )
        throw new Error('MCP server is not selected by this Session.');
      const previous = this.session.authority.extensionRecord(
        'mcp_configuration',
        operationId,
      );
      if (previous) {
        const saved = parseMcpConfiguration(previous.record);
        if (
          saved.serverId !== pin.serverId ||
          saved.serverRevision !== pin.serverRevision ||
          saved.run.definition?.definitionDigest !== pin.definitionDigest ||
          saved.configRevision !== expectedRevision + 1
        )
          throw new HostedMcpConflictError(
            'MCP configuration identity conflicts.',
          );
        await this.install(pin, saved, undefined, undefined, signal);
        return;
      }
      const currentRevision = Math.max(
        0,
        ...this.configurations()
          .filter((entry) => entry.serverId === pin.serverId)
          .map((entry) => entry.configRevision),
      );
      if (currentRevision !== expectedRevision)
        throw new HostedMcpConflictError(
          'MCP configuration revision conflicts.',
        );
      if (
        this.configurations().some(
          (entry) =>
            entry.serverId === pin.serverId &&
            !['settled', 'failed', 'cancelled'].includes(entry.run.state),
        )
      )
        throw new HostedMcpRecoveryRequiredError();
      try {
        await this.install(
          pin,
          undefined,
          operationId,
          expectedRevision + 1,
          signal,
        );
      } catch (cause) {
        this.ready = undefined;
        throw cause;
      }
    } finally {
      this.configuring.delete(pin.serverId);
    }
  }

  private async install(
    pin: HostedMcpServerPin,
    previous?: McpConfiguration,
    operationId: string = randomUUID(),
    configRevision = 1,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    let configuration: McpConfiguration;
    let operation: ManagedMcpOperationView;
    if (
      previous?.releaseState === 'drained' ||
      previous?.releaseState === 'released'
    ) {
      // A non-terminal close leaves the row 'drained', a resting state nothing
      // else consumes; the journal's one legal exit is 'released' and nothing
      // admits released->active (R15-1). So start a FRESH row under the SAME
      // runtimeSessionId rather than reopening: advance a drained predecessor to
      // released first, then reinstall. A 'released' predecessor is a prior
      // cycle's advance — the extension path resolves the deterministic id back
      // to it on the NEXT reload, so it must also reinstall fresh instead of
      // aborting (R16 fix-induced), exactly as initialize() neutralises a
      // released previous. The fresh active row keeps the owner id the reload
      // derives; only marking every row released with nothing active left would
      // strand the deterministic owner.
      if (previous.releaseState === 'drained')
        await this.commitConfiguration({
          ...previous,
          releaseState: 'released',
        });
      // Past every existing row for this server so the fresh row supersedes them
      // all (a prior cycle may have left a higher-revision random row behind).
      configRevision =
        this.configurations()
          .filter((entry) => entry.serverId === pin.serverId)
          .reduce((max, entry) => Math.max(max, entry.configRevision), 0) + 1;
      previous = undefined;
    }
    if (previous) {
      if (previous.releaseState !== 'active')
        throw new HostedMcpRecoveryRequiredError();
      configuration = previous;
    } else {
      const configurationId = operationId;
      configuration = {
        configurationId,
        runtimeSessionId: this.broker.runtimeSessionId,
        serverId: pin.serverId,
        serverRevision: pin.serverRevision,
        configRevision,
        catalogRevision: null,
        connectionGeneration: null,
        catalogRef: null,
        releaseState: 'active',
        run: this.run(configurationId, pin),
      };
      await this.commitConfiguration(configuration, false, {
        batchWithNext: this.canBatchCommits,
      });
    }
    if (configuration.run.execution === 'intent') {
      signal?.throwIfAborted();
      await this.acquireOwner();
      signal?.throwIfAborted();
      const runtime = this.broker.runtime!;
      configuration = {
        ...configuration,
        run: {
          ...configuration.run,
          state: 'running',
          execution: 'dispatch_started',
          runtime: {
            runtimeBindingId: runtime.bindingId,
            generation: runtime.generation,
          },
        },
      };
      await this.commitConfiguration(configuration);
      // A committed dispatch must reach its original Runtime even if cancellation
      // raced the journal write; cancellation stops waiting, not that dispatch.
      operation = await this.dispatch(
        {
          kind: 'mcp-configure',
          sessionKey: this.key,
          operationId: configuration.configurationId,
          serverId: pin.serverId,
          serverRevision: pin.serverRevision,
          definitionDigest: pin.definitionDigest,
          configRevision: configuration.configRevision,
          grant: this.grant('mcp_configuration', configuration.configurationId),
        },
        signal,
      );
    } else {
      if (configuration.catalogRef) {
        // lookup() reports every failure as an unknown outcome; acquiring
        // first keeps a retryable Broker refusal recognizable.
        await this.acquireOwner(true);
        this.revalidating.add(configuration.configurationId);
      }
      operation = await waitForTurn(
        this.lookup(configuration.configurationId),
        signal,
      );
      // A restarted worker forgets the connections it settled. The saved
      // catalog stands in until refresh() finds the connection gone and
      // replaces it.
      if (
        operation.state === 'outcome_unknown' &&
        configuration.run.state === 'settled' &&
        configuration.catalogRef
      )
        operation = {
          operationId: configuration.configurationId,
          state: 'settled',
          catalog: await this.savedCatalog(configuration.catalogRef),
        };
    }
    const concluded = ['settled', 'failed', 'cancelled'].includes(
      configuration.run.state,
    );
    if (operation.state !== 'settled') {
      if (
        !concluded &&
        !(
          configuration.run.execution === 'outcome_unknown' &&
          operation.state === 'running'
        )
      )
        await this.commitConfiguration({
          ...configuration,
          run: {
            ...configuration.run,
            state:
              operation.state === 'running' ? 'waiting' : 'recovery_blocked',
            execution:
              operation.state === 'running'
                ? 'dispatch_started'
                : 'outcome_unknown',
            reason: operation.state === 'running' ? null : 'outcome_unknown',
          },
        });
      throw new HostedMcpRecoveryRequiredError();
    }
    if (operation.error || !operation.catalog) {
      if (!concluded)
        await this.commitConfiguration({
          ...configuration,
          run: {
            ...configuration.run,
            state: 'failed',
            execution: 'settled',
            reason: null,
          },
        });
      if (operation.error?.code === 'managed_mcp_connection_quota')
        throw new HostedMcpConnectionQuotaError();
      throw new Error('Runtime MCP configuration failed.');
    }
    const catalog = operation.catalog;
    if (
      catalog.serverId !== pin.serverId ||
      catalog.serverRevision !== pin.serverRevision ||
      catalog.definitionDigest !== pin.definitionDigest ||
      catalog.configRevision !== configuration.configRevision
    )
      throw new HostedMcpRecoveryRequiredError();
    if (configuration.catalogRef) {
      const saved = await this.savedCatalog(configuration.catalogRef);
      if (digest(saved) !== digest(catalog))
        throw new HostedMcpRecoveryRequiredError();
    } else {
      const catalogRef = await this.publish('managed-mcp-catalog', catalog);
      configuration = {
        ...configuration,
        catalogRef,
        catalogRevision: catalog.catalogRevision,
        connectionGeneration: catalog.connectionGeneration,
        run: {
          ...configuration.run,
          state: 'settled',
          execution: 'settled',
          reason: null,
        },
      };
      await this.commitConfiguration(configuration);
    }
    if (
      (this.catalogs.get(pin.serverId)?.configuration.configRevision ?? 0) <=
      configuration.configRevision
    )
      this.catalogs.set(pin.serverId, { configuration, catalog });
    this.bindings.set(configuration.configurationId, {
      configuration,
      catalog,
    });
    // A non-terminal close drains EVERY row of the session, but only the latest
    // per server is reinstalled, so superseded siblings would linger 'drained'
    // and hold recoveryBlocked (and block mountHandback) forever (R16-1). Now
    // that the replacing active row under this owner is committed, advance the
    // remaining same-owner drained rows to released — they are already drained,
    // so no mcp-release dispatch is owed. Superseded rows under OTHER owners are
    // the discard-leak case, handled at cold load (releaseSupersededDrained).
    for (const entry of this.configurations()) {
      if (
        entry.serverId === pin.serverId &&
        entry.runtimeSessionId === this.broker.runtimeSessionId &&
        entry.releaseState === 'drained' &&
        entry.configurationId !== configuration.configurationId
      )
        await this.commitConfiguration({ ...entry, releaseState: 'released' });
    }
  }

  private async savedCatalog(
    ref: NonNullable<McpConfiguration['catalogRef']>,
  ): Promise<ManagedMcpCatalog> {
    return JSON.parse(
      (await this.session.resources.read(ref)).toString('utf8'),
    ) as ManagedMcpCatalog;
  }

  getCatalogs(): readonly ManagedMcpCatalog[] {
    return [...this.catalogs.values()]
      .filter(({ catalog }) => this.enabled(catalog.serverId))
      .map(({ catalog }) => catalog);
  }

  hasPendingOperations(): boolean {
    return this.session.authority
      .extensionRecordsInDomain('mcp_operation')
      .some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state),
      );
  }

  get hasUnsettledConfigurations(): boolean {
    return this.configurations().some(
      (entry) =>
        !['settled', 'failed', 'cancelled'].includes(entry.run.state) ||
        entry.releaseState === 'releasing',
    );
  }

  get recoveryBlocked(): boolean {
    return (
      (this.settings !== undefined &&
        this.managementStatus(this.settings).state !== 'settled') ||
      this.hasPendingOperations() ||
      this.configurations().some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state) ||
          entry.releaseState === 'releasing' ||
          (entry.releaseState === 'drained' && !this.settings),
      )
    );
  }

  tools(): FunctionDeclaration[] {
    return [...this.catalogs.values()]
      .filter(({ catalog }) => this.enabled(catalog.serverId))
      .flatMap(({ catalog }) =>
        catalog.discovery.tools === 'complete' ||
        catalog.discovery.tools === 'partial'
          ? catalog.tools.map((tool) => ({
              name: this.toolName(catalog, tool.name),
              description: `MCP server: ${JSON.stringify(catalog.serverId)}${catalog.description ? ` (${JSON.stringify(catalog.description)})` : ''}\nMCP tool: ${JSON.stringify(tool.name)}${tool.description ? `\n${tool.description}` : ''}`,
              parametersJsonSchema: tool.inputSchema,
            }))
          : [],
      );
  }

  packageTool(
    extensionId: string,
    serverName: string,
    operationName: string,
    definitionDigest: string,
  ):
    | {
        alias: string;
        configurationRefDigest: string;
        grant: PublicChildMcpGrant;
      }
    | undefined {
    const serverId = `${extensionId}:${serverName}`;
    const entry = this.catalogs.get(serverId);
    if (
      !entry ||
      !this.extensionServers?.some(
        (pin) =>
          pin.serverId === serverId &&
          pin.definitionDigest === definitionDigest &&
          pin.serverRevision === entry.catalog.serverRevision,
      )
    )
      return undefined;
    const { catalog, configuration } = entry;
    if (
      !configuration.catalogRef ||
      catalog.definitionDigest !== definitionDigest ||
      catalog.discovery.tools !== 'complete'
    )
      return undefined;
    const row = this.session.authority.extensionRecord(
      'mcp_configuration',
      configuration.configurationId,
    );
    if (!row) return undefined;
    const current = parseMcpConfiguration(row.record);
    if (
      current.releaseState !== 'active' ||
      current.run.state !== 'settled' ||
      current.catalogRef?.digest !== configuration.catalogRef.digest ||
      current.catalogRevision !== catalog.catalogRevision ||
      current.connectionGeneration !== catalog.connectionGeneration
    )
      return undefined;
    const matches = catalog.tools.filter((tool) => tool.name === operationName);
    if (matches.length !== 1) return undefined;
    const inputSchema = matches[0]!.inputSchema;
    let inputSchemaDigest = this.inputSchemaDigests.get(inputSchema);
    if (inputSchemaDigest === undefined) {
      inputSchemaDigest = managedSessionJsonDigest(inputSchema);
      this.inputSchemaDigests.set(inputSchema, inputSchemaDigest);
    }
    return {
      alias: this.toolName(catalog, operationName),
      configurationRefDigest: row.recordRef.digest,
      grant: {
        configurationId: configuration.configurationId,
        serverName,
        operationName,
        definitionDigest,
        inputSchemaDigest,
        catalogRef: configuration.catalogRef,
      },
    };
  }

  toolInput(
    name: string,
    args: Record<string, unknown>,
    operationId: string,
  ): { toolName: string; input: ManagedMcpInvoke } | undefined {
    for (const { catalog, configuration } of this.bindings.values()) {
      if (
        !this.enabled(catalog.serverId) ||
        ((this.settings || this.extensionServers !== undefined) &&
          parseMcpConfiguration(
            this.session.authority.extensionRecord(
              'mcp_configuration',
              configuration.configurationId,
            )!.record,
          ).releaseState !== 'active')
      )
        continue;
      const tool = catalog.tools.find(
        (candidate) => this.toolName(catalog, candidate.name) === name,
      );
      if (!tool) continue;
      return {
        toolName: MANAGED_MCP_TOOL,
        input: {
          kind: 'mcp-invoke',
          sessionKey: this.key,
          operationId,
          serverId: catalog.serverId,
          serverRevision: catalog.serverRevision,
          configRevision: catalog.configRevision,
          catalogRevision: catalog.catalogRevision,
          connectionGeneration: catalog.connectionGeneration,
          grant: this.grant('mcp_configuration', configuration.configurationId),
          request: { kind: 'tool_call', name: tool.name, arguments: args },
        },
      };
    }
    return undefined;
  }

  async invoke(
    operationId: string,
    serverId: string,
    request: ResourceRequest,
  ): Promise<ManagedMcpOperationView> {
    if (
      request.kind === 'resource_read'
        ? !request.uri.trim()
        : !request.name.trim()
    )
      throw new Error('MCP request requires a nonempty name or URI.');
    const old = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    let record: McpOperation;
    let response: ManagedMcpOperationView;
    if (old) {
      record = parseMcpOperation(old.record);
      if (
        record.argsRef.digest !== digest(request) ||
        record.serverId !== serverId
      )
        throw new HostedMcpConflictError('MCP operation identity conflicts.');
    } else {
      await this.refresh();
      const installed = this.catalogs.get(serverId);
      if (!installed)
        throw new Error('MCP server is not bound to this Session.');
      const { catalog, configuration } = installed;
      const argsRef = await this.publish('managed-mcp-arguments', request);
      record = {
        operationId,
        configurationId: configuration.configurationId,
        serverId,
        serverRevision: catalog.serverRevision,
        configRevision: catalog.configRevision,
        connectionGeneration: catalog.connectionGeneration,
        catalogRevision: catalog.catalogRevision,
        operationKind: request.kind,
        argsRef,
        resultRef: null,
        cancelRequested: false,
        run: this.run(operationId, {
          serverId,
          serverRevision: configuration.serverRevision,
          definitionDigest: configuration.run.definition!.definitionDigest,
        }),
      };
      await this.commitOperation(record);
    }
    let saved = await this.localOperationView(record);
    if (saved) return saved;
    if (record.run.execution === 'intent') {
      await this.acquireOwner();
      record = parseMcpOperation(
        this.session.authority.extensionRecord('mcp_operation', operationId)!
          .record,
      );
      saved = await this.localOperationView(record);
      if (saved) return saved;
    }
    if (record.run.execution === 'intent') {
      record = {
        ...record,
        run: { ...record.run, state: 'running', execution: 'dispatch_started' },
      };
      await this.commitOperation(record);
      response = await this.dispatch({
        kind: 'mcp-invoke',
        sessionKey: this.key,
        operationId,
        serverId,
        serverRevision: record.serverRevision,
        configRevision: record.configRevision,
        connectionGeneration: record.connectionGeneration,
        catalogRevision: record.catalogRevision,
        grant: this.grant('mcp_operation', operationId),
        request,
      });
    } else response = await this.lookup(operationId);
    return this.accept(record, response);
  }

  private async localOperationView(
    record: McpOperation,
  ): Promise<ManagedMcpOperationView | undefined> {
    if (record.resultRef)
      return JSON.parse(
        (await this.session.resources.read(record.resultRef)).toString('utf8'),
      ) as ManagedMcpOperationView;
    if (record.run.execution === 'not_started_proven')
      return {
        operationId: record.operationId,
        state: 'settled',
        error: { code: 'managed_mcp_cancelled' },
      };
    return undefined;
  }

  async status(operationId: string): Promise<ManagedMcpOperationView> {
    const saved = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    if (!saved) throw new Error('MCP operation was not found.');
    const record = parseMcpOperation(saved.record);
    const local = await this.localOperationView(record);
    if (local) return local;
    if (record.run.execution === 'intent')
      return { operationId, state: 'running' };
    return this.accept(record, await this.lookup(operationId));
  }

  private async accept(
    record: McpOperation,
    response: ManagedMcpOperationView,
  ): Promise<ManagedMcpOperationView> {
    record = parseMcpOperation(
      this.session.authority.extensionRecord(
        'mcp_operation',
        record.operationId,
      )!.record,
    );
    const local = await this.localOperationView(record);
    if (local) return local;
    if (response.state === 'running') return response;
    if (response.state !== 'settled') {
      await this.commitOperation({
        ...record,
        run: {
          ...record.run,
          state: 'recovery_blocked',
          execution: 'outcome_unknown',
          reason: 'outcome_unknown',
        },
      });
      return response;
    }
    const resultRef = await this.publish('managed-mcp-response', response);
    await this.commitOperation({
      ...record,
      resultRef,
      run: {
        ...record.run,
        state: response.error ? 'failed' : 'settled',
        execution: 'settled',
        reason: null,
      },
    });
    return response;
  }

  async cancel(operationId: string): Promise<ManagedMcpOperationView> {
    const saved = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    if (!saved) throw new Error('MCP operation was not found.');
    const record = parseMcpOperation(saved.record);
    const local = await this.localOperationView(record);
    if (local) return local;
    if (
      this.session.authority.extensionRecord('mcp_operation', operationId)!
        .revision !== saved.revision
    )
      return this.cancel(operationId);
    if (record.run.execution === 'intent') {
      await this.commitOperation({
        ...record,
        cancelRequested: true,
        run: {
          ...record.run,
          state: 'cancelled',
          execution: 'not_started_proven',
          reason: null,
        },
      });
      return this.status(operationId);
    }
    await this.commitOperation({ ...record, cancelRequested: true });
    await this.acquireOwner();
    return this.accept(
      record,
      await this.broker.control({
        kind: 'mcp-cancel',
        sessionKey: this.key,
        operationId,
        targetOperationId: operationId,
      }),
    );
  }

  async close(opts: { terminal?: boolean } = {}): Promise<void> {
    await this.reconcileEffects();
    await this.closeResources(opts);
  }

  /**
   * The idle-suspension close: leaves settled connections and the mount to
   * the Broker's idle reclamation when it advertises parking, and drains
   * otherwise. The sealed journal head is what marks the owner parked.
   */
  async suspend(): Promise<void> {
    await this.reconcileEffects();
    if (!(await this.park())) await this.closeResources({ terminal: false });
  }

  /**
   * Whether a suspension now would park this owner rather than drain it. An
   * Action park reads it first, because a drained owner comes back under a
   * new connection generation and its tool names no longer match the saved
   * batch.
   */
  parkable(): boolean {
    return this.keptConfigurations() !== undefined && this.broker.mcpParkable;
  }

  private keptConfigurations(
    configurations = this.configurations(),
  ): Map<string, McpConfiguration> | undefined {
    const kept = new Map<string, McpConfiguration>();
    for (const pin of this.selectedServers) {
      if (pin.state !== 'enabled') continue;
      const latest = configurations
        .filter(
          (entry) =>
            entry.serverId === pin.serverId &&
            !['failed', 'cancelled'].includes(entry.run.state),
        )
        .sort((a, b) => a.configRevision - b.configRevision)
        .at(-1);
      if (latest) kept.set(latest.configurationId, latest);
    }
    if (
      kept.size === 0 ||
      [...kept.values()].some(
        (entry) =>
          entry.releaseState !== 'active' ||
          entry.run.state !== 'settled' ||
          entry.connectionGeneration === null,
      )
    )
      return undefined;
    return kept;
  }

  private async park(): Promise<boolean> {
    const configurations = this.configurations();
    const kept = this.keptConfigurations(configurations);
    if (!kept) return false;
    // Not the reuse form: a recovery-blocked turn may have handed the mount
    // back, and a parked owner must hold it to be found and reclaimed.
    if (!(await this.acquireOrForget())) return false;
    if (!this.broker.mcpParkable) return false;
    for (const entry of configurations)
      if (entry.releaseState !== 'released' && !kept.has(entry.configurationId))
        await this.retire(entry.configurationId);
    return true;
  }

  async reconcileEffects(): Promise<void> {
    if (this.initializing || this.refreshing || this.configuring.size)
      throw new HostedMcpRecoveryRequiredError();
    for (const entry of this.session.authority.extensionRecordsInDomain(
      'mcp_operation',
    )) {
      if (['settled', 'failed', 'cancelled'].includes(entry.run.state))
        continue;
      const operation = parseMcpOperation(entry.record);
      if (operation.run.execution === 'intent')
        await this.cancel(operation.operationId);
      else await this.status(operation.operationId);
    }
    if (this.hasPendingOperations()) throw new HostedMcpRecoveryRequiredError();
    for (const configuration of this.configurations()) {
      if (['settled', 'failed', 'cancelled'].includes(configuration.run.state))
        continue;
      if (configuration.run.execution !== 'intent') {
        try {
          await this.install(
            {
              serverId: configuration.serverId,
              serverRevision: configuration.serverRevision,
              definitionDigest: configuration.run.definition!.definitionDigest,
            },
            configuration,
          );
        } catch (cause) {
          const current = this.session.authority.extensionRecord(
            'mcp_configuration',
            configuration.configurationId,
          )!;
          if (
            current.run.state !== 'failed' ||
            current.run.execution !== 'settled'
          )
            throw cause;
        }
        continue;
      }
      const cancelled: McpConfiguration = {
        ...configuration,
        run: {
          ...configuration.run,
          state: 'cancelled',
          execution: 'not_started_proven',
          reason: null,
        },
      };
      await this.commitConfiguration(cancelled);
    }
  }

  async closeResources(opts: { terminal?: boolean } = {}): Promise<void> {
    // The default is non-terminal (R14-1), for a v1 detach or an extension
    // discard, which a reload may follow; the branch below says why. A delete
    // and a lifecycle close pass terminal, and the RELEASED tombstone it
    // leaves meets no later acquire of this owner, or of a Hook owner sharing
    // its broker: the release runs in settle_resources, the last phase; a
    // reload of a closing Session carries its lifecycle authority, which sets
    // mcpClosing; and a retried close finds the rows released, while the
    // Broker answers a release of a released owner too.
    const terminal = opts.terminal ?? false;
    if (
      this.hasPendingOperations() ||
      this.configurations().some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state),
      )
    )
      throw new HostedMcpRecoveryRequiredError();
    let configurations = this.configurations().filter(
      (entry) => entry.releaseState !== 'released',
    );
    const hookOwner = this.session.authority
      .extensionRecordsInDomain('hook_execution')
      .some(
        (entry) =>
          parseHookExecution(entry.record).runtimeSessionId ===
            this.broker.runtimeSessionId && entry.run.runtime !== null,
      );
    if (!this.acquired && !configurations.length && !hookOwner) return;
    if (
      (configurations.some(
        (entry) =>
          entry.releaseState === 'releasing' &&
          entry.connectionGeneration !== null,
      ) &&
        configurations.every((entry) => entry.releaseState !== 'active')) ||
      configurations.some(
        (entry) =>
          entry.releaseState === 'active' &&
          entry.run.execution !== 'not_started_proven' &&
          !(entry.run.state === 'failed' && entry.run.execution === 'settled'),
      )
    ) {
      if (!(await this.acquireOrForget())) configurations = [];
    }
    await this.drainConfigurations(configurations);
    if (!terminal) {
      // A detach hands the mount back but keeps the owner re-acquirable
      // (R14-1): a terminal release would persist a RELEASED tombstone under
      // the id the next load recomputes, wedging every later acquire. The
      // drained configurations stay short of `released` on purpose — the
      // reload derives this owner's id from the configurations that are not
      // `released`, so marking them released would recompute a different id
      // and strand the deterministic owner. The handback sweeps nothing, so
      // live or unproven work refuses it; name that as recovery-required the
      // way the pending-operation check above does (R14-2).
      const claim = this.broker.mountClaim();
      if (claim !== undefined) {
        try {
          await this.broker.releaseMount(claim);
        } catch (cause) {
          if (!fencedMountHandback(cause)) throw cause;
          throw new HostedMcpRecoveryRequiredError();
        }
      }
      this.acquired = false;
      this.ownerReady = false;
      return;
    }
    await this.broker.release();
    await this.markReleased(configurations);
  }

  private async drainConfigurations(
    configurations: readonly McpConfiguration[],
  ): Promise<void> {
    for (let configuration of configurations) {
      if (configuration.releaseState === 'drained') continue;
      if (
        (configuration.run.state === 'failed' &&
          configuration.run.execution === 'settled') ||
        configuration.run.execution === 'not_started_proven'
      ) {
        if (configuration.releaseState === 'active')
          await this.commitConfiguration({
            ...configuration,
            releaseState: 'releasing',
          });
        await this.commitConfiguration({
          ...configuration,
          releaseState: 'drained',
        });
        continue;
      }
      if (
        configuration.connectionGeneration === null ||
        configuration.run.state !== 'settled'
      )
        throw new HostedMcpRecoveryRequiredError();
      const operationId = `${configuration.configurationId}:release`;
      let response: ManagedMcpOperationView | undefined;
      if (configuration.releaseState === 'releasing') {
        response = await this.lookup(operationId);
      } else {
        configuration = { ...configuration, releaseState: 'releasing' };
        await this.commitConfiguration(configuration);
      }
      if (!response || response.state === 'outcome_unknown') {
        await this.acquireOwner(true);
        response = await this.dispatch({
          kind: 'mcp-release',
          sessionKey: this.key,
          operationId,
          serverId: configuration.serverId,
          serverRevision: configuration.serverRevision,
          connectionGeneration: configuration.connectionGeneration!,
          grant: this.grant('mcp_configuration', configuration.configurationId),
        });
      }
      // The owner is acquired, so a binding conflict means that the worker
      // has no such connection and nothing is left to release. Neither is
      // there on a Runtime that is gone for good.
      if (
        response.state !== 'settled' ||
        (response.error &&
          !['managed_mcp_binding_conflict', RUNTIME_TERMINATED].includes(
            response.error.code,
          ))
      )
        throw new HostedMcpRecoveryRequiredError();
      await this.commitConfiguration({
        ...configuration,
        releaseState: 'drained',
      });
    }
  }

  async manage(settings: HostedMcpSettings): Promise<void> {
    if (this.hasPendingOperations()) throw new HostedMcpRecoveryRequiredError();
    this.settings = settings;
    this.ready = undefined;
    const { command } = settings;
    this.catalogs.delete(command.serverId);
    await this.drainConfigurations(
      this.configurations().filter(
        (entry) =>
          entry.serverId === command.serverId &&
          entry.configurationId !== command.operationId &&
          entry.releaseState !== 'released',
      ),
    );
    if (
      settings.servers.find((pin) => pin.serverId === command.serverId)
        ?.state !== 'enabled'
    )
      return;
    const pin = settings.servers.find(
      (entry) =>
        entry.serverId === command.serverId && entry.state === 'enabled',
    );
    if (!pin) throw new HostedMcpConflictError('MCP server is not enabled.');
    const saved = this.configurations().find(
      (entry) => entry.configurationId === command.operationId,
    );
    const revision = saved
      ? saved.configRevision - 1
      : Math.max(
          0,
          ...this.configurations()
            .filter((entry) => entry.serverId === command.serverId)
            .map((entry) => entry.configRevision),
        );
    await this.configure(command.operationId, pin, revision);
  }

  /** Nothing is left to stop on a Runtime that is gone for good. */
  async forgetRuntime(): Promise<void> {
    await this.reconcileEffects();
    const configurations = this.configurations().filter(
      (entry) => entry.releaseState !== 'released',
    );
    for (const configuration of configurations)
      if (configuration.releaseState === 'active')
        await this.commitConfiguration({
          ...configuration,
          releaseState: 'releasing',
        });
    await this.markReleased(configurations);
  }

  private async acquireOrForget(): Promise<boolean> {
    try {
      await this.acquireOwner();
      return true;
    } catch (cause) {
      if (!isRuntimeTerminated(cause)) throw cause;
      await this.forgetRuntime();
      return false;
    }
  }

  private async markReleased(
    configurations: readonly McpConfiguration[],
  ): Promise<void> {
    for (const configuration of configurations)
      await this.commitConfiguration({
        ...configuration,
        releaseState: 'released',
      });
    this.acquired = false;
    this.ownerReady = false;
  }

  private configurations(): McpConfiguration[] {
    return this.session.authority
      .extensionRecordsInDomain('mcp_configuration')
      .map((entry) => parseMcpConfiguration(entry.record));
  }

  async acquireOwner(reuse = false): Promise<void> {
    if (reuse && this.ownerReady) return;
    const previouslyAcquired = this.acquired;
    this.acquired = true;
    try {
      if (this.options.lifecycleAuthority?.()) {
        const pins = [
          ...this.configurations()
            .filter(
              (entry) =>
                entry.runtimeSessionId === this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : [])),
          ...this.session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter(
              (entry) =>
                parseHookExecution(entry.record).runtimeSessionId ===
                this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : [])),
        ];
        const expected = pins[0];
        if (
          !expected ||
          pins.some(
            (pin) =>
              pin.runtimeBindingId !== expected.runtimeBindingId ||
              pin.generation !== expected.generation,
          )
        )
          throw new HostedMcpRecoveryRequiredError();
        await this.broker.acquire(expected);
      } else {
        await this.broker.acquire();
      }
    } catch (cause) {
      if (cause instanceof HostedWorkspaceBrokerRejection)
        this.acquired = previouslyAcquired;
      throw cause;
    }
    const runtime = this.broker.runtime;
    if (
      !runtime ||
      this.configurations().some(
        (entry) =>
          entry.runtimeSessionId === this.broker.runtimeSessionId &&
          entry.run.runtime !== null &&
          (entry.run.runtime.runtimeBindingId !== runtime.bindingId ||
            entry.run.runtime.generation !== runtime.generation),
      )
    )
      throw new HostedMcpRecoveryRequiredError();
    if (!this.grantsRenewed) {
      // A restored writer needs a higher durable revision to replace the old grant owner.
      for (const configuration of this.configurations()) {
        if (
          configuration.catalogRef &&
          configuration.releaseState !== 'released'
        )
          await this.commitConfiguration(configuration, true);
      }
      this.grantsRenewed = true;
    }
    this.ownerReady = true;
  }

  private get key() {
    return this.session.authority.sessionHeader.sessionKey;
  }

  private toolName(catalog: ManagedMcpCatalog, name: string): string {
    return `mcp_${digest([catalog.serverId, catalog.serverRevision, catalog.catalogRevision, catalog.connectionGeneration, name]).slice(0, 32)}`;
  }

  private run(effectId: string, pin: HostedMcpServerPin): ExtensionRun {
    const runtime = this.broker.runtime;
    return {
      state: 'admitted',
      reason: null,
      definition: {
        definitionId: pin.serverId,
        definitionRevision: pin.serverRevision,
        definitionDigest: pin.definitionDigest,
      },
      effectId,
      executionCallId: null,
      dispatchId: null,
      deliveryId: null,
      delivery: null,
      execution: 'intent',
      runtime: runtime
        ? {
            runtimeBindingId: runtime.bindingId,
            generation: runtime.generation,
          }
        : null,
    };
  }

  private grant(
    domain: 'mcp_configuration' | 'mcp_operation',
    recordId: string,
  ) {
    return this.session.authority.issueOperationGrant({
      domain,
      recordId,
      ownerId: this.session.authority.currentActivation!.workerId,
      workspaceGeneration: this.broker.runtime!.workspaceGeneration,
      phases:
        domain === 'mcp_configuration'
          ? ['configure', 'discover', 'invoke', 'release']
          : ['invoke'],
      leaseDurationMs: 300_000,
    });
  }

  private publish(kind: string, value: unknown) {
    return this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(value)),
    );
  }

  private commitConfiguration(
    record: McpConfiguration,
    renew = false,
    options?: { readonly batchWithNext?: boolean },
  ) {
    return this.commit(
      'mcp_configuration',
      record.configurationId,
      record,
      renew,
      options,
    );
  }
  private commitOperation(record: McpOperation) {
    return this.commit('mcp_operation', record.operationId, record);
  }

  private async commit(
    domain: 'mcp_configuration' | 'mcp_operation',
    id: string,
    record: unknown,
    renew = false,
    options?: { readonly batchWithNext?: boolean },
  ): Promise<void> {
    const previous = this.session.authority.extensionRecord(domain, id);
    if (!renew && previous && digest(previous.record) === digest(record))
      return;
    await this.session.authority.commitExtensionRecord(
      {
        operation: 'commitMcpRecord',
        commandId: previous ? `${id}:${previous.revision + 1}` : id,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain, record },
      { class: 'trusted_entry' },
      options?.batchWithNext ? { batchWithNext: true } : undefined,
    );
  }

  private async lookup(operationId: string): Promise<ManagedMcpOperationView> {
    const operation: ManagedMcpControl = {
      kind: 'mcp-status',
      sessionKey: this.key,
      operationId,
      targetOperationId: operationId,
    };
    try {
      await this.acquireOwner(true);
      try {
        return await this.broker.control(operation);
      } catch {
        this.ownerReady = false;
        await this.acquireOwner();
        return await this.broker.control(operation);
      }
    } catch (cause) {
      return isRuntimeTerminated(cause)
        ? {
            operationId,
            state: 'settled',
            error: { code: RUNTIME_TERMINATED },
          }
        : { operationId, state: 'outcome_unknown' };
    }
  }

  private async dispatch(
    operation: ManagedMcpControl,
    signal?: AbortSignal,
  ): Promise<ManagedMcpOperationView> {
    let response: ManagedMcpOperationView;
    try {
      response = await waitForTurn(this.broker.control(operation), signal);
    } catch {
      signal?.throwIfAborted();
      response = await waitForTurn(this.lookup(operation.operationId), signal);
    }
    signal?.throwIfAborted();
    const deadline = Date.now() + 630_000;
    let interval = 100;
    while (response.state === 'running' && Date.now() < deadline) {
      await delay(interval, undefined, { signal });
      interval = Math.min(interval * 2, 1_000);
      response = await waitForTurn(this.lookup(operation.operationId), signal);
      signal?.throwIfAborted();
    }
    return response;
  }
}
