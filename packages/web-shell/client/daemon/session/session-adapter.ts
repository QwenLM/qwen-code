/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext } from 'react';
import type {
  CreateStandaloneSessionOptions,
  DaemonClient,
  DaemonClientOptions,
  DaemonSessionClient,
  PromptRequest,
  RestoreStandaloneSessionRequest,
} from '@qwen-code/sdk/daemon';

export const StandaloneSessionAdapterContext = createContext<
  WebShellSessionAdapter | undefined
>(undefined);

/**
 * Standalone session integration for an embedded WebShell.
 *
 * The client returned by `createClient` supplies capabilities and branding.
 * Custom subscriptions should call `opts.onEventStreamReady?.()` once ready
 * to deliver session events so the first prompt can be submitted on an idle stream.
 *
 * The host supplies admitted user messages through live events and restored
 * history. WebShell records local submission failures for recovery.
 * Continuations and other actions use the returned session client directly.
 */
export interface WebShellSessionAdapter {
  createClient(
    options: DaemonClientOptions,
    Client: typeof DaemonClient,
  ): DaemonClient;
  /** Apply and verify any startup configuration before returning the client. */
  create(
    client: DaemonClient,
    options: CreateStandaloneSessionOptions,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  /** A scoped child restore verifies and returns the requested parent in the session context. */
  load(
    client: DaemonClient,
    sessionId: string,
    options: RestoreStandaloneSessionRequest,
    clientId: string | undefined,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  /** Return the admitted prompt ID. Settle `completion` after the final transcript events or on stream failure. */
  submitPrompt(
    session: DaemonSessionClient,
    request: PromptRequest,
    signal?: AbortSignal,
  ): Promise<{ promptId: string; completion: Promise<void> }>;
}
