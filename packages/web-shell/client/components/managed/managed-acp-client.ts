import type { JavaManagedAgentClientOptions } from './java-managed-agent-client';
import { nextFrameBoundary, parseEventFrameFields } from './managed-sse-fields';

type RpcObject = Record<string, unknown>;
type RpcId = string | number;

const DEFAULT_RECONNECT_DELAYS_MS = [200, 600, 1500] as const;
const WS_CONNECT_TIMEOUT_MS = 10_000;
const WS_AUTH_SUBPROTOCOL = 'qwen-ws';
const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';
const WS_READY_STATE_OPEN = 1;

export type ManagedAcpTransportMode = 'http' | 'ws' | 'auto';

export interface ManagedAcpCapabilities {
  loadSession: boolean;
  imagePrompt: boolean;
  embeddedContextPrompt: boolean;
  clientMcpOverWs: boolean;
  qwenMethods: readonly string[];
}

export interface ManagedAcpModelOption {
  modelId: string;
  label: string;
}

export interface ManagedAcpModeOption {
  modeId: string;
  label: string;
}

export interface ManagedAcpConfigState {
  models: readonly ManagedAcpModelOption[];
  currentModelId?: string;
  modes: readonly string[];
  modeOptions: readonly ManagedAcpModeOption[];
  currentModeId?: string;
}

export interface ManagedAcpSessionState extends ManagedAcpConfigState {
  sessionId: string;
  activeTurn: boolean;
}

export interface ManagedAcpQuestionOption {
  id: string;
  label: string;
  description: string;
  recommended?: boolean;
}

export interface ManagedAcpQuestion {
  id: string;
  question: string;
  header: string;
  multiSelect: boolean;
  options: ManagedAcpQuestionOption[];
}

export interface ManagedAcpQuestionAnswer {
  questionId: string;
  optionIds?: readonly string[];
  text?: string;
}

export interface ManagedAcpPermission {
  id: RpcId;
  requestId?: string;
  sessionId?: string;
  toolCallId: string;
  toolName?: string;
  toolKind?: string;
  title?: string;
  interactionKind?: 'permission' | 'user_question';
  questions?: readonly ManagedAcpQuestion[];
  options: { optionId: string; name: string; kind: string }[];
  text?: string;
}

export type ManagedAcpNotify =
  | {
      kind: 'permission_resolved';
      sessionId: string;
      requestId: string;
      state?: string;
    }
  | {
      kind: 'session_closed';
      sessionId: string;
      reason?: string;
    }
  | {
      kind: 'state_resync_required';
      sessionId: string;
      reason?: string;
    }
  | {
      kind: 'stream_error';
      sessionId: string;
      error: string;
    };

export type ManagedAcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | {
      type: 'resource';
      resource: { uri: string; mimeType: string; text: string };
    };

export interface ManagedAcpContextUsage {
  inputTokens: number;
  contextWindowSize: number;
  modelName?: string;
}

export type ManagedAcpLifecycleAction =
  | 'close'
  | 'archive'
  | 'unarchive'
  | 'delete';

export type ManagedAcpTurnState = 'running' | 'idle' | 'failed';

export interface ManagedAcpWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ManagedAcpClientOptions extends JavaManagedAgentClientOptions {
  transport?: ManagedAcpTransportMode;
  webSocketFactory?: (
    url: string,
    protocols: string[],
  ) => ManagedAcpWebSocketLike;
  reconnectDelaysMs?: readonly number[];
  onCapabilities?(capabilities: ManagedAcpCapabilities): void;
  onSessionState?(state: ManagedAcpSessionState): void;
  onUpdate(sessionId: string, update: RpcObject): void;
  onPermission(permission: ManagedAcpPermission): void;
  onNotify?(notify: ManagedAcpNotify): void;
  onMcpFrame?(frame: RpcObject): void;
  onTurnState?(sessionId: string, state: ManagedAcpTurnState): void;
  onDisconnect(sessionId: string | undefined, error: Error): void;
}

