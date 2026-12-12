import type { JavaManagedAgentClientOptions } from './java-managed-agent-client';
import { nextFrameBoundary, parseEventFrameFields } from './managed-sse-fields';

type RpcObject = Record<string, unknown>;
type RpcId = string | number;

const DEFAULT_RECONNECT_DELAYS_MS = [200, 600, 1500] as const;

export interface ManagedAcpPermission {
  id: RpcId;
  sessionId?: string;
  toolCallId: string;
  title?: string;
  options: { optionId: string; name: string; kind: string }[];
  text?: string;
}

export type ManagedAcpTurnState = 'running' | 'idle' | 'failed';

export interface ManagedAcpClientOptions extends JavaManagedAgentClientOptions {
  reconnectDelaysMs?: readonly number[];
  onUpdate(sessionId: string, update: RpcObject): void;
  onPermission(permission: ManagedAcpPermission): void;
  onTurnState?(sessionId: string, state: ManagedAcpTurnState): void;
  onDisconnect(sessionId: string | undefined, error: Error): void;
}

type PendingReply = {
  sessionId: string | undefined;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

type Connection = {
  abort: AbortController;
  id?: string;
  sessionId?: string;
  loadingSessionId?: string;
  adoptedTurnActive: boolean;
  promptPost?: Promise<Response>;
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

function object(value: unknown): RpcObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RpcObject)
    : undefined;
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

export class ManagedAcpClient {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly reconnectDelaysMs: readonly number[];
  private connection: Connection | undefined;
  private nextId = 1;

  constructor(private readonly options: ManagedAcpClientOptions) {
    const base = new URL(
      options.baseUrl,
      globalThis.location?.origin ?? 'http://localhost',
    );
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/acp`;
    base.hash = '';
    base.search = '';
    this.endpoint = base.toString();
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.reconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  }

  async open(cwd: string, sessionId?: string): Promise<string> {
    this.close();
    const connection: Connection = {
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
      await this.openStream(connection);
      const params = { cwd, mcpServers: [] };
      let activeTurn = false;
      if (sessionId) {
        if (object(result['agentCapabilities'])?.['loadSession'] !== true) {
          throw new Error(
            'Managed Agent does not support loading ACP Sessions.',
          );
        }
        const loaded = object(
          await this.call(connection, 'session/load', { ...params, sessionId })
            .result,
        );
        activeTurn =
          object(object(loaded?.['_meta'])?.['qwen'])?.['activeTurn'] === true;
      } else {
        const created = object(
          await this.call(connection, 'session/new', params).result,
        );
        if (typeof created?.['sessionId'] !== 'string') {
          throw new Error('Managed Agent returned no ACP Session ID.');
        }
        sessionId = created['sessionId'];
      }
      connection.sessionId = sessionId;
      connection.loadingSessionId = undefined;
      if (activeTurn) {
        connection.adoptedTurnActive = true;
      }
      await this.openStream(connection, sessionId);
      connection.abort.signal.throwIfAborted();
      if (connection.adoptedTurnActive) {
        this.options.onTurnState?.(sessionId, 'running');
      }
      return sessionId;
    } catch (error) {
      this.retire(connection, errorValue(error));
      throw error;
    }
  }

  async prompt(text: string): Promise<string> {
    const { connection, sessionId } = this.activeSession();
    const { result, post } = this.call(
      connection,
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text }],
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
    await this.exchange(connection, 'POST', sessionId, {
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId },
    });
  }

  async respond(id: RpcId, optionId?: string): Promise<void> {
    const { connection, sessionId } = this.activeSession();
    await this.exchange(connection, 'POST', sessionId, {
      jsonrpc: '2.0',
      id,
      result: {
        outcome:
          optionId === undefined
            ? { outcome: 'cancelled' }
            : { outcome: 'selected', optionId },
      },
    });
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
    if (connection.id) {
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
    const post = this.exchange(connection, 'POST', sessionId, {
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
    if (frame?.['jsonrpc'] !== '2.0')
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
    } else if (
      method === 'session/request_permission' &&
      sessionId &&
      params?.['sessionId'] === sessionId
    ) {
      const tool = object(params['toolCall']);
      const toolCallId = tool?.['toolCallId'];
      const options = Array.isArray(params['options'])
        ? params['options'].flatMap((value: unknown) => {
            const option = object(value);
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
      const title = tool?.['title'];
      this.options.onPermission({
        id,
        sessionId,
        toolCallId,
        options,
        ...(typeof title === 'string' ? { title } : {}),
        ...(typeof text === 'string' ? { text } : {}),
      });
    } else if (method === undefined && typeof id === 'number') {
      const pending = connection.pending.get(id);
      if (!pending || pending.sessionId !== sessionId) return;
      connection.pending.delete(id);
      const failure = object(frame['error']);
      if (failure)
        pending.reject(
          new Error(String(failure['message'] ?? 'ACP request failed.')),
        );
      else pending.resolve(frame['result']);
    }
  }
}
