/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  managedExtensionEnvironment,
  type ManagedExtensionEnvironmentOptions,
} from './managed-extension-environment.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolResultSchema,
  ReadResourceResultSchema,
  GetPromptResultSchema,
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListPromptsResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  isManagedMcpToolList,
  MANAGED_MCP_MAX_DESCRIPTION_BYTES,
  MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS,
  MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/extension/managed-mcp-recipe.js';
import { ManagedOperationGrantGate } from '@qwen-code/qwen-code-core/managed-runtime/managed-operation-grant-gate.js';
import { parseOperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  MANAGED_MCP_MAX_CONNECTIONS,
  type ManagedMcpCatalog,
  type ManagedMcpConfigure,
  type ManagedMcpControl,
  type ManagedMcpInvoke,
  type ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { launchManagedStdio } from './managed-stdio-supervisor.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { ManagedExtensionStdioTransport } from './managed-extension-stdio.js';
import {
  ManagedMcpError,
  parseManagedMcpControl,
} from './managed-mcp-control.js';
export { ManagedMcpError, parseManagedMcpControl };

export interface ManagedMcpDefinition {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly serverId: string;
  readonly serverRevision: number;
  readonly definitionDigest: string;
  readonly transport: 'stdio' | 'streamable-http' | 'sse';
  readonly command?: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly discoveryTimeoutMs?: number;
  readonly description?: string;
  readonly includeTools?: readonly string[];
}

export interface ManagedMcpManifest {
  readonly version: 1;
  readonly servers: readonly ManagedMcpDefinition[];
}

interface Connection {
  readonly runtimeSessionId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly definition: ManagedMcpDefinition;
  readonly client: Client;
  readonly transport: Transport;
  readonly pending: Map<string, Operation>;
  readonly drained: Set<() => void>;
  readonly closeDone: Promise<void>;
  readonly configRevision: number;
  readonly configurationOperationId: string;
  readonly generation: number;
  readonly catalogChanges: Record<'tools' | 'resources' | 'prompts', number>;
  lastUsedAt: number;
  retiring: boolean;
  closed: boolean;
  releaseConfirmed?: boolean;
  catalog?: ManagedMcpCatalog;
  catalogWork?: Promise<void>;
  closing?: Promise<void>;
}

interface Operation {
  readonly fingerprint: string;
  readonly runtimeSessionId: string;
  readonly kind: ManagedMcpControl['kind'];
  readonly rawOperation: boolean;
  readonly operationId: string;
  readonly sessionId: string;
  control?: ManagedMcpControl;
  view: ManagedMcpOperationView;
  connection?: Connection;
  awaitingReply?: boolean;
  done: Promise<void>;
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_INFLIGHT = 32;
const MAX_OPERATIONS = 1024;
const MAX_EVICTED_OPERATIONS = 4096;
const MAX_EVICTED_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_EVICTED_REPLAY_ENTRIES = 4096;
const MAX_SPOOLED_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 60 * 1024;
const MAX_CATALOG_CATEGORY_BYTES = 16 * 1024;
const MAX_CATALOG_PAGES = 64;
const TIMEOUT_MS = 25_000;
const REVALIDATE_TIMEOUT_MS = 5_000;
// One grant lease: a connection idle this long has no live writer relying on it.
const EVICTION_IDLE_MS = 300_000;
const REQUEST_TIMEOUT_MS = 600_000;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/u;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedMcpError('managed_mcp_invalid');
  return value as Record<string, unknown>;
}

function closed(
  value: Record<string, unknown>,
  fields: readonly string[],
): void {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new ManagedMcpError('managed_mcp_invalid');
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function strings(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string')
  );
}

function scope(key: ManagedSessionKey): string {
  return `${key.tenantId}\0${key.workspaceId}\0${key.sessionId}`;
}

function bindingKey(
  runtimeSessionId: string,
  serverId: string,
  revision: number,
  generation: number,
): string {
  return `${runtimeSessionId}\0${serverId}\0${revision}\0${generation}`;
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function loadManagedMcpManifest(
  file: string | undefined,
): ManagedMcpManifest {
  if (!file) return { version: 1, servers: [] };
  try {
    const bytes = readFileSync(file);
    if (bytes.length > MAX_MANIFEST_BYTES)
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    return parseManifest(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    throw error instanceof ManagedMcpError
      ? error
      : new ManagedMcpError('managed_mcp_manifest_invalid');
  }
}

function parseManifest(value: unknown): ManagedMcpManifest {
  const manifest = object(value);
  closed(manifest, ['version', 'servers']);
  if (manifest['version'] !== 1 || !Array.isArray(manifest['servers']))
    throw new ManagedMcpError('managed_mcp_manifest_invalid');
  const keys = new Set<string>();
  for (const item of manifest['servers']) {
    const definition = object(item);
    closed(definition, [
      'tenantId',
      'workspaceId',
      'serverId',
      'serverRevision',
      'definitionDigest',
      'transport',
      'command',
      'args',
      'env',
      'url',
      'headers',
      'timeoutMs',
      'discoveryTimeoutMs',
      'description',
      'includeTools',
    ]);
    if (
      ['tenantId', 'workspaceId', 'serverId'].some(
        (key) =>
          typeof definition[key] !== 'string' ||
          !identifier.test(definition[key] as string),
      ) ||
      !positive(definition['serverRevision']) ||
      typeof definition['definitionDigest'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(definition['definitionDigest'])
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    if (
      definition['timeoutMs'] !== undefined &&
      (!positive(definition['timeoutMs']) ||
        Number(definition['timeoutMs']) > REQUEST_TIMEOUT_MS)
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    if (
      definition['discoveryTimeoutMs'] !== undefined &&
      (!positive(definition['discoveryTimeoutMs']) ||
        Number(definition['discoveryTimeoutMs']) <
          MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS ||
        Number(definition['discoveryTimeoutMs']) >
          MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS)
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    if (
      definition['description'] !== undefined &&
      (typeof definition['description'] !== 'string' ||
        definition['description'].includes('\0') ||
        Buffer.byteLength(definition['description'], 'utf8') >
          MANAGED_MCP_MAX_DESCRIPTION_BYTES)
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    if (
      definition['includeTools'] !== undefined &&
      !isManagedMcpToolList(definition['includeTools'])
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    const id = `${definition['tenantId']}\0${definition['workspaceId']}\0${definition['serverId']}\0${definition['serverRevision']}`;
    if (keys.has(id))
      throw new ManagedMcpError('managed_mcp_definition_conflict');
    keys.add(id);
    if (definition['transport'] === 'stdio') {
      if (
        typeof definition['command'] !== 'string' ||
        !definition['command'] ||
        definition['command'].includes('\0') ||
        definition['url'] !== undefined ||
        definition['headers'] !== undefined ||
        (definition['args'] !== undefined &&
          (!Array.isArray(definition['args']) ||
            !definition['args'].every(
              (arg) => typeof arg === 'string' && !arg.includes('\0'),
            ))) ||
        (definition['env'] !== undefined &&
          (!strings(definition['env']) ||
            Object.entries(definition['env']).some(
              ([key, value]) => key.includes('\0') || value.includes('\0'),
            )))
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
    } else if (
      definition['transport'] === 'streamable-http' ||
      definition['transport'] === 'sse'
    ) {
      if (
        typeof definition['url'] !== 'string' ||
        definition['command'] !== undefined ||
        definition['args'] !== undefined ||
        definition['env'] !== undefined ||
        (definition['headers'] !== undefined && !strings(definition['headers']))
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
      const url = new URL(definition['url']);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
    } else throw new ManagedMcpError('managed_mcp_transport_unsupported');
  }
  return structuredClone(manifest) as unknown as ManagedMcpManifest;
}

export class ManagedMcpRuntime {
  private readonly definitions: ManagedMcpManifest;
  private readonly sessionDefinitions = new Map<string, ManagedMcpManifest>();
  private readonly connections = new Map<string, Connection>();
  private readonly operations = new Map<string, Operation>();
  // Keep lightweight dedupe tombstones (64-byte SHA-256 fingerprint + session)
  // when heavy settled receipts are evicted past MAX_OPERATIONS so retrying an
  // already-executed call never re-invokes the underlying MCP tool.
  private readonly evictedOperations = new Map<
    string,
    {
      readonly runtimeSessionId: string;
      readonly fingerprint: string;
    }
  >();
  // Replayable settled results (raw resource/prompt reads and settled
  // `mcp-release` outcomes, including error settlements) are bounded
  // independently of the tombstone ring so a flood of tool calls cannot
  // discard a result HostedMcpSession still needs to persist.
  private readonly evictedReplays = new Map<
    string,
    {
      readonly runtimeSessionId: string;
      readonly fingerprint: string;
      view?: ManagedMcpOperationView;
      path?: string;
      readonly bytes: number;
    }
  >();
  private evictedReplayBytes = 0;
  private spooledReplayBytes = 0;
  private replaySpoolDirectory: string | undefined;
  private readonly gates = new ManagedOperationGrantGate();
  private readonly fileHistorySessions = new Set<string>();
  // Seeded from the clock so that a restarted worker never reuses a number that
  // a saved record still names.
  private generation = Date.now();
  private closing = false;
  private admissionSealed = false;
  private grantInstalled = false;
  private hasObservedActivity = false;
  private readonly pendingStarts = new Map<string, number>();
  private readonly extensionPendingStarts = new Map<string, number>();

  constructor(
    private readonly workspace: {
      tenantId: string;
      workspaceId: string;
      workspaceGeneration: string;
    },
    private readonly sessionDirectory: (
      runtimeSessionId: string,
    ) => Promise<string | undefined>,
    manifest: ManagedMcpManifest,
    private readonly extensionProcesses?: ManagedExtensionProcessOwners,
    private readonly extensionEnvironmentOptions?: ManagedExtensionEnvironmentOptions,
  ) {
    this.definitions = parseManifest(manifest);
  }

  resolvePinnedDefinitions(
    pins: ReadonlyArray<{
      serverId: string;
      serverRevision: number;
      definitionDigest: string;
    }>,
  ): readonly ManagedMcpDefinition[] {
    const available = [
      ...this.definitions.servers,
      ...[...this.sessionDefinitions.values()].flatMap(
        (manifest) => manifest.servers,
      ),
    ];
    return pins.map((pin) => {
      const found = available.find(
        (entry) =>
          entry.serverId === pin.serverId &&
          entry.serverRevision === pin.serverRevision &&
          entry.definitionDigest === pin.definitionDigest,
      );
      if (!found)
        throw new ManagedMcpError('managed_mcp_definition_unavailable');
      return structuredClone(found);
    });
  }

  installSessionDefinitions(
    runtimeSessionId: string,
    manifest: ManagedMcpManifest,
  ): void {
    const parsed = parseManifest(manifest);
    if (
      [...this.connections.values()].some(
        (entry) =>
          entry.sessionKey.sessionId === runtimeSessionId &&
          (entry.pending.size > 0 ||
            (!entry.closed && !this.matchesDefinition(entry, parsed))),
      ) ||
      this.hasExtensionPendingOperations(runtimeSessionId)
    )
      throw new ManagedMcpError('managed_mcp_session_busy');
    if (
      parsed.servers.some(
        (entry) =>
          entry.tenantId !== this.workspace.tenantId ||
          entry.workspaceId !== this.workspace.workspaceId,
      )
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
    this.sessionDefinitions.set(runtimeSessionId, parsed);
  }

  hasExtensionPendingOperations(sessionId: string): boolean {
    return (
      this.extensionPendingStarts.has(sessionId) ||
      [...this.operations.values()].some(
        (entry) =>
          entry.sessionId === sessionId && entry.view.state !== 'settled',
      )
    );
  }

  hasUnsettledExtensionOperations(): boolean {
    return (
      this.pendingStarts.size > 0 ||
      [...this.operations.values()].some(
        (entry) => entry.view.state !== 'settled',
      )
    );
  }

  matchingSessionDefinition(
    sessionId: string,
    serverId: string,
    digest: string,
  ): ManagedMcpDefinition | undefined {
    return this.sessionDefinitions
      .get(sessionId)
      ?.servers.find(
        (entry) =>
          entry.serverId === serverId && entry.definitionDigest === digest,
      );
  }

  private matchesDefinition(
    connection: Connection,
    manifest: ManagedMcpManifest,
  ): boolean {
    return (
      !connection.retiring &&
      manifest.servers.some(
        (entry) =>
          entry.serverId === connection.definition.serverId &&
          entry.serverRevision === connection.definition.serverRevision &&
          entry.definitionDigest === connection.definition.definitionDigest,
      )
    );
  }

  retainedExtensionOwnerIds(
    sessionId: string,
    manifest: ManagedMcpManifest,
  ): ReadonlySet<string> {
    return new Set(
      [...this.connections.values()]
        .filter(
          (entry) =>
            entry.sessionKey.sessionId === sessionId &&
            !entry.closed &&
            this.matchesDefinition(entry, manifest),
        )
        .flatMap((entry) =>
          entry.transport instanceof ManagedExtensionStdioTransport &&
          entry.transport.processOwnerId
            ? [entry.transport.processOwnerId]
            : [],
        ),
    );
  }

  async drainExtensionSession(
    sessionId: string,
    next?: ManagedMcpManifest,
  ): Promise<void> {
    if (this.hasExtensionPendingOperations(sessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
    await Promise.all(
      [...this.connections.values()]
        .filter(
          (entry) =>
            entry.sessionKey.sessionId === sessionId &&
            (!next || !this.matchesDefinition(entry, next)),
        )
        .map((entry) => this.closeConnection(entry)),
    );
    if (
      [...this.connections.values()].some(
        (entry) =>
          entry.sessionKey.sessionId === sessionId &&
          (!next || !this.matchesDefinition(entry, next)) &&
          (!entry.closed || entry.pending.size),
      )
    )
      throw new ManagedMcpError('managed_mcp_drain_unknown');
  }

  async drainSession(runtimeSessionId: string): Promise<void> {
    if (this.hasPendingWork(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
    await Promise.all(
      [...this.connections.values()]
        .filter((entry) => entry.runtimeSessionId === runtimeSessionId)
        .map((entry) => this.closeConnection(entry)),
    );
    if (this.hasHolds(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
  }

  sealAdmission(): void {
    this.admissionSealed = true;
  }

  publishedDefinitions(
    tenantId: string,
    workspaceId: string,
  ): ReadonlyArray<{
    serverId: string;
    serverRevision: number;
    definitionDigest: string;
    transport: ManagedMcpDefinition['transport'];
  }> {
    if (
      tenantId !== this.workspace.tenantId ||
      workspaceId !== this.workspace.workspaceId
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
    if (this.closing || this.admissionSealed)
      throw new ManagedMcpError('managed_mcp_closed');
    return this.definitions.servers
      .filter(
        (server) =>
          server.tenantId === this.workspace.tenantId &&
          server.workspaceId === this.workspace.workspaceId,
      )
      .map(({ serverId, serverRevision, definitionDigest, transport }) => ({
        serverId,
        serverRevision,
        definitionDigest,
        transport,
      }));
  }

  getDrainInspection(): {
    pendingStarts: number;
    pendingInvocations: number;
    hasActivity: boolean;
  } {
    return {
      pendingStarts: [...this.pendingStarts.values()].reduce(
        (total, count) => total + count,
        0,
      ),
      pendingInvocations: [...this.operations.values()].filter(
        (operation) =>
          operation.view.state === 'running' ||
          operation.connection?.pending.has(operation.operationId),
      ).length,
      hasActivity:
        this.grantInstalled ||
        this.hasObservedActivity ||
        this.operations.size > 0 ||
        this.connections.size > 0,
    };
  }

  private assertAdmission(control: ManagedMcpControl): void {
    if (this.admissionSealed && control.kind !== 'mcp-release')
      throw new ManagedMcpError('managed_mcp_closed');
  }

  async control(
    runtimeSessionId: string,
    value: unknown,
    allowTool = false,
  ): Promise<ManagedMcpOperationView> {
    const control = parseManagedMcpControl(value);
    this.assertScope(control.sessionKey);
    if (
      control.kind === 'mcp-invoke' &&
      control.request.kind === 'tool_call' &&
      !allowTool
    )
      throw new ManagedMcpError('managed_mcp_tool_requires_execution');
    if (control.kind === 'mcp-status' || control.kind === 'mcp-cancel') {
      const key = `${scope(control.sessionKey)}\0${control.targetOperationId}`;
      const existing = this.operations.get(key);
      if (existing) {
        if (existing.runtimeSessionId !== runtimeSessionId)
          return {
            operationId: control.targetOperationId,
            state: 'outcome_unknown',
          };
        // SDK servers suppress replies after native cancellation. Keep observing
        // the original request so cancellation cannot destroy settlement evidence.
        return structuredClone(existing.view);
      }
      const replay = this.evictedReplays.get(key);
      if (replay?.runtimeSessionId === runtimeSessionId) {
        const view = this.replayView(replay);
        if (view) return structuredClone(view);
      }
      return {
        operationId: control.targetOperationId,
        state: 'outcome_unknown',
      };
    }
    if (!('grant' in control)) throw new ManagedMcpError('managed_mcp_invalid');
    const key = `${scope(control.sessionKey)}\0${control.operationId}`;
    const { grant: _grant, ...effect } = control;
    const content = fingerprint(effect);
    const existing = this.operations.get(key);
    if (existing) {
      if (
        existing.runtimeSessionId !== runtimeSessionId ||
        existing.fingerprint !== content
      )
        throw new ManagedMcpError('managed_mcp_operation_conflict');
      return structuredClone(existing.view);
    }
    const evicted = this.evictedOperations.get(key);
    const replay = this.evictedReplays.get(key);
    if (evicted) {
      if (
        evicted.runtimeSessionId !== runtimeSessionId ||
        evicted.fingerprint !== content
      )
        throw new ManagedMcpError('managed_mcp_operation_conflict');
      if (replay) {
        if (
          replay.runtimeSessionId !== runtimeSessionId ||
          replay.fingerprint !== content
        )
          throw new ManagedMcpError('managed_mcp_operation_conflict');
        const view = this.replayView(replay);
        if (view) return structuredClone(view);
      }
      return {
        operationId: control.operationId,
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_outcome_evicted' },
      };
    }
    if (replay) {
      if (
        replay.runtimeSessionId !== runtimeSessionId ||
        replay.fingerprint !== content
      )
        throw new ManagedMcpError('managed_mcp_operation_conflict');
      const view = this.replayView(replay);
      if (view) return structuredClone(view);
      return {
        operationId: control.operationId,
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_outcome_evicted' },
      };
    }
    if (this.fileHistorySessions.has(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_file_history_active');
    if (this.closing) throw new ManagedMcpError('managed_mcp_closed');
    this.assertAdmission(control);
    const phase = control.kind.slice(4);
    const grant = parseOperationGrant(control.grant);
    if (
      ((control.kind === 'mcp-configure' ||
        (control.kind === 'mcp-invoke' &&
          control.request.kind !== 'tool_call')) &&
        grant.operationId !== control.operationId) ||
      scope(grant.sessionKey) !== scope(control.sessionKey) ||
      grant.workspaceGeneration !== this.workspace.workspaceGeneration ||
      grant.domain !==
        (control.kind === 'mcp-invoke' && control.request.kind !== 'tool_call'
          ? 'mcp_operation'
          : 'mcp_configuration')
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    try {
      this.gates.install(grant);
      this.grantInstalled = true;
    } catch {
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    }
    if (
      !this.gates.admits(
        control.sessionKey,
        grant.operationId,
        phase,
        Date.now(),
      )
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    let directory: string | undefined;
    if (control.kind !== 'mcp-release') {
      this.extensionPendingStarts.set(
        control.sessionKey.sessionId,
        (this.extensionPendingStarts.get(control.sessionKey.sessionId) ?? 0) +
          1,
      );
      this.pendingStarts.set(
        runtimeSessionId,
        (this.pendingStarts.get(runtimeSessionId) ?? 0) + 1,
      );
      try {
        directory = await this.sessionDirectory(runtimeSessionId);
      } finally {
        const scopeRemaining =
          this.extensionPendingStarts.get(control.sessionKey.sessionId)! - 1;
        if (scopeRemaining)
          this.extensionPendingStarts.set(
            control.sessionKey.sessionId,
            scopeRemaining,
          );
        else this.extensionPendingStarts.delete(control.sessionKey.sessionId);
        const remaining = this.pendingStarts.get(runtimeSessionId)! - 1;
        if (remaining) this.pendingStarts.set(runtimeSessionId, remaining);
        else this.pendingStarts.delete(runtimeSessionId);
      }
    }
    if (!directory && control.kind !== 'mcp-release')
      throw new ManagedMcpError('managed_mcp_session_unavailable');
    // Another identical request may have entered while its directory was checked.
    if (
      this.operations.has(key) ||
      this.evictedOperations.has(key) ||
      this.evictedReplays.has(key)
    )
      return this.control(runtimeSessionId, control, allowTool);
    this.assertAdmission(control);
    if (
      this.closing ||
      !this.gates.admits(
        control.sessionKey,
        grant.operationId,
        phase,
        Date.now(),
      )
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    let resolve: () => void = () => undefined;
    const done = new Promise<void>((complete) => {
      resolve = complete;
    });
    const operation: Operation = {
      fingerprint: content,
      runtimeSessionId,
      kind: control.kind,
      rawOperation:
        control.kind === 'mcp-invoke' && control.request.kind !== 'tool_call',
      operationId: control.operationId,
      sessionId: control.sessionKey.sessionId,
      control,
      view: { operationId: control.operationId, state: 'running' },
      done,
      resolve,
    };
    this.pruneSettledOperations();
    this.hasObservedActivity = true;
    this.operations.set(key, operation);
    if (control.kind === 'mcp-invoke') {
      this.invoke(operation, control);
    } else {
      void this.configureOrMaintain(operation, directory).catch(
        (error: unknown) => {
          this.settled(operation, {
            error: {
              code:
                error instanceof ManagedMcpError
                  ? error.code
                  : 'managed_mcp_connection_failed',
            },
          });
        },
      );
    }
    return structuredClone(operation.view);
  }

  async invokeTool(
    runtimeSessionId: string,
    input: unknown,
  ): Promise<ManagedMcpOperationView> {
    const control = parseManagedMcpControl(input);
    if (control.kind !== 'mcp-invoke' || control.request.kind !== 'tool_call')
      throw new ManagedMcpError('managed_mcp_invalid');
    const initial = await this.control(runtimeSessionId, control, true);
    const operation = this.operations.get(
      `${scope(control.sessionKey)}\0${control.operationId}`,
    );
    if (!operation) return initial;
    await operation.done;
    return structuredClone(operation.view);
  }

  hasHolds(runtimeSessionId: string): boolean {
    return [...this.connections.values()].some(
      (entry) =>
        entry.runtimeSessionId === runtimeSessionId &&
        (!entry.closed || entry.pending.size > 0),
    );
  }

  hasPendingWork(runtimeSessionId: string): boolean {
    return (
      this.pendingStarts.has(runtimeSessionId) ||
      [...this.operations.values()].some(
        (operation) =>
          operation.runtimeSessionId === runtimeSessionId &&
          operation.view.state !== 'settled',
      ) ||
      [...this.connections.values()].some(
        (connection) =>
          connection.runtimeSessionId === runtimeSessionId &&
          connection.pending.size > 0,
      )
    );
  }

  setFileHistoryActive(runtimeSessionId: string, active: boolean): void {
    if (active) this.fileHistorySessions.add(runtimeSessionId);
    else this.fileHistorySessions.delete(runtimeSessionId);
  }

  toolStatus(
    runtimeSessionId: string,
    input: unknown,
  ): ManagedMcpOperationView {
    const control = parseManagedMcpControl(input);
    const operation = this.operations.get(
      `${scope(control.sessionKey)}\0${control.operationId}`,
    );
    return operation?.runtimeSessionId === runtimeSessionId
      ? structuredClone(operation.view)
      : { operationId: control.operationId, state: 'outcome_unknown' };
  }

  cancelTool(runtimeSessionId: string, input: unknown): void {
    const control = parseManagedMcpControl(input);
    void this.control(runtimeSessionId, {
      kind: 'mcp-cancel',
      sessionKey: control.sessionKey,
      operationId: control.operationId,
      targetOperationId: control.operationId,
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(
      [...this.connections.values()].map((entry) =>
        this.closeConnection(entry),
      ),
    );
    if (this.replaySpoolDirectory) {
      const directory = this.replaySpoolDirectory;
      this.replaySpoolDirectory = undefined;
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; the worker may be shutting down on a read-only spool.
      }
    }
    this.evictedReplays.clear();
    this.evictedReplayBytes = 0;
    this.spooledReplayBytes = 0;
  }

  private assertScope(key: ManagedSessionKey): void {
    if (
      key.tenantId !== this.workspace.tenantId ||
      key.workspaceId !== this.workspace.workspaceId
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
  }

  private connection(
    operation: Operation,
    control: Exclude<ManagedMcpControl, ManagedMcpConfigure>,
  ): Connection {
    if (!('serverId' in control) || !('connectionGeneration' in control))
      throw new ManagedMcpError('managed_mcp_invalid');
    const connection = this.connections.get(
      bindingKey(
        operation.runtimeSessionId,
        control.serverId,
        control.serverRevision,
        control.connectionGeneration,
      ),
    );
    if (
      !connection ||
      (connection.closed && control.kind !== 'mcp-release') ||
      scope(connection.sessionKey) !== scope(control.sessionKey) ||
      !('connectionGeneration' in control) ||
      connection.generation !== control.connectionGeneration
    )
      throw new ManagedMcpError('managed_mcp_binding_conflict');
    if (
      'grant' in control &&
      (control.kind !== 'mcp-invoke' || control.request.kind === 'tool_call') &&
      control.grant.operationId !== connection.configurationOperationId
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    connection.lastUsedAt = Date.now();
    return connection;
  }

  // Synchronous so that a configure under quota registers its connection
  // before any concurrent configure can pass the same check.
  private quotaVictim(runtimeSessionId: string): Connection | undefined {
    const live = [...this.connections.values()].filter(
      (entry) => !entry.closed,
    );
    if (live.length < MANAGED_MCP_MAX_CONNECTIONS) return undefined;
    const idleBefore = Date.now() - EVICTION_IDLE_MS;
    const victim = live
      .filter(
        (entry) =>
          entry.runtimeSessionId !== runtimeSessionId &&
          entry.pending.size === 0 &&
          entry.lastUsedAt <= idleBefore,
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim) throw new ManagedMcpError('managed_mcp_connection_quota');
    return victim;
  }

  // Stdio needs no probe: a dead process has already closed its connection.
  private async revalidate(connection: Connection): Promise<void> {
    if (connection.definition.transport === 'stdio') return;
    try {
      await connection.client.ping({ timeout: REVALIDATE_TIMEOUT_MS });
    } catch (error) {
      if (objectOrUndefined(error)?.['code'] === -32601) return;
      connection.retiring = true;
      if (connection.pending.size === 0)
        await this.closeConnection(connection).catch(() => undefined);
      throw new ManagedMcpError('managed_mcp_retiring');
    }
  }

  private async configureOrMaintain(
    operation: Operation,
    directory: string | undefined,
  ): Promise<void> {
    const control = operation.control;
    if (!control) return;
    if (control.kind === 'mcp-configure') {
      const definition = (
        this.sessionDefinitions.get(control.sessionKey.sessionId) ??
        this.definitions
      ).servers.find(
        (item) =>
          item.tenantId === control.sessionKey.tenantId &&
          item.workspaceId === control.sessionKey.workspaceId &&
          item.serverId === control.serverId &&
          item.serverRevision === control.serverRevision,
      );
      if (
        !definition ||
        definition.definitionDigest !== control.definitionDigest
      )
        throw new ManagedMcpError('managed_mcp_definition_unavailable');
      const siblings = [...this.connections.values()].filter(
        (entry) =>
          entry.runtimeSessionId === operation.runtimeSessionId &&
          entry.definition.serverId === control.serverId,
      );
      if (
        siblings.some(
          (entry) =>
            entry.configRevision >= control.configRevision ||
            entry.definition.serverRevision > control.serverRevision,
        )
      )
        throw new ManagedMcpError('managed_mcp_revision_conflict');
      for (
        let victim = this.quotaVictim(operation.runtimeSessionId);
        victim;
        victim = this.quotaVictim(operation.runtimeSessionId)
      )
        await this.closeConnection(victim).catch(() => {
          throw new ManagedMcpError('managed_mcp_connection_quota');
        });
      const transport =
        definition.transport === 'stdio'
          ? this.extensionProcesses
            ? new ManagedExtensionStdioTransport(this.extensionProcesses, {
                sessionId: control.sessionKey.sessionId,
                configRevision: control.configRevision,
                executable: definition.command!,
                args: definition.args ?? [],
                env: managedExtensionEnvironment(
                  process.env,
                  directory!,
                  definition.env,
                  this.extensionEnvironmentOptions,
                ),
                cwd: directory!,
              })
            : (() => {
                const env = {
                  ...Object.fromEntries(
                    DEFAULT_INHERITED_ENV_VARS.map((key) => [key, '']),
                  ),
                  PATH: process.env['PATH'] ?? '',
                  HOME: directory!,
                  USERPROFILE: directory!,
                  ...(process.env['SystemRoot']
                    ? { SYSTEMROOT: process.env['SystemRoot'] }
                    : {}),
                  ...definition.env,
                };
                // Windows keeps the SDK transport: its cross-spawn launch still
                // resolves .cmd/.bat command shims, which the native launcher
                // does not. Containment on Windows is unchanged.
                if (process.platform === 'win32')
                  return new StdioClientTransport({
                    command: definition.command!,
                    args: definition.args,
                    cwd: directory!,
                    stderr: 'pipe',
                    env,
                  });
                const launch = launchManagedStdio(
                  definition.command!,
                  definition.args ?? [],
                  env,
                );
                return new StdioClientTransport({
                  command: launch.executable,
                  args: launch.args,
                  cwd: directory!,
                  stderr: 'pipe',
                  env: launch.env,
                });
              })()
          : definition.transport === 'streamable-http'
            ? new StreamableHTTPClientTransport(new URL(definition.url!), {
                requestInit: { headers: definition.headers, redirect: 'error' },
              })
            : new SSEClientTransport(new URL(definition.url!), {
                requestInit: { headers: definition.headers, redirect: 'error' },
                eventSourceInit: {
                  fetch: (url, init) =>
                    fetch(url, {
                      ...init,
                      redirect: 'error',
                    }),
                },
              });
      const client = new Client(
        { name: 'qwen-managed-mcp', version: '1' },
        { capabilities: {} },
      );
      if (transport instanceof StdioClientTransport)
        transport.stderr?.on('data', () => undefined);
      let confirmClose: () => void = () => undefined;
      const closeDone = new Promise<void>((resolve) => {
        confirmClose = resolve;
      });
      const connection: Connection = {
        runtimeSessionId: operation.runtimeSessionId,
        sessionKey: control.sessionKey,
        definition,
        client,
        transport,
        pending: new Map(),
        drained: new Set(),
        closeDone,
        configRevision: control.configRevision,
        configurationOperationId: control.grant.operationId,
        generation: ++this.generation,
        catalogChanges: { tools: 0, resources: 0, prompts: 0 },
        lastUsedAt: Date.now(),
        retiring: false,
        closed: false,
      };
      operation.connection = connection;
      this.connections.set(
        bindingKey(
          operation.runtimeSessionId,
          control.serverId,
          control.serverRevision,
          connection.generation,
        ),
        connection,
      );
      client.onclose = () => {
        connection.closed = true;
        confirmClose();
        for (const pending of connection.pending.values())
          this.unknown(pending, 'managed_mcp_connection_lost');
      };
      client.onerror = () => {
        connection.retiring = true;
        if (connection.pending.size === 0)
          void this.closeConnection(connection).catch(() => undefined);
      };
      try {
        const discoveryDeadline =
          connection.definition.discoveryTimeoutMs !== undefined
            ? Date.now() + connection.definition.discoveryTimeoutMs
            : undefined;
        await client.connect(transport, {
          timeout: Math.max(1, this.discoveryBudgetMs(discoveryDeadline)),
        });
        const onmessage = transport.onmessage!;
        transport.onmessage = (
          message: import('@modelcontextprotocol/sdk/types.js').JSONRPCMessage,
        ) => {
          if ('method' in message) {
            const changed = {
              'notifications/tools/list_changed': 'tools',
              'notifications/resources/list_changed': 'resources',
              'notifications/prompts/list_changed': 'prompts',
            } as const;
            const kind = Object.hasOwn(changed, message.method)
              ? changed[message.method as keyof typeof changed]
              : undefined;
            if (kind) {
              connection.catalogChanges[kind]++;
              if (connection.catalog)
                connection.catalog = {
                  ...connection.catalog,
                  catalogRevision: connection.catalog.catalogRevision + 1,
                  discovery: {
                    ...connection.catalog.discovery,
                    [kind]: 'stale',
                  },
                };
            }
          }
          if (
            'id' in message &&
            typeof message.id === 'string' &&
            !('method' in message)
          ) {
            const pending = connection.pending.get(message.id);
            if (pending) this.receive(pending, message);
            return;
          }
          onmessage(message);
        };
        await this.discover(connection, discoveryDeadline);
        for (const sibling of siblings) {
          sibling.retiring = true;
          if (sibling.pending.size === 0)
            await this.closeConnection(sibling).catch(() => undefined);
        }
        this.settled(operation, { catalog: connection.catalog! });
      } catch {
        try {
          await this.closeConnection(connection);
        } catch {
          this.unknown(operation, 'managed_mcp_drain_unknown');
          return;
        }
        throw new ManagedMcpError('managed_mcp_connection_failed');
      }
    } else if (control.kind === 'mcp-discover') {
      const connection = this.connection(operation, control);
      if (connection.retiring)
        throw new ManagedMcpError('managed_mcp_retiring');
      if (control.revalidate) await this.revalidate(connection);
      if (
        !connection.catalog ||
        Object.values(connection.catalog.discovery).some(
          (state) => state === 'stale' || state === 'failed',
        )
      ) {
        await this.discover(connection);
      }
      this.settled(operation, { catalog: connection.catalog! });
    } else if (control.kind === 'mcp-release') {
      const connection = this.connection(operation, control);
      connection.retiring = true;
      operation.timer = setTimeout(
        () => this.unknown(operation, 'managed_mcp_drain_unknown'),
        TIMEOUT_MS,
      );
      while (connection.pending.size > 0) {
        await new Promise<void>((resolve) => connection.drained.add(resolve));
      }
      try {
        await this.closeConnection(connection);
      } catch {
        this.unknown(operation, 'managed_mcp_drain_unknown');
        void connection.closeDone.then(() => {
          connection.releaseConfirmed = true;
          this.settled(operation, { response: { released: true } });
        });
        return;
      }
      connection.releaseConfirmed = true;
      this.settled(operation, { response: { released: true } });
    }
  }

  private discoveryBudgetMs(deadline: number | undefined): number {
    return deadline === undefined ? TIMEOUT_MS : deadline - Date.now();
  }

  private async discover(
    connection: Connection,
    deadline?: number,
  ): Promise<void> {
    connection.catalogWork = (connection.catalogWork ?? Promise.resolve()).then(
      () => {
        const effectiveDeadline =
          deadline ??
          (connection.definition.discoveryTimeoutMs !== undefined
            ? Date.now() + connection.definition.discoveryTimeoutMs
            : undefined);
        return this.refreshCatalog(connection, effectiveDeadline);
      },
    );
    return connection.catalogWork;
  }

  private async refreshCatalog(
    connection: Connection,
    deadline?: number,
  ): Promise<void> {
    const previous = connection.catalog;
    const changes = { ...connection.catalogChanges };
    const lists = await Promise.all([
      this.list(connection.client, 'tools', ListToolsResultSchema, deadline),
      this.list(
        connection.client,
        'resources',
        ListResourcesResultSchema,
        deadline,
      ),
      this.list(
        connection.client,
        'prompts',
        ListPromptsResultSchema,
        deadline,
      ),
    ]);
    const values = lists.map((result, index) =>
      result.state === 'failed' &&
      previous &&
      [
        previous.discovery.tools,
        previous.discovery.resources,
        previous.discovery.prompts,
      ][index] !== 'failed'
        ? {
            values: [previous.tools, previous.resources, previous.prompts][
              index
            ],
            state: 'stale' as const,
          }
        : result,
    );
    const description =
      typeof connection.definition.description === 'string' &&
      connection.definition.description.trim().length > 0
        ? connection.definition.description
        : undefined;
    const tools = values[0].values as ManagedMcpCatalog['tools'];
    const includeTools = connection.definition.includeTools;
    const allowed =
      includeTools === undefined ? undefined : new Set(includeTools);
    const catalog: ManagedMcpCatalog = {
      serverId: connection.definition.serverId,
      serverRevision: connection.definition.serverRevision,
      definitionDigest: connection.definition.definitionDigest,
      configRevision: connection.configRevision,
      connectionGeneration: connection.generation,
      catalogRevision: connection.catalog?.catalogRevision ?? 0,
      ...(description !== undefined ? { description } : {}),
      tools: allowed ? tools.filter((tool) => allowed.has(tool.name)) : tools,
      resources: values[1].values as ManagedMcpCatalog['resources'],
      prompts: values[2].values as ManagedMcpCatalog['prompts'],
      discovery: {
        tools:
          changes.tools === connection.catalogChanges.tools
            ? values[0].state
            : 'stale',
        resources:
          changes.resources === connection.catalogChanges.resources
            ? values[1].state
            : 'stale',
        prompts:
          changes.prompts === connection.catalogChanges.prompts
            ? values[2].state
            : 'stale',
      },
    };
    if (fingerprint(catalog) !== fingerprint(connection.catalog ?? null))
      connection.catalog = {
        ...catalog,
        catalogRevision: catalog.catalogRevision + 1,
      };
  }

  private async list(
    client: Client,
    kind: 'tools' | 'resources' | 'prompts',
    schema:
      | typeof ListToolsResultSchema
      | typeof ListResourcesResultSchema
      | typeof ListPromptsResultSchema,
    deadline?: number,
  ) {
    const values: Array<Record<string, unknown>> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        if (cursors.size >= MAX_CATALOG_PAGES) throw new Error('pages');
        const timeout = this.discoveryBudgetMs(deadline);
        if (timeout <= 0) throw new Error('discovery_timeout');
        const result = await client.request(
          { method: `${kind}/list`, params: cursor ? { cursor } : {} },
          schema,
          { timeout },
        );
        const entries = (result as Record<string, unknown>)[kind] as Array<
          Record<string, unknown>
        >;
        for (const entry of entries) {
          const fields =
            kind === 'tools'
              ? ['name', 'description', 'inputSchema']
              : kind === 'resources'
                ? ['name', 'uri', 'description', 'mimeType']
                : ['name', 'description', 'arguments'];
          const value = Object.fromEntries(
            fields
              .filter((name) => entry[name] !== undefined)
              .map((name) => [name, entry[name]]),
          );
          if (
            Buffer.byteLength(JSON.stringify([...values, value])) >
            MAX_CATALOG_CATEGORY_BYTES
          )
            throw new Error('limit');
          values.push(value);
        }
        cursor = result.nextCursor as string | undefined;
        if (cursor && cursors.has(cursor)) throw new Error('cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return { values, state: 'complete' as const };
    } catch (error) {
      if (objectOrUndefined(error)?.['code'] === -32601 && values.length === 0)
        return { values, state: 'complete' as const };
      return {
        values,
        state: values.length > 0 ? ('partial' as const) : ('failed' as const),
      };
    }
  }

  private invoke(operation: Operation, control: ManagedMcpInvoke): void {
    let connection: Connection;
    try {
      connection = this.connection(operation, control);
      const catalog = connection.catalog;
      if (
        connection.retiring ||
        !catalog ||
        catalog.configRevision !== control.configRevision ||
        catalog.catalogRevision !== control.catalogRevision
      )
        throw new ManagedMcpError('managed_mcp_catalog_conflict');
      const request = control.request;
      const permitted =
        request.kind === 'tool_call'
          ? ['complete', 'partial'].includes(catalog.discovery.tools) &&
            catalog.tools.some((tool) => tool.name === request.name)
          : request.kind === 'resource_read'
            ? ['complete', 'partial'].includes(catalog.discovery.resources) &&
              catalog.resources.some((resource) => resource.uri === request.uri)
            : ['complete', 'partial'].includes(catalog.discovery.prompts) &&
              catalog.prompts.some((prompt) => prompt.name === request.name);
      if (!permitted)
        throw new ManagedMcpError('managed_mcp_capability_unavailable');
      if (
        [...this.connections.values()].reduce(
          (count, entry) =>
            count +
            (entry.closed
              ? 0
              : [...entry.pending.values()].filter(
                  (pending) => pending.awaitingReply,
                ).length),
          0,
        ) >= MAX_INFLIGHT
      )
        throw new ManagedMcpError('managed_mcp_inflight_quota');
      operation.connection = connection;
      operation.awaitingReply = true;
      connection.pending.set(control.operationId, operation);
      operation.timer = setTimeout(
        () => this.unknown(operation, 'managed_mcp_timeout'),
        connection.definition.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      const method =
        request.kind === 'tool_call'
          ? 'tools/call'
          : request.kind === 'resource_read'
            ? 'resources/read'
            : 'prompts/get';
      const params =
        request.kind === 'resource_read'
          ? { uri: request.uri }
          : { name: request.name, arguments: request.arguments };
      void connection.transport
        .send({ jsonrpc: '2.0', id: control.operationId, method, params })
        .catch(() => this.unknown(operation, 'managed_mcp_send_unknown'));
    } catch (error) {
      this.settled(operation, {
        error: {
          code:
            error instanceof ManagedMcpError
              ? error.code
              : 'managed_mcp_invalid',
        },
      });
    }
  }

  private receive(
    operation: Operation,
    message: { result?: unknown; error?: unknown },
  ): void {
    operation.awaitingReply = false;
    const control = operation.control as ManagedMcpInvoke | undefined;
    if (!control) return;
    if (message.error !== undefined) {
      this.settled(operation, { error: { code: 'managed_mcp_remote_error' } });
    } else {
      try {
        const schema =
          control.request.kind === 'tool_call'
            ? CallToolResultSchema
            : control.request.kind === 'resource_read'
              ? ReadResourceResultSchema
              : GetPromptResultSchema;
        const result = schema.parse(message.result);
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
          this.settled(operation, {
            error: { code: 'managed_mcp_output_limit' },
          });
          return;
        }
        this.settled(operation, {
          response: result as Record<string, unknown>,
        });
      } catch {
        this.unknown(operation, 'managed_mcp_response_invalid');
      }
    }
  }

  private isRecoverableConfigure(operation: Operation): boolean {
    if (operation.kind !== 'mcp-configure') return false;
    const catalog = operation.view.catalog;
    if (!catalog || operation.view.state !== 'settled') return false;
    const connection = this.connections.get(
      bindingKey(
        operation.runtimeSessionId,
        catalog.serverId,
        catalog.serverRevision,
        catalog.connectionGeneration,
      ),
    );
    if (!connection || connection.releaseConfirmed || connection.closed)
      return false;
    // Keep only the newest generation for this session/server so superseded
    // configurations do not retain their catalog receipts indefinitely.
    return ![...this.connections.values()].some(
      (other) =>
        other !== connection &&
        other.catalog !== undefined &&
        other.runtimeSessionId === connection.runtimeSessionId &&
        other.definition.serverId === connection.definition.serverId &&
        other.generation > connection.generation,
    );
  }

  private pruneSettledOperations(): void {
    if (this.operations.size < MAX_OPERATIONS) return;
    for (const [opKey, entry] of this.operations) {
      if (this.operations.size < MAX_OPERATIONS) break;
      // Only evict settled receipts; running and outcome_unknown entries may
      // still represent unsettled extension holds or slow-release closes.
      if (entry.view.state !== 'settled') continue;
      // Keep configuration receipts whose connection is still recoverable
      // (e.g. a parked session) queryable so HostedMcpSession.install can
      // compare the original catalog and revalidate the same connection.
      if (this.isRecoverableConfigure(entry)) continue;
      // Preserve a compact fingerprint tombstone so retries never re-execute;
      // every settled `mcp-release` outcome (including error settlements such
      // as `managed_mcp_binding_conflict`) and raw resource/prompt operation
      // keeps its replay view in a separate bounded store so a flood of tool
      // calls cannot discard a result HostedMcpSession still needs to persist.
      const replayView =
        entry.kind === 'mcp-release' || entry.rawOperation
          ? entry.view
          : undefined;
      this.evictedOperations.set(opKey, {
        runtimeSessionId: entry.runtimeSessionId,
        fingerprint: entry.fingerprint,
      });
      while (this.evictedOperations.size > MAX_EVICTED_OPERATIONS) {
        const oldestKey = this.evictedOperations.keys().next().value;
        if (oldestKey === undefined) break;
        this.evictedOperations.delete(oldestKey);
      }
      if (replayView) {
        this.rememberEvictedReplay(
          opKey,
          entry.runtimeSessionId,
          entry.fingerprint,
          replayView,
        );
      }
      this.operations.delete(opKey);
    }
  }

  private ensureReplaySpool(): string | undefined {
    if (this.replaySpoolDirectory) return this.replaySpoolDirectory;
    try {
      this.replaySpoolDirectory = mkdtempSync(
        join(tmpdir(), 'qwen-mcp-replay-'),
      );
    } catch {
      return undefined;
    }
    return this.replaySpoolDirectory;
  }

  private spillReplay(
    opKey: string,
    entry: {
      runtimeSessionId: string;
      fingerprint: string;
      view?: ManagedMcpOperationView;
      path?: string;
      readonly bytes: number;
    },
  ): boolean {
    if (!entry.view) return false;
    const directory = this.ensureReplaySpool();
    if (directory === undefined) return false;
    const file = join(
      directory,
      `${createHash('sha256').update(opKey, 'utf8').digest('hex')}.json`,
    );
    try {
      writeFileSync(file, JSON.stringify(entry.view), { mode: 0o600 });
    } catch {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup for a partially written spool file.
      }
      return false;
    }
    this.evictedReplayBytes -= entry.bytes;
    entry.view = undefined;
    entry.path = file;
    this.spooledReplayBytes += entry.bytes;
    return true;
  }

  private removeEvictedReplay(opKey: string): void {
    const entry = this.evictedReplays.get(opKey);
    if (!entry) return;
    this.evictedReplays.delete(opKey);
    if (entry.view) this.evictedReplayBytes -= entry.bytes;
    else if (entry.path) {
      this.spooledReplayBytes -= entry.bytes;
      try {
        rmSync(entry.path, { force: true });
      } catch {
        // Best-effort cleanup; close() retries the spool directory later.
      }
    }
  }

  private enforceSpoolBudget(): void {
    while (this.spooledReplayBytes > MAX_SPOOLED_REPLAY_BYTES) {
      let victim: string | undefined;
      for (const [opKey, entry] of this.evictedReplays) {
        if (entry.path) {
          victim = opKey;
          break;
        }
      }
      if (victim === undefined) break;
      this.removeEvictedReplay(victim);
    }
  }

  private replayView(entry: {
    view?: ManagedMcpOperationView;
    path?: string;
  }): ManagedMcpOperationView | undefined {
    if (entry.view) return entry.view;
    if (!entry.path) return undefined;
    try {
      return JSON.parse(
        readFileSync(entry.path, 'utf8'),
      ) as ManagedMcpOperationView;
    } catch {
      return undefined;
    }
  }

  private rememberEvictedReplay(
    opKey: string,
    runtimeSessionId: string,
    fingerprint: string,
    view: ManagedMcpOperationView,
  ): void {
    if (this.evictedReplays.has(opKey)) this.removeEvictedReplay(opKey);
    const cloned = structuredClone(view);
    const bytes = Buffer.byteLength(JSON.stringify(cloned));
    if (bytes > MAX_EVICTED_REPLAY_BYTES) return;
    let spoolUnavailable = false;
    while (this.evictedReplays.size > 0) {
      if (this.evictedReplays.size >= MAX_EVICTED_REPLAY_ENTRIES) {
        const oldestKey = this.evictedReplays.keys().next().value;
        if (oldestKey === undefined) break;
        this.removeEvictedReplay(oldestKey);
        continue;
      }
      if (this.evictedReplayBytes + bytes <= MAX_EVICTED_REPLAY_BYTES) break;
      let spilled = false;
      if (!spoolUnavailable) {
        for (const [oldestKey, oldest] of this.evictedReplays) {
          if (!oldest.view) continue;
          spilled = this.spillReplay(oldestKey, oldest);
          if (!spilled) spoolUnavailable = true;
          break;
        }
      }
      if (!spilled) {
        let victimKey: string | undefined;
        for (const [oldestKey, oldest] of this.evictedReplays) {
          if (oldest.view) {
            victimKey = oldestKey;
            break;
          }
        }
        if (victimKey === undefined) break;
        this.removeEvictedReplay(victimKey);
      }
    }
    this.evictedReplays.set(opKey, {
      runtimeSessionId,
      fingerprint,
      view: cloned,
      bytes,
    });
    this.evictedReplayBytes += bytes;
    this.enforceSpoolBudget();
  }

  private settled(
    operation: Operation,
    result: Pick<ManagedMcpOperationView, 'catalog' | 'response' | 'error'>,
  ): void {
    if (operation.timer) {
      clearTimeout(operation.timer);
      operation.timer = undefined;
    }
    const connection = operation.connection;
    connection?.pending.delete(operation.operationId);
    if (connection) connection.lastUsedAt = Date.now();
    if (connection?.pending.size === 0) {
      for (const resolve of connection.drained) resolve();
      connection.drained.clear();
      if (connection.retiring && !connection.closed)
        void this.closeConnection(connection).catch(() => undefined);
    }
    operation.connection = undefined;
    operation.control = undefined;
    operation.view = {
      operationId: operation.operationId,
      state: 'settled',
      ...result,
    };
    operation.resolve();
  }

  private unknown(operation: Operation, code: string): void {
    if (operation.view.state === 'settled') return;
    if (operation.timer) {
      clearTimeout(operation.timer);
      operation.timer = undefined;
    }
    operation.view = {
      operationId: operation.operationId,
      state: 'outcome_unknown',
      error: { code },
    };
    operation.resolve();
  }

  private closeConnection(connection: Connection): Promise<void> {
    if (connection.closed) return Promise.resolve();
    connection.closing ??= this.drainConnection(connection).finally(() => {
      connection.closing = undefined;
    });
    return connection.closing;
  }

  private async drainConnection(connection: Connection): Promise<void> {
    connection.retiring = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if (connection.transport instanceof StreamableHTTPClientTransport) {
            let terminationTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              // Remote session deletion is advisory once all requests settled.
              await Promise.race([
                connection.transport.terminateSession().catch(() => undefined),
                new Promise<void>((resolve) => {
                  terminationTimer = setTimeout(resolve, 1_000);
                }),
              ]);
            } finally {
              if (terminationTimer) clearTimeout(terminationTimer);
            }
          }
          await connection.client.close();
          await connection.closeDone;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ManagedMcpError('managed_mcp_drain_unknown')),
            5_000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function objectOrUndefined(
  value: unknown,
): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}
