/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { SessionRecapGenerator } from '@qwen-code/qwen-code-core/services/sessionRecap.js';

export interface SessionRecapHost {
  sessionOrThrow(sessionId: string): {
    assertHistoryContextAvailable(): void;
    getConfig(): Config;
  };
}

type LiveSession = ReturnType<SessionRecapHost['sessionOrThrow']>;
const generators = new WeakMap<LiveSession, SessionRecapGenerator>();

export function disposeSessionRecap(session: LiveSession): void {
  generators.get(session)?.dispose();
  generators.delete(session);
}

export async function handleSessionRecap(
  host: SessionRecapHost,
  params: Record<string, unknown>,
) {
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const session = host.sessionOrThrow(sessionId);
  session.assertHistoryContextAvailable();
  let generator = generators.get(session);
  if (!generator) {
    generator = new SessionRecapGenerator();
    generators.set(session, generator);
  }
  const result = await generator.generate(
    session.getConfig(),
    params['trigger'] === 'automatic',
  );
  return { sessionId, ...result };
}
