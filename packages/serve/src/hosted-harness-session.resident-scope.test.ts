/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookApp,
  mcpApp,
  state,
  store,
  useHostedTextSession,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { HostedSession } from './hosted-harness-session/session-state.js';

function driftHeaderSession(session: HostedSession) {
  const { authority } = session.managed;
  const header = authority.sessionHeader;
  return vi.spyOn(authority, 'sessionHeader', 'get').mockReturnValue({
    ...header,
    sessionKey: { ...header.sessionKey, sessionId: PROMPT_ID },
  });
}

describe('Hosted Harness resident scope', () => {
  useHostedTextSession();

  it.each([
    ['header session', 1],
    ['initial tenant', 1],
    ['initial workspace', 1],
    ['header session', 2],
    ['initial workspace', 2],
  ] as const)(
    'checks %s before passive load at epoch %i',
    async (field, epoch) => {
      const server = await app(false, 'pod-a');
      const placement = {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        placementEpoch: 1,
      };
      const managedSessionStore = { ...store(), writerToken: 'a'.repeat(32) };
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore,
          harnessPlacement: placement,
        })
        .expect(200);
      expect(created.body.clientId).toEqual(expect.any(String));
      const load = (placementEpoch: number) =>
        headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
          managedSessionStore,
          harnessPlacement: { ...placement, placementEpoch },
          passiveManagedRuntimeRecovery: true,
        });
      const { session } = wakeDeps.last as { session: HostedSession };
      const { authority } = session.managed;
      const sequence = authority.committedSequence;
      const initial = session.storeDescriptor;
      const header = authority.sessionHeader;
      const readHeader = vi.spyOn(authority, 'sessionHeader', 'get');
      if (field === 'header session') {
        readHeader.mockReturnValue({
          ...header,
          sessionKey: { ...header.sessionKey, sessionId: PROMPT_ID },
        });
      } else {
        session.storeDescriptor = {
          ...initial,
          [field === 'initial tenant' ? 'tenantId' : 'workspaceId']: 'other',
        };
      }
      const refused = await load(epoch);
      readHeader.mockRestore();
      session.storeDescriptor = initial;
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_session_already_attached');
      expect(refused.body).not.toHaveProperty('clientId');
      expect(authority.committedSequence).toBe(sequence);
      expect(state.writerLocalStops).toBe(0);
      expect(state.openedJournals).toHaveLength(1);

      const reused = await load(1).expect(200);
      expect(reused.body.clientId).toBe(created.body.clientId);
      expect(authority.committedSequence).toBe(sequence);
      expect(state.openedJournals).toHaveLength(1);
      expect(state.openedJournals[0]?.writerSealed).toBe(false);
      expect(state.writerLocalStops).toBe(0);
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  it('rejects resident scope drift before MCP management attachment', async () => {
    const { server } = await mcpApp();
    const { session } = wakeDeps.last as { session: HostedSession };
    const header = driftHeaderSession(session);
    const sequence = session.managed.authority.committedSequence;
    state.assertWritable.mockClear();
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-mcp/1',
      mcpServers: [
        {
          serverId: 'demo',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
      ],
      mcpManagementOnly: true,
    });
    header.mockRestore();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_already_attached');
    expect(refused.body).not.toHaveProperty('clientId');
    expect(state.assertWritable).not.toHaveBeenCalled();
    expect(session.managed.authority.committedSequence).toBe(sequence);
    expect(state.openedJournals).toHaveLength(1);
  });

  it('rejects resident scope drift before cancellation takeover attachment', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const { session } = wakeDeps.last as { session: HostedSession };
    const header = driftHeaderSession(session);
    const sequence = session.managed.authority.committedSequence;
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      cancellationTakeover: true,
      cancellationPromptId: PROMPT_ID,
      passiveManagedRuntimeRecovery: true,
    });
    header.mockRestore();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_already_attached');
    expect(refused.body).not.toHaveProperty('clientId');
    expect(session.managed.authority.committedSequence).toBe(sequence);
    expect(state.writerLocalStops).toBe(0);
    expect(state.openedJournals).toHaveLength(1);
  });

  it('rejects resident scope drift before cleanup-only attachment', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const { session } = wakeDeps.last as { session: HostedSession };
    session.recoveryCleanupOnly = true;
    const header = driftHeaderSession(session);
    const sequence = session.managed.authority.committedSequence;
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      passiveManagedRuntimeRecovery: true,
    });
    header.mockRestore();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body).not.toHaveProperty('clientId');
    expect(session.managed.authority.committedSequence).toBe(sequence);
    expect(state.writerLocalStops).toBe(0);
    expect(state.openedJournals).toHaveLength(1);
  });

  it('rejects resident scope drift before lifecycle attachment', async () => {
    const { server, definition } = await hookApp();
    const { session } = wakeDeps.last as { session: HostedSession };
    const header = driftHeaderSession(session);
    const sequence = session.managed.authority.committedSequence;
    state.assertWritable.mockClear();
    state.setLifecycleAuthority.mockClear();
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      ...definition,
      lifecycleAuthority: { operationId: 'adopt', claimGeneration: 1 },
    });
    header.mockRestore();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_already_attached');
    expect(refused.body).not.toHaveProperty('clientId');
    expect(state.assertWritable).not.toHaveBeenCalled();
    expect(state.setLifecycleAuthority).not.toHaveBeenCalled();
    expect(session.managed.authority.committedSequence).toBe(sequence);
  });
});
