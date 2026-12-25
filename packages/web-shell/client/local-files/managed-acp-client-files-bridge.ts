/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transport adapter for the Managed-mode browser local-files bridge over an
 * already-initialized `/acp` WebSocket (`mcp_register` / `mcp_message` /
 * `mcp_unregister`).
 *
 * Framework-free (no React, no DOM globals) so the state machine runs directly
 * in unit tests against a scripted frame channel.
 */

import type { LocalFilesRpcServer } from './bridge-client.js';
import type { ManagedClientFilesState } from './managed-client-files-bridge.js';
import {
  LOCAL_FILES_SERVER_NAME,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './mcp-server.js';

export interface ManagedAcpMcpChannel {
  sendMcpFrame(frame: Record<string, unknown>): boolean;
  subscribeMcpFrames(
    listener: (frame: Record<string, unknown>) => void,
  ): () => void;
}

export interface ManagedAcpClientFilesOptions {
  sessionId: string;
  server: LocalFilesRpcServer;
  channel: ManagedAcpMcpChannel;
  registerTimeoutMs?: number;
  unregisterTimeoutMs?: number;
}

const DEFAULT_REGISTER_TIMEOUT_MS = 30_000;
const DEFAULT_UNREGISTER_TIMEOUT_MS = 2_000;

// ManagedAcpClientFilesBridge.java emits these per-reply errors while keeping
// the live session registration active; tearing down the bridge on them would
// break subsequent tool calls unnecessarily.
const NON_FATAL_CONNECTED_ERROR_CODES = new Set([
  'client_files_payload_too_large',
  'client_files_invalid',
  'invalid_id',
  'invalid_payload',
]);

export class ManagedAcpClientFilesBridge {
  private readonly serverName: string;
  private readonly registerTimeoutMs: number;
  private readonly unregisterTimeoutMs: number;
  private state: ManagedClientFilesState = { phase: 'idle' };
  private readonly listeners = new Set<
    (state: ManagedClientFilesState) => void
  >();
  private active = false;
  private sentRegister = false;
  private unsubscribe?: () => void;
  private registerTimer?: ReturnType<typeof setTimeout>;
  private unregisterTimer?: ReturnType<typeof setTimeout>;
  private resolveUnregister?: () => void;
  private disconnectPromise?: Promise<void>;

  constructor(private readonly options: ManagedAcpClientFilesOptions) {
    this.serverName = LOCAL_FILES_SERVER_NAME;
    this.registerTimeoutMs =
      options.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
    this.unregisterTimeoutMs =
      options.unregisterTimeoutMs ?? DEFAULT_UNREGISTER_TIMEOUT_MS;
  }

  getState(): ManagedClientFilesState {
    return this.state;
  }

  onState(listener: (state: ManagedClientFilesState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(state: ManagedClientFilesState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  async connect(): Promise<void> {
    if (this.active || this.disconnectPromise) return;
    this.active = true;
    this.setState({ phase: 'connecting' });
    // Subscribe before sending mcp_register so discovery mcp_message frames
    // pumped during registration are answered immediately without deadlocking.
    this.unsubscribe = this.options.channel.subscribeMcpFrames((frame) => {
      void this.onFrame(frame);
    });
    const sent = this.options.channel.sendMcpFrame({
      type: 'mcp_register',
      server: this.serverName,
      sessionId: this.options.sessionId,
    });
    if (!sent) {
      this.active = false;
      this.cleanupSubscription();
      this.setState({
        phase: 'failed',
        code: 'channel_closed',
        message: 'ACP WebSocket Client-MCP channel is not open.',
      });
      return;
    }
    this.sentRegister = true;
    this.registerTimer = setTimeout(() => {
      this.registerTimer = undefined;
      if (!this.active || this.state.phase !== 'connecting') return;
      this.active = false;
      if (this.sentRegister) {
        this.sentRegister = false;
        this.options.channel.sendMcpFrame({
          type: 'mcp_unregister',
          server: this.serverName,
        });
      }
      this.cleanupSubscription();
      this.setState({
        phase: 'failed',
        code: 'register_timeout',
        message: 'Timed out waiting for Client-MCP registration.',
      });
    }, this.registerTimeoutMs);
  }

  disconnect(): Promise<void> {
    if (this.disconnectPromise) return this.disconnectPromise;
    this.active = false;
    this.clearRegisterTimer();
    const shouldUnregister = this.sentRegister;
    this.sentRegister = false;
    const sent =
      shouldUnregister &&
      this.options.channel.sendMcpFrame({
        type: 'mcp_unregister',
        server: this.serverName,
      });

    if (!sent) {
      this.cleanupSubscription();
      this.setState({ phase: 'stopped' });
      this.disconnectPromise = Promise.resolve();
      return this.disconnectPromise;
    }

    // ManagedAcpClientFilesBridge.java executes mcp_unregister and mcp_register
    // asynchronously on its executor. Wait briefly for mcp_unregistered so a
    // replacement connect (e.g. Change directory) does not race already_registered.
    this.disconnectPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.resolveUnregister = undefined;
        if (this.unregisterTimer !== undefined) {
          clearTimeout(this.unregisterTimer);
          this.unregisterTimer = undefined;
        }
        this.cleanupSubscription();
        this.setState({ phase: 'stopped' });
        resolve();
      };
      this.resolveUnregister = finish;
      this.unregisterTimer = setTimeout(finish, this.unregisterTimeoutMs);
    });
    return this.disconnectPromise;
  }

  private clearRegisterTimer(): void {
    if (this.registerTimer !== undefined) {
      clearTimeout(this.registerTimer);
      this.registerTimer = undefined;
    }
  }

  private cleanupSubscription(): void {
    const unsub = this.unsubscribe;
    this.unsubscribe = undefined;
    unsub?.();
  }

  private matchesServer(server: unknown): boolean {
    return server === undefined || server === this.serverName;
  }

  private async onFrame(frame: Record<string, unknown>): Promise<void> {
    const type = frame['type'];
    if (this.resolveUnregister) {
      if (
        (type === 'mcp_unregistered' && frame['server'] === this.serverName) ||
        (type === 'mcp_error' &&
          this.matchesServer(frame['server']) &&
          (frame['code'] === 'closed' ||
            frame['code'] === 'not_wired' ||
            frame['code'] === 'invalid_server_name'))
      ) {
        this.resolveUnregister();
      }
      return;
    }
    if (!this.active) return;

    if (type === 'mcp_registered') {
      if (frame['server'] !== this.serverName) return;
      if (this.state.phase !== 'connecting') return;
      this.clearRegisterTimer();
      this.setState({
        phase: 'connected',
        generation: 1,
        toolCount:
          typeof frame['toolCount'] === 'number' ? frame['toolCount'] : 0,
      });
      return;
    }

    if (type === 'mcp_unregistered') {
      if (frame['server'] !== this.serverName) return;
      this.active = false;
      this.sentRegister = false;
      this.clearRegisterTimer();
      this.cleanupSubscription();
      this.setState({ phase: 'stopped' });
      return;
    }

    if (type === 'mcp_error') {
      if (!this.matchesServer(frame['server'])) return;
      const code =
        typeof frame['code'] === 'string' && frame['code'].length > 0
          ? frame['code']
          : 'mcp_error';
      const message =
        typeof frame['message'] === 'string' && frame['message'].length > 0
          ? frame['message']
          : 'Client-MCP error.';
      if (
        this.state.phase === 'connected' &&
        NON_FATAL_CONNECTED_ERROR_CODES.has(code)
      ) {
        return;
      }
      this.active = false;
      this.sentRegister = false;
      this.clearRegisterTimer();
      this.cleanupSubscription();
      this.setState({ phase: 'failed', code, message });
      return;
    }

    if (type === 'mcp_message') {
      await this.answerRpc(frame);
    }
  }

  private async answerRpc(frame: Record<string, unknown>): Promise<void> {
    const id = frame['id'];
    const payload = frame['payload'];
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    ) {
      return;
    }
    if (!this.matchesServer(frame['server'])) return;
    let reply: JsonRpcResponse | undefined;
    try {
      reply = await this.options.server.handle(payload as JsonRpcRequest);
    } catch (error) {
      const requestId = (payload as { id?: unknown }).id;
      reply = {
        jsonrpc: '2.0',
        id:
          typeof requestId === 'string' || typeof requestId === 'number'
            ? requestId
            : null,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    if (reply === undefined || !this.active) return;
    this.options.channel.sendMcpFrame({
      type: 'mcp_message',
      id,
      server: this.serverName,
      payload: reply,
    });
  }
}