type PendingReply = {
  sessionId: string | undefined;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

type Connection = {
  mode: 'http' | 'ws';
  abort: AbortController;
  id?: string;
  ws?: ManagedAcpWebSocketLike;
  capabilities?: ManagedAcpCapabilities;
  sessionId?: string;
  loadingSessionId?: string;
  adoptedTurnActive: boolean;
  promptPost?: Promise<unknown>;
  pending: Map<number, PendingReply>;
};

class AcpHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class AcpProtocolError extends Error {}

class AcpWsFallbackError extends Error {}

function object(value: unknown): RpcObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RpcObject)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function errorValue(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isTerminalReconnectError(error: unknown): boolean {
  return (
    error instanceof AcpHttpError &&
    (error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 409 ||
      error.status === 410)
  );
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(errorValue(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(errorValue(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseCapabilities(
  agentCapabilities: RpcObject | undefined,
): ManagedAcpCapabilities {
  const promptCaps = object(agentCapabilities?.['promptCapabilities']);
  const qwenMeta = object(object(agentCapabilities?.['_meta'])?.['qwen']);
  const rawMethods = qwenMeta?.['methods'];
  const qwenMethods = Array.isArray(rawMethods)
    ? rawMethods.filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.length > 0,
      )
    : [];
  return {
    loadSession: agentCapabilities?.['loadSession'] === true,
    imagePrompt: promptCaps?.['image'] === true,
    embeddedContextPrompt: promptCaps?.['embeddedContext'] === true,
    clientMcpOverWs: qwenMeta?.['clientMcpOverWs'] === true,
    qwenMethods,
  };
}

export function parseManagedAcpConfigState(
  payload: RpcObject | undefined,
): ManagedAcpConfigState {
  const models: ManagedAcpModelOption[] = [];
  const seenModels = new Set<string>();
  let currentModelId: string | undefined;
  const modes: string[] = [];
  const modeOptions: ManagedAcpModeOption[] = [];
  const modeIndexById = new Map<string, number>();
  let currentModeId: string | undefined;

  const upsertMode = (id: string, explicitLabel?: string) => {
    const existingIndex = modeIndexById.get(id);
    if (existingIndex === undefined) {
      modeIndexById.set(id, modeOptions.length);
      modes.push(id);
      modeOptions.push({ modeId: id, label: explicitLabel ?? id });
    } else if (explicitLabel && modeOptions[existingIndex]?.label === id) {
      modeOptions[existingIndex] = { modeId: id, label: explicitLabel };
    }
  };

  const rawOptions = payload?.['configOptions'];
  if (Array.isArray(rawOptions)) {
    for (const entry of rawOptions) {
      const opt = object(entry);
      if (!opt) continue;
      const category = opt['category'];
      const choices = Array.isArray(opt['options']) ? opt['options'] : [];
      if (category === 'model') {
        const current = nonEmptyString(opt['currentValue']);
        if (current) currentModelId = current;
        for (const choice of choices) {
          const item = object(choice);
          const id = nonEmptyString(item?.['value']);
          if (!id || seenModels.has(id)) continue;
          seenModels.add(id);
          models.push({
            modelId: id,
            label: nonEmptyString(item?.['name']) ?? id,
          });
        }
      } else if (category === 'mode') {
        const current = nonEmptyString(opt['currentValue']);
        if (current) currentModeId = current;
        for (const choice of choices) {
          const item = object(choice);
          const id = nonEmptyString(item?.['value']);
          if (!id) continue;
          upsertMode(id, nonEmptyString(item?.['name']));
        }
      }
    }
  }

  const rawModels = object(payload?.['models']);
  if (rawModels) {
    if (!currentModelId) {
      currentModelId = nonEmptyString(rawModels['currentModelId']);
    }
    const available = rawModels['availableModels'];
    if (Array.isArray(available)) {
      for (const entry of available) {
        const item = object(entry);
        const id = nonEmptyString(item?.['id'] ?? item?.['modelId']);
        if (!id || seenModels.has(id)) continue;
        seenModels.add(id);
        models.push({
          modelId: id,
          label: nonEmptyString(item?.['name'] ?? item?.['label']) ?? id,
        });
      }
    }
  }

  const rawModes = object(payload?.['modes']);
  if (rawModes) {
    if (!currentModeId) {
      currentModeId = nonEmptyString(rawModes['currentModeId']);
    }
    const available = rawModes['availableModes'];
    if (Array.isArray(available)) {
      for (const entry of available) {
        const item = object(entry);
        const id = nonEmptyString(item?.['id'] ?? item?.['modeId']);
        if (!id) continue;
        upsertMode(id, nonEmptyString(item?.['name'] ?? item?.['label']));
      }
    }
  }

  return {
    models,
    ...(currentModelId ? { currentModelId } : {}),
    modes,
    modeOptions,
    ...(currentModeId ? { currentModeId } : {}),
  };
}

function parseQuestions(raw: unknown): ManagedAcpQuestion[] {
  if (!Array.isArray(raw)) return [];
  const questions: ManagedAcpQuestion[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = object(raw[index]);
    const prompt = nonEmptyString(entry?.['question']);
    if (!entry || !prompt) continue;
    const id = nonEmptyString(entry['id']) ?? String(index);
    const header = nonEmptyString(entry['header']) ?? `Q${index + 1}`;
    const rawOptions = Array.isArray(entry['options']) ? entry['options'] : [];
    const options: ManagedAcpQuestionOption[] = [];
    for (const candidate of rawOptions) {
      const option = object(candidate);
      const label = nonEmptyString(option?.['label']);
      if (!option || !label) continue;
      options.push({
        id: nonEmptyString(option['id']) ?? label,
        label,
        description:
          typeof option['description'] === 'string'
            ? option['description']
            : '',
        ...(option['recommended'] === true ? { recommended: true } : {}),
      });
    }
    questions.push({
      id,
      question: prompt,
      header,
      multiSelect: entry['multiSelect'] === true,
      options,
    });
  }
  return questions;
}

export class ManagedAcpClient {
  private readonly endpoint: string;
  private readonly wsEndpoint: string;
  private readonly ticketEndpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly reconnectDelaysMs: readonly number[];
  private readonly transportMode: ManagedAcpTransportMode;
  private readonly mcpFrameListeners = new Set<(frame: RpcObject) => void>();
  private connection: Connection | undefined;
  private nextId = 1;

  constructor(private readonly options: ManagedAcpClientOptions) {
    const base = new URL(
      options.baseUrl,
      globalThis.location?.origin ?? 'http://localhost',
    );
    const basePath = base.pathname.replace(/\/+$/, '');
    base.hash = '';
    base.search = '';
    const acpUrl = new URL(base.toString());
    acpUrl.pathname = `${basePath}/acp`;
    this.endpoint = acpUrl.toString();

    const wsUrl = new URL(acpUrl.toString());
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    this.wsEndpoint = wsUrl.toString();

    const ticketUrl = new URL(base.toString());
    const ticketBasePath = basePath.endsWith('/managed')
      ? basePath.slice(0, -'/managed'.length)
      : basePath;
    ticketUrl.pathname = `${ticketBasePath}/api/agent/web-shell/v1/acp/ticket`;
    this.ticketEndpoint = ticketUrl.toString();

    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.reconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.transportMode = options.transport ?? 'http';
  }

  getCapabilities(): ManagedAcpCapabilities | undefined {
    return this.connection?.capabilities;
  }

  getActiveTransport(): 'http' | 'ws' | undefined {
    const connection = this.connection;
    if (!connection || connection.abort.signal.aborted) return undefined;
    return connection.mode;
  }

  subscribeMcpFrames(listener: (frame: RpcObject) => void): () => void {
    this.mcpFrameListeners.add(listener);
    return () => {
      this.mcpFrameListeners.delete(listener);
    };
  }

  async probeCapabilities(
    signal?: AbortSignal,
  ): Promise<ManagedAcpCapabilities> {
    const abort = new AbortController();
    const onExternalAbort = () =>
      abort.abort(signal?.reason ?? new Error('ACP capability probe aborted.'));
    if (signal?.aborted) {
      onExternalAbort();
    } else {
      signal?.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      abort.abort(new Error('ACP capability probe timed out.'));
    }, WS_CONNECT_TIMEOUT_MS);

    const probeConnection: Connection = {
      mode: this.transportMode === 'ws' ? 'ws' : 'http',
      abort,
      pending: new Map(),
      adoptedTurnActive: false,
    };

    try {
      abort.signal.throwIfAborted();
      if (this.transportMode === 'ws') {
        const ticket = await this.mintWsTicket(probeConnection);
        const ws = await this.connectWs(probeConnection, ticket);
        probeConnection.ws = ws;
        abort.signal.throwIfAborted();
        const initialized = object(
          await this.call(probeConnection, 'initialize', {
            protocolVersion: 1,
            clientCapabilities: { session: { notices: {} } },
          }).result,
        );
        if (initialized?.['protocolVersion'] !== 1) {
          throw new Error('Managed Agent did not initialize ACP v1.');
        }
        return parseCapabilities(object(initialized['agentCapabilities']));
      }

      const id = this.nextId++;
      const response = await this.exchange(probeConnection, 'POST', undefined, {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { session: { notices: {} } },
        },
      });
      const initialized = object(await response.json());
      const result = object(initialized?.['result']);
      probeConnection.id =
        response.headers.get('Acp-Connection-Id') ?? undefined;
      if (initialized?.['id'] !== id || result?.['protocolVersion'] !== 1) {
        throw new Error('Managed Agent did not initialize ACP v1.');
      }
      return parseCapabilities(object(result['agentCapabilities']));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
      const cleanupError = new Error('ACP capability probe finished.');
      if (!probeConnection.abort.signal.aborted) {
        probeConnection.abort.abort(cleanupError);
      }
      for (const pending of probeConnection.pending.values()) {
        pending.reject(cleanupError);
      }
      probeConnection.pending.clear();
      if (probeConnection.ws) {
        const ws = probeConnection.ws;
        probeConnection.ws = undefined;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close(1000, 'ACP capability probe finished.');
        } catch {
          /* already closed */
        }
      } else if (probeConnection.id) {
        void this.exchange(probeConnection, 'DELETE').catch(() => undefined);
      }
    }
  }

  async open(cwd: string, sessionId?: string): Promise<string> {
    this.close();
    const canUseWs =
      this.options.webSocketFactory !== undefined ||
      typeof globalThis.WebSocket === 'function';
    if (this.transportMode === 'ws') {
      return this.openWebSocket(cwd, sessionId);
    }
    if (this.transportMode === 'auto' && canUseWs) {
      try {
        return await this.openWebSocket(cwd, sessionId);
      } catch (error) {
        if (!(error instanceof AcpWsFallbackError)) {
          throw error;
        }
      }
    }
    return this.openHttp(cwd, sessionId);
  }

  private async openHttp(cwd: string, sessionId?: string): Promise<string> {
    const connection: Connection = {
      mode: 'http',
      abort: new AbortController(),
      pending: new Map(),
      loadingSessionId: sessionId,
      adoptedTurnActive: false,
    };
    this.connection = connection;
    try {
      const id = this.nextId++;
      const response = await this.exchange(connection, 'POST', undefined, {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { session: { notices: {} } },
        },
      });
      const initialized = object(await response.json());
      const result = object(initialized?.['result']);
      connection.id = response.headers.get('Acp-Connection-Id') ?? undefined;
      if (
        initialized?.['id'] !== id ||
        result?.['protocolVersion'] !== 1 ||
        !connection.id
      ) {
        throw new Error('Managed Agent did not initialize ACP v1.');
      }
      const capabilities = parseCapabilities(
        object(result['agentCapabilities']),
      );
      connection.capabilities = capabilities;
      this.options.onCapabilities?.(capabilities);

      await this.openStream(connection);
      const { resolvedSessionId, activeTurn, configState } =
        await this.openSessionOnConnection(
          connection,
          capabilities,
          cwd,
          sessionId,
        );
      await this.openStream(connection, resolvedSessionId);
      connection.abort.signal.throwIfAborted();
      this.options.onSessionState?.({
        sessionId: resolvedSessionId,
        activeTurn,
        ...configState,
      });
      if (connection.adoptedTurnActive) {
        this.options.onTurnState?.(resolvedSessionId, 'running');
      }
      return resolvedSessionId;
    } catch (error) {
      this.retire(connection, errorValue(error));
      throw error;
    }
  }

  private async openWebSocket(
    cwd: string,
    sessionId?: string,
  ): Promise<string> {
    const connection: Connection = {
      mode: 'ws',
      abort: new AbortController(),
      pending: new Map(),
      loadingSessionId: sessionId,
      adoptedTurnActive: false,
    };
    this.connection = connection;
    try {
      const ticket = await this.mintWsTicket(connection);
      const ws = await this.connectWs(connection, ticket);
      connection.ws = ws;
      connection.abort.signal.throwIfAborted();

      const initialized = object(
        await this.call(connection, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { session: { notices: {} } },
        }).result,
      );
      if (initialized?.['protocolVersion'] !== 1) {
        throw new Error('Managed Agent did not initialize ACP v1.');
      }
      const capabilities = parseCapabilities(
        object(initialized['agentCapabilities']),
      );
      connection.capabilities = capabilities;
      this.options.onCapabilities?.(capabilities);

      const { resolvedSessionId, activeTurn, configState } =
        await this.openSessionOnConnection(
          connection,
          capabilities,
          cwd,
          sessionId,
        );
      connection.abort.signal.throwIfAborted();
      this.options.onSessionState?.({
        sessionId: resolvedSessionId,
        activeTurn,
        ...configState,
      });
      if (connection.adoptedTurnActive) {
        this.options.onTurnState?.(resolvedSessionId, 'running');
      }
      return resolvedSessionId;
    } catch (error) {
      this.retire(connection, errorValue(error));
      throw error;
    }
  }

  private async openSessionOnConnection(
    connection: Connection,
    capabilities: ManagedAcpCapabilities,
    cwd: string,
    sessionId?: string,
  ): Promise<{
    resolvedSessionId: string;
    activeTurn: boolean;
    configState: ManagedAcpConfigState;
  }> {
    const params = { cwd, mcpServers: [] };
    let activeTurn = false;
    let payload: RpcObject | undefined;
    let resolvedSessionId: string;
    if (sessionId) {
      if (!capabilities.loadSession) {
        throw new Error('Managed Agent does not support loading ACP Sessions.');
      }
      payload = object(
        await this.call(connection, 'session/load', { ...params, sessionId })
          .result,
      );
      activeTurn =
        object(object(payload?.['_meta'])?.['qwen'])?.['activeTurn'] === true;
      resolvedSessionId = sessionId;
    } else {
      payload = object(
        await this.call(connection, 'session/new', params).result,
      );
      if (typeof payload?.['sessionId'] !== 'string') {
        throw new Error('Managed Agent returned no ACP Session ID.');
      }
      resolvedSessionId = payload['sessionId'];
    }
    connection.sessionId = resolvedSessionId;
    connection.loadingSessionId = undefined;
    if (activeTurn) {
      connection.adoptedTurnActive = true;
    }
    return {
      resolvedSessionId,
      activeTurn,
      configState: parseManagedAcpConfigState(payload),
    };
  }

  private async mintWsTicket(connection: Connection): Promise<string> {
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Accept', 'application/json');
    const mintAbort = new AbortController();
    const onConnectionAbort = () =>
      mintAbort.abort(connection.abort.signal.reason);
    if (connection.abort.signal.aborted) {
      onConnectionAbort();
    } else {
      connection.abort.signal.addEventListener('abort', onConnectionAbort, {
        once: true,
      });
    }
    const timeout = setTimeout(() => {
      mintAbort.abort(
        new AcpWsFallbackError('ACP WebSocket ticket request timed out.'),
      );
    }, WS_CONNECT_TIMEOUT_MS);
    let response: Response;
    let onAbortReject: (() => void) | undefined;
    try {
      response = await Promise.race([
        this.fetchImpl(this.ticketEndpoint, {
          method: 'POST',
          headers,
          credentials: this.options.credentials ?? 'include',
          signal: mintAbort.signal,
        }),
        new Promise<never>((_resolve, reject) => {
          onAbortReject = () => reject(errorValue(mintAbort.signal.reason));
          if (mintAbort.signal.aborted) {
            onAbortReject();
          } else {
            mintAbort.signal.addEventListener('abort', onAbortReject, {
              once: true,
            });
          }
        }),
      ]);
    } catch (error) {
      if (
        mintAbort.signal.aborted &&
        mintAbort.signal.reason instanceof AcpWsFallbackError
      ) {
        throw mintAbort.signal.reason;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      connection.abort.signal.removeEventListener('abort', onConnectionAbort);
      if (onAbortReject) {
        mintAbort.signal.removeEventListener('abort', onAbortReject);
      }
    }
    if (!response.ok) {
      const failure = object(await response.json().catch(() => undefined));
      const detail = object(failure?.['error']);
      const message = nonEmptyString(detail?.['message']);
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status >= 500
      ) {
        throw new AcpWsFallbackError(
          message ??
            `ACP WebSocket ticket endpoint returned ${response.status}`,
        );
      }
      throw new AcpHttpError(
        response.status,
        message ?? `ACP WebSocket ticket HTTP ${response.status}`,
      );
    }
    const payload = object(await response.json().catch(() => undefined));
    const ticket = nonEmptyString(payload?.['ticket']);
    if (!ticket) {
      throw new AcpWsFallbackError('Managed Agent returned no ACP WS ticket.');
    }
    return ticket;
  }

  private connectWs(
    connection: Connection,
    ticket: string,
  ): Promise<ManagedAcpWebSocketLike> {
    const protocols = [
      WS_AUTH_SUBPROTOCOL,
      `${WS_BEARER_SUBPROTOCOL_PREFIX}${ticket}`,
    ];
    const createWs =
      this.options.webSocketFactory ??
      ((url: string, p: string[]) =>
        new globalThis.WebSocket(url, p) as unknown as ManagedAcpWebSocketLike);
    let ws: ManagedAcpWebSocketLike;
    try {
      ws = createWs(this.wsEndpoint, protocols);
    } catch (error) {
      return Promise.reject(new AcpWsFallbackError(errorValue(error).message));
    }
    connection.ws = ws;

    return new Promise<ManagedAcpWebSocketLike>((resolve, reject) => {
      let opened = false;
      let settled = false;
      const clearHandshake = () => {
        clearTimeout(handshakeTimer);
        connection.abort.signal.removeEventListener('abort', onAbort);
      };
      const settleReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearHandshake();
        reject(error);
      };
      const onAbort = () => {
        settleReject(errorValue(connection.abort.signal.reason));
        try {
          ws.close(1000, 'ACP connection aborted.');
        } catch {
          /* ignore */
        }
      };
      const handshakeTimer = setTimeout(() => {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        settleReject(
          new AcpWsFallbackError('ACP WebSocket handshake timed out.'),
        );
        try {
          ws.close(1000, 'ACP WebSocket handshake timed out.');
        } catch {
          /* ignore */
        }
      }, WS_CONNECT_TIMEOUT_MS);
      if (connection.abort.signal.aborted) {
        onAbort();
        return;
      }
      connection.abort.signal.addEventListener('abort', onAbort, {
        once: true,
      });

      ws.onopen = () => {
        if (settled) return;
        opened = true;
        settled = true;
        clearHandshake();
        resolve(ws);
      };

      ws.onmessage = (event) => {
        if (connection.abort.signal.aborted) return;
        let parsed: unknown;
        try {
          const text =
            typeof event.data === 'string' ? event.data : String(event.data);
          parsed = JSON.parse(text) as unknown;
        } catch {
          const failure = new AcpProtocolError('Invalid ACP WebSocket frame.');
          const isCurrent = this.connection === connection;
          this.retire(connection, failure);
          if (isCurrent) {
            this.options.onDisconnect(connection.sessionId, failure);
          }
          return;
        }
        try {
          this.receive(connection, connection.sessionId, parsed);
        } catch (error) {
          const failure = errorValue(error);
          const isCurrent = this.connection === connection;
          this.retire(connection, failure);
          if (isCurrent) {
            this.options.onDisconnect(connection.sessionId, failure);
          }
        }
      };

      ws.onerror = () => {
        if (!opened) {
          settleReject(
            new AcpWsFallbackError('ACP WebSocket connection failed.'),
          );
        }
      };

      ws.onclose = (event) => {
        const message = event.reason
          ? `The Managed Agent ACP WebSocket closed (${event.code ?? 1006}: ${event.reason}).`
          : `The Managed Agent ACP WebSocket closed (${event.code ?? 1006}).`;
        if (!opened) {
          settleReject(new AcpWsFallbackError(message));
          return;
        }
        if (connection.abort.signal.aborted) {
          return;
        }
        const isCurrent = this.connection === connection;
        const failure = new Error(message);
        this.retire(connection, failure);
        if (isCurrent) {
          this.options.onDisconnect(connection.sessionId, failure);
        }
      };
    });
  }

  async prompt(
    input: string | readonly ManagedAcpPromptBlock[],
  ): Promise<string> {
    const { connection, sessionId } = this.activeSession();
    const promptBlocks: readonly ManagedAcpPromptBlock[] =
      typeof input === 'string' ? [{ type: 'text', text: input }] : input;
    const { result, post } = this.call(
      connection,
      'session/prompt',
      {
        sessionId,
        prompt: promptBlocks,
      },
      sessionId,
    );
    connection.promptPost = post;
    try {
      const reply = object(await result);
      if (typeof reply?.['stopReason'] !== 'string') {
        throw new Error('Managed Agent returned no ACP stop reason.');
      }
      return reply['stopReason'];
    } finally {
      if (connection.promptPost === post) connection.promptPost = undefined;
    }
  }

  async cancel(): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    const post = connection.promptPost;
    if (post) {
      // The HTTP acknowledgment guarantees the server has reserved the Prompt.
      await post;
      if (connection.promptPost !== post) return;
    } else if (!connection.adoptedTurnActive) {
      return;
    }
    await this.sendFrame(connection, sessionId, {
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId },
    });
  }

  async respond(
    id: RpcId,
    optionId?: string,
    answers?: readonly ManagedAcpQuestionAnswer[],
  ): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    const result: RpcObject = {
      outcome:
        optionId === undefined
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId },
      ...(answers !== undefined ? { answers } : {}),
    };
    await this.sendFrame(connection, sessionId, {
      jsonrpc: '2.0',
      id,
      result,
    });
  }

  async setModel(modelId: string): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    await this.call(
      connection,
      'session/set_model',
      { sessionId, modelId },
      sessionId,
    ).result;
  }

  async setMode(modeId: string): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    await this.call(
      connection,
      'session/set_mode',
      { sessionId, modeId },
      sessionId,
    ).result;
  }

  async renameSession(title: string): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    await this.call(connection, '_qwen/session/update_metadata', {
      sessionId,
      metadata: { displayName: title },
    }).result;
  }

  async sessionLifecycle(action: ManagedAcpLifecycleAction): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    if (action === 'close') {
      await this.call(connection, 'session/close', { sessionId }).result;
      return;
    }
    const method =
      action === 'archive'
        ? '_qwen/sessions/archive'
        : action === 'unarchive'
          ? '_qwen/sessions/unarchive'
          : '_qwen/sessions/delete';
    const reply = object(
      await this.call(connection, method, { sessionIds: [sessionId] }).result,
    );
    const errors = reply?.['errors'];
    if (Array.isArray(errors) && errors.length > 0) {
      const first = object(errors[0]);
      const detail =
        nonEmptyString(first?.['error']) ??
        nonEmptyString(first?.['message']) ??
        `Managed Agent refused session ${action}.`;
      throw new Error(detail);
    }
    const notFound = reply?.['notFound'];
    if (
      action !== 'delete' &&
      Array.isArray(notFound) &&
      notFound.includes(sessionId)
    ) {
      throw new Error(`Managed Agent session not found for ${action}.`);
    }
  }

  async getContextUsage(): Promise<ManagedAcpContextUsage | undefined> {
    const { connection, sessionId } = this.activeSession();
    const reply = object(
      await this.call(connection, '_qwen/session/context_usage', { sessionId })
        .result,
    );
    const usage = object(reply?.['usage']);
    if (!usage) return undefined;
    const inputTokens =
      typeof usage['totalTokens'] === 'number' ? usage['totalTokens'] : 0;
    const contextWindowSize =
      typeof usage['contextWindowSize'] === 'number'
        ? usage['contextWindowSize']
        : 0;
    const modelName = nonEmptyString(usage['modelName']);
    return {
      inputTokens,
      contextWindowSize,
      ...(modelName ? { modelName } : {}),
    };
  }

  sendMcpFrame(frame: RpcObject): boolean {
    const connection = this.connection;
    if (
      !connection ||
      connection.mode !== 'ws' ||
      connection.abort.signal.aborted ||
      connection.capabilities?.clientMcpOverWs !== true ||
      !connection.ws ||
      connection.ws.readyState !== WS_READY_STATE_OPEN
    ) {
      return false;
    }
    connection.ws.send(JSON.stringify(frame));
    return true;
  }

  close(): void {
    if (this.connection) {
      this.retire(this.connection, new Error('ACP connection closed.'));
    }
  }

  private activeSession(): { connection: Connection; sessionId: string } {
    const connection = this.connection;
    if (!connection?.sessionId || connection.abort.signal.aborted) {
      throw new Error('Open an ACP Session first.');
    }
    return { connection, sessionId: connection.sessionId };
  }

  private retire(connection: Connection, error: Error): void {
    if (connection.abort.signal.aborted) return;
    if (this.connection === connection) this.connection = undefined;
    connection.adoptedTurnActive = false;
    connection.abort.abort();
    for (const pending of connection.pending.values()) pending.reject(error);
    connection.pending.clear();
    if (connection.ws) {
      const ws = connection.ws;
      connection.ws = undefined;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'ACP connection closed.');
      } catch {
        /* already closed */
      }
    } else if (connection.id) {
      void this.exchange(connection, 'DELETE').catch(() => undefined);
    }
  }

  private call(
    connection: Connection,
    method: string,
    params: RpcObject,
    sessionId?: string,
  ) {
    connection.abort.signal.throwIfAborted();
    const id = this.nextId++;
    const result = new Promise<unknown>((resolve, reject) => {
      connection.pending.set(id, { sessionId, resolve, reject });
    });
    const post = this.sendFrame(connection, sessionId, {
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
    void post.catch((error: unknown) => {
      const pending = connection.pending.get(id);
      connection.pending.delete(id);
      pending?.reject(errorValue(error));
    });
    return { result, post };
  }

  private async sendFrame(
    connection: Connection,
    sessionId: string | undefined,
    frame: RpcObject,
  ): Promise<unknown> {
    if (connection.mode === 'ws') {
      if (!connection.ws || connection.ws.readyState !== WS_READY_STATE_OPEN) {
        throw new Error('The Managed Agent ACP WebSocket is not open.');
      }
      connection.ws.send(JSON.stringify(frame));
      return undefined;
    }
    return this.exchange(connection, 'POST', sessionId, frame);
  }

  private async exchange(
    connection: Connection,
    method: string,
    sessionId?: string,
    frame?: RpcObject,
    lastEventId?: string,
  ) {
    const headers = new Headers(await this.options.getHeaders?.());
    if (connection.id) headers.set('Acp-Connection-Id', connection.id);
    if (sessionId) headers.set('Acp-Session-Id', sessionId);
    if (lastEventId !== undefined) headers.set('Last-Event-ID', lastEventId);
    headers.set(
      'Accept',
      method === 'GET' ? 'text/event-stream' : 'application/json',
    );
    if (frame) headers.set('Content-Type', 'application/json');
    const response = await this.fetchImpl(this.endpoint, {
      method,
      headers,
      credentials: this.options.credentials ?? 'include',
      body: frame ? JSON.stringify(frame) : undefined,
      signal:
        method === 'DELETE'
          ? AbortSignal.timeout(5000)
          : connection.abort.signal,
    });
    if (!response.ok) {
      const failure = object(await response.json().catch(() => undefined));
      const detail = object(failure?.['error']);
      const message = detail?.['message'];
      throw new AcpHttpError(
        response.status,
        typeof message === 'string' ? message : `ACP HTTP ${response.status}`,
      );
    }
    return response;
  }

  private async openStream(
    connection: Connection,
    sessionId?: string,
  ): Promise<void> {
    const body = await this.connectStream(connection, sessionId);
    void this.consumeWithReconnect(connection, body, sessionId).catch(
      (error: unknown) => {
        if (this.connection !== connection) return;
        const failure = errorValue(error);
        this.retire(connection, failure);
        this.options.onDisconnect(connection.sessionId, failure);
      },
    );
  }

  private async connectStream(
    connection: Connection,
    sessionId?: string,
    lastEventId?: string,
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.exchange(
      connection,
      'GET',
      sessionId,
      undefined,
      lastEventId,
    );
    if (
      !response.body ||
      !response.headers.get('Content-Type')?.startsWith('text/event-stream')
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('The Managed Agent ACP stream is unavailable.');
    }
    return response.body;
  }

  private async consumeWithReconnect(
    connection: Connection,
    initialBody: ReadableStream<Uint8Array>,
    sessionId?: string,
  ): Promise<void> {
    const state: { lastEventId?: number; receivedFrames: number } = {
      receivedFrames: 0,
    };
    let body = initialBody;
    while (!connection.abort.signal.aborted) {
      try {
        await this.consume(connection, body, sessionId, state);
        return;
      } catch (error) {
        if (connection.abort.signal.aborted) return;
        if (error instanceof AcpProtocolError) throw error;
        const resumeId =
          state.lastEventId !== undefined
            ? String(state.lastEventId)
            : state.receivedFrames === 0
              ? '0'
              : undefined;
        if (resumeId === undefined || this.reconnectDelaysMs.length === 0) {
          throw error;
        }
        body = await this.resumeStream(
          connection,
          sessionId,
          resumeId,
          errorValue(error),
        );
      }
    }
  }

  private async resumeStream(
    connection: Connection,
    sessionId: string | undefined,
    lastEventId: string,
    initialFailure: Error,
  ): Promise<ReadableStream<Uint8Array>> {
    let lastError = initialFailure;
    for (const delayMs of this.reconnectDelaysMs) {
      await waitAbortable(delayMs, connection.abort.signal);
      if (this.connection !== connection || connection.abort.signal.aborted) {
        throw lastError;
      }
      try {
        return await this.connectStream(connection, sessionId, lastEventId);
      } catch (error) {
        lastError = errorValue(error);
        if (isTerminalReconnectError(error)) {
          throw lastError;
        }
      }
    }
    throw lastError;
  }

  private async consume(
    connection: Connection,
    body: ReadableStream<Uint8Array>,
    sessionId: string | undefined,
    state: { lastEventId?: number; receivedFrames: number },
  ) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const abort = () => void reader.cancel().catch(() => undefined);
    connection.abort.signal.addEventListener('abort', abort, { once: true });
    try {
      while (!connection.abort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) throw new Error('The Managed Agent ACP stream ended.');
        buffer += decoder.decode(value, { stream: true });
        let boundary = nextFrameBoundary(buffer);
        while (boundary) {
          const { data, id } = parseEventFrameFields(
            buffer.slice(0, boundary.index),
          );
          buffer = buffer.slice(boundary.index + boundary.length);
          if (data.length && !connection.abort.signal.aborted) {
            state.receivedFrames += 1;
            let parsed: unknown;
            try {
              parsed = JSON.parse(data.join('\n')) as unknown;
            } catch {
              throw new AcpProtocolError('Invalid ACP message.');
            }
            this.receive(connection, sessionId, parsed);
          }
          if (id !== undefined) state.lastEventId = id;
          boundary = nextFrameBoundary(buffer);
        }
        if (buffer.length > 8 * 1024 * 1024)
          throw new AcpProtocolError(
            'ACP stream frame exceeds its size limit.',
          );
      }
    } finally {
      connection.abort.signal.removeEventListener('abort', abort);
      await reader.cancel().catch(() => undefined);
    }
  }

  private receive(
    connection: Connection,
    sessionId: string | undefined,
    value: unknown,
  ): void {
    const frame = object(value);
    if (!frame) throw new AcpProtocolError('Invalid ACP message.');
    if (
      connection.mode === 'ws' &&
      !('jsonrpc' in frame) &&
      typeof frame['type'] === 'string' &&
      frame['type'].startsWith('mcp_')
    ) {
      this.options.onMcpFrame?.(frame);
      for (const listener of [...this.mcpFrameListeners]) {
        listener(frame);
      }
      return;
    }
    if (frame['jsonrpc'] !== '2.0')
      throw new AcpProtocolError('Invalid ACP message.');
    const method = frame['method'];
    const params = object(frame['params']);
    const id = frame['id'];
    if (method === 'session/update') {
      const scope = sessionId ?? connection.loadingSessionId;
      const update = object(params?.['update']);
      if (scope && params?.['sessionId'] === scope && update) {
        const settled =
          update['sessionUpdate'] === 'notice'
            ? object(
                object(object(update['_meta'])?.['qwen'])?.[
                  'adoptedTurnSettled'
                ],
              )
            : undefined;
        if (settled) {
          connection.adoptedTurnActive = false;
          this.options.onTurnState?.(
            scope,
            settled['status'] === 'failed' ? 'failed' : 'idle',
          );
          return;
        }
        this.options.onUpdate(scope, update);
      }
    } else if (method === '_qwen/notify') {
      this.dispatchNotify(connection, sessionId, params);
    } else if (method === 'session/request_permission') {
      const scope =
        sessionId ?? connection.sessionId ?? connection.loadingSessionId;
      if (!scope || params?.['sessionId'] !== scope) return;
      const tool = object(params['toolCall']);
      const toolCallId = tool?.['toolCallId'];
      const options = Array.isArray(params['options'])
        ? params['options'].flatMap((entry: unknown) => {
            const option = object(entry);
            const optionId = option?.['optionId'];
            const name = option?.['name'];
            const kind = option?.['kind'];
            return typeof optionId === 'string' &&
              typeof name === 'string' &&
              typeof kind === 'string'
              ? [{ optionId, name, kind }]
              : [];
          })
        : [];
      if (
        (typeof id !== 'string' && typeof id !== 'number') ||
        typeof toolCallId !== 'string' ||
        !options.length
      ) {
        throw new AcpProtocolError('Invalid ACP permission request.');
      }
      const content = Array.isArray(tool?.['content'])
        ? tool['content'][0]
        : undefined;
      const text = object(object(content)?.['content'])?.['text'];
      const title = nonEmptyString(tool?.['title']);
      const toolKind = nonEmptyString(tool?.['kind']);
      const toolMeta = object(tool?.['_meta']);
      const toolName = nonEmptyString(toolMeta?.['toolName']);
      const requestId = nonEmptyString(
        object(object(params['_meta'])?.['qwen'])?.['requestId'],
      );
      const interactionKind =
        toolMeta?.['qwenInteractionKind'] === 'user_question'
          ? 'user_question'
          : 'permission';
      const questions =
        interactionKind === 'user_question'
          ? parseQuestions(toolMeta?.['qwenQuestions'])
          : undefined;
      this.options.onPermission({
        id,
        sessionId: scope,
        toolCallId,
        options,
        ...(requestId ? { requestId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(toolKind ? { toolKind } : {}),
        ...(title ? { title } : {}),
        ...(typeof text === 'string' ? { text } : {}),
        ...(interactionKind === 'user_question'
          ? { interactionKind, questions }
          : {}),
      });
    } else if (method === undefined && typeof id === 'number') {
      const pending = connection.pending.get(id);
      if (!pending) return;
      if (connection.mode === 'http' && pending.sessionId !== sessionId) return;
      connection.pending.delete(id);
      const failure = object(frame['error']);
      if (failure)
        pending.reject(
          new Error(String(failure['message'] ?? 'ACP request failed.')),
        );
      else pending.resolve(frame['result']);
    }
  }

  private dispatchNotify(
    connection: Connection,
    sessionId: string | undefined,
    params: RpcObject | undefined,
  ): void {
    if (!params) return;
    const kind =
      nonEmptyString(params['kind']) ?? nonEmptyString(params['type']);
    if (!kind) return;
    const data = object(params['data']);
    const scope =
      nonEmptyString(data?.['sessionId']) ??
      nonEmptyString(params['sessionId']) ??
      sessionId ??
      connection.sessionId;
    const activeScope = sessionId ?? connection.sessionId;
    if (!scope || (activeScope && scope !== activeScope)) return;

    if (kind === 'permission_resolved') {
      const requestId = nonEmptyString(
        data?.['requestId'] ?? params['requestId'],
      );
      if (!requestId) return;
      const state = nonEmptyString(data?.['state'] ?? params['state']);
      this.options.onNotify?.({
        kind: 'permission_resolved',
        sessionId: scope,
        requestId,
        ...(state ? { state } : {}),
      });
    } else if (kind === 'session_closed') {
      const reason = nonEmptyString(data?.['reason'] ?? params['reason']);
      this.options.onNotify?.({
        kind: 'session_closed',
        sessionId: scope,
        ...(reason ? { reason } : {}),
      });
    } else if (kind === 'state_resync_required') {
      const reason = nonEmptyString(data?.['reason'] ?? params['reason']);
      this.options.onNotify?.({
        kind: 'state_resync_required',
        sessionId: scope,
        ...(reason ? { reason } : {}),
      });
    } else if (kind === 'stream_error') {
      const error =
        nonEmptyString(params['error'] ?? data?.['error']) ??
        'ACP session stream error.';
      this.options.onNotify?.({
        kind: 'stream_error',
        sessionId: scope,
        error,
      });
    }
  }
}
