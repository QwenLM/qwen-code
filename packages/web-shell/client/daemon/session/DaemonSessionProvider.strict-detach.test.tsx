/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  type MockSession,
  sdkMocks,
  requireActions,
  createTextReplaySnapshot,
  createMockSession,
  createIdleEvents,
  createClosableEvents,
  createDeferred,
  flushPromises,
} from '../../test/daemon-session-provider';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  useDaemonStreamingState,
  useDaemonTranscriptBlocks,
  type DaemonSessionProviderProps,
  type DaemonConnectionState,
  type DaemonSessionActions,
} from './DaemonSessionProvider.js';
import {
  TurnNotificationContext,
  type TurnNotificationObserver,
} from './turn-notification-context.js';
import { DaemonAvailability } from '../availability.js';
import { DaemonAvailabilityContext } from '../availability-context.js';

describe('session recovery during strict detach', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.unstubAllGlobals();
  });

  it.each([
    ['effect', 'none'],
    ['effect', 'failure'],
    ['effect', 'success'],
    ['heartbeat', 'none'],
    ['heartbeat', 'failure'],
    ['heartbeat404', 'success'],
    ['heartbeat404', 'failure'],
    ['heartbeat410', 'success'],
    ['heartbeat410', 'failure'],
  ] as const)(
    'keeps recovery usable after %s interrupts strict detach (%s)',
    async (path, detachOutcome) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1', 'client_heartbeat'],
      });
      const detach = createDeferred<void>();
      const heartbeat = createDeferred<{ ok: boolean }>();
      const closeRecovered = createDeferred<void>();
      const metadata = {
        sessionId: 'ownership-session',
        workspaceCwd: '/private/ownership-session',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        workingDirectory: { state: 'ready' },
      };
      const original = createMockSession({
        sessionId: 'ownership-session',
        clientId: 'ownership-client',
        session: metadata,
        events: createIdleEvents(),
        replaySnapshot: createTextReplaySnapshot('current transcript'),
        heartbeat: vi.fn(() => heartbeat.promise),
        detach: vi.fn(() => detach.promise),
      });
      const recoveredEvents = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (recoveredEvents.mock.calls.length === 1) {
          await Promise.race([
            closeRecovered.promise,
            new Promise<void>((resolve) => {
              if (opts.signal?.aborted) resolve();
              else
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
            }),
          ]);
          return;
        }
        yield* createIdleEvents()(opts);
      });
      const submitPrompt = vi.fn(async () => ({
        promptId: 'ownership-prompt',
        lastEventId: 9,
      }));
      const recovered = createMockSession({
        sessionId: 'ownership-session',
        clientId: 'ownership-client',
        session: metadata,
        events: recoveredEvents,
        submitPrompt,
      });
      sdkMocks.sessions.push(original, recovered);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      const baseProps = {
        autoConnect: true,
        sessionId: 'ownership-session',
        sessionContext: { kind: 'standalone' } as const,
        maxQueued: 10,
        heartbeatIntervalMs: 20,
        heartbeatFailureThreshold: 1,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      };
      await renderWithProvider(<Harness />, baseProps);
      expect(connection?.status).toBe('connected');
      let clearing: Promise<{ error?: unknown }> | undefined;
      if (detachOutcome !== 'none') {
        act(() => {
          clearing = requireActions(actions)
            .clearSession({ requireDetachSessionId: 'ownership-session' })
            .then(
              () => ({}),
              (error: unknown) => ({ error }),
            );
        });
        await act(async () => {
          await flushPromises();
        });
        expect(original.detach).toHaveBeenCalledOnce();
      }
      const rerender = async () => {
        act(() =>
          root?.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              {...baseProps}
              maxQueued={11}
              token="recovered-token"
            >
              <Harness />
            </DaemonSessionProvider>,
          ),
        );
        await act(async () => {
          await flushPromises();
        });
      };
      if (path.startsWith('heartbeat')) {
        await act(async () => {
          await vi.waitFor(
            () => expect(original.heartbeat).toHaveBeenCalled(),
            { timeout: 1000 },
          );
        });
        await act(async () => {
          heartbeat.reject(
            Object.assign(new Error('Heartbeat failed'), {
              status:
                path === 'heartbeat404'
                  ? 404
                  : path === 'heartbeat410'
                    ? 410
                    : 401,
            }),
          );
          await flushPromises();
        });
        expect(connection?.sessionId).toBeUndefined();
        expect(connection?.errorStatus).toBe(
          path === 'heartbeat404' ? 404 : path === 'heartbeat410' ? 410 : 401,
        );
      } else {
        await rerender();
      }
      let clearResult: { error?: unknown } = {};
      if (detachOutcome !== 'none') {
        await act(async () => {
          if (detachOutcome === 'failure')
            detach.reject(new Error('detach failed'));
          else detach.resolve();
          clearResult = await clearing!;
          await flushPromises();
        });
      }
      if (path.startsWith('heartbeat')) await rerender();
      if (detachOutcome === 'success') {
        expect(clearResult.error).toBeUndefined();
        expect(blocks).toEqual([]);
        expect(connection?.missingSession).toBe(false);
        expect(connection?.error).toBeUndefined();
        expect(connection?.status).toBe('connected');
        expect(recoveredEvents).not.toHaveBeenCalled();
        expect(
          sdkMocks.MockDaemonSessionClient.loadStandalone,
        ).toHaveBeenCalledOnce();
        expect(connection?.sessionId).toBeUndefined();
        expect(connection?.clientId).toBeUndefined();
        return;
      }
      if (detachOutcome === 'failure') {
        expect(clearResult.error).toEqual(new Error('detach failed'));
      }
      await act(async () => {
        await vi.waitFor(() => expect(recoveredEvents).toHaveBeenCalledOnce());
        closeRecovered.resolve();
        await flushPromises();
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(recoveredEvents).toHaveBeenCalledTimes(2),
        );
        await flushPromises();
      });
      let promptError: unknown;
      await act(async () => {
        void requireActions(actions)
          .sendPrompt('continue after delete failure')
          .catch((error: unknown) => {
            promptError = error;
          });
        await flushPromises();
      });
      expect(connection?.status).toBe('connected');
      expect(submitPrompt).toHaveBeenCalledOnce();
      expect(promptError).toBeUndefined();
    },
  );

  it.each([
    [401, 'success'],
    [403, 'success'],
    [401, 'failure'],
    [403, 'failure'],
  ] as const)(
    'handles a pending reload error %s during strict detach %s',
    async (status, detachOutcome) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const replacement = createDeferred<MockSession>();
      const detached = createDeferred<void>();
      const session = createMockSession({
        sessionId: 'reload-delete',
        session: {
          sessionId: 'reload-delete',
          workspaceCwd: '/private/reload-delete',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('current transcript'),
        events: createIdleEvents(),
        detach: vi.fn(() => detached.promise),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockImplementationOnce(
        () => replacement.promise,
      );
      let reloadSettled = false;
      let reloadError: unknown;
      act(() => {
        void requireActions(actions)
          .reloadSession(new AbortController().signal)
          .then(
            () => {
              reloadSettled = true;
            },
            (error: unknown) => {
              reloadSettled = true;
              reloadError = error;
            },
          );
      });
      await act(async () => {
        await flushPromises();
      });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledTimes(2);
      expect(connection?.sessionId).toBe(session.sessionId);
      let clearing!: Promise<unknown>;
      act(() => {
        clearing = requireActions(actions)
          .clearSession({
            requireDetachSessionId: session.sessionId,
          })
          .catch((error: unknown) => error);
      });
      await act(async () => {
        await flushPromises();
      });
      expect(session.detach).toHaveBeenCalledOnce();
      const failure = Object.assign(new Error('Reload denied'), { status });
      await act(async () => {
        replacement.reject(failure);
        await flushPromises();
      });
      expect(reloadSettled).toBe(false);
      const detachFailure = new Error('Detach failed');
      let clearResult: unknown;
      await act(async () => {
        if (detachOutcome === 'success') detached.resolve();
        else detached.reject(detachFailure);
        clearResult = await clearing;
        await flushPromises();
      });
      expect(reloadSettled).toBe(true);
      if (detachOutcome === 'failure') {
        expect(clearResult).toBe(detachFailure);
        expect(reloadError).toBe(failure);
        expect(connection?.error).toBe('Reload denied');
        expect(connection?.errorStatus).toBe(status);
        expect(connection?.status).toBe('error');
        return;
      }
      expect(clearResult).toBeUndefined();
      expect(reloadError).toMatchObject({ message: 'Session cleared' });
      expect(connection?.error).toBeUndefined();
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.status).not.toBe('error');
      expect(blocks).toEqual([]);
    },
  );

  it.each([
    ['ring_evicted', 'failure'],
    ['epoch_reset', 'failure'],
    ['ring_evicted', 'success'],
    ['epoch_reset', 'success'],
  ] as const)('handles %s during strict detach %s', async (reason, outcome) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const releaseResync = createDeferred<void>();
    const detach = createDeferred<void>();
    const events = vi.fn(async function* resyncEvents() {
      await releaseResync.promise;
      yield {
        v: 1,
        type: 'state_resync_required',
        data: { reason },
      } satisfies DaemonEvent;
    });
    const sessionMetadata = {
      sessionId: 'standalone-detach-resync',
      workspaceCwd: '/private/standalone-detach-resync',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      workingDirectory: { state: 'ready' },
    };
    const firstSession = createMockSession({
      sessionId: 'standalone-detach-resync',
      clientId: 'client-detach-resync',
      session: sessionMetadata,
      replaySnapshot: createTextReplaySnapshot('old transcript'),
      events,
      detach: vi.fn(() => detach.promise),
    });
    const responseReleased = createDeferred<void>();
    const reloadedEvents = vi.fn(async function* (
      opts: { signal?: AbortSignal } = {},
    ) {
      await responseReleased.promise;
      yield {
        v: 1,
        id: 10,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'continued response' },
          },
        },
      } satisfies DaemonEvent;
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
      yield* createIdleEvents()(opts);
    });
    const reloadedSession = createMockSession({
      sessionId: 'standalone-detach-resync',
      clientId: 'client-detach-resync',
      session: sessionMetadata,
      replaySnapshot: createTextReplaySnapshot('reloaded transcript'),
      events: reloadedEvents,
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: firstSession.sessionId,
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    expect(events).toHaveBeenCalledOnce();
    let clear!: Promise<{ error?: unknown }>;
    act(() => {
      clear = requireActions(actions)
        .clearSession({ requireDetachSessionId: firstSession.sessionId })
        .then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
    });
    expect(firstSession.detach).toHaveBeenCalledOnce();
    await act(async () => {
      releaseResync.resolve();
      await flushPromises();
    });
    expect(reloadedEvents).not.toHaveBeenCalled();
    let clearResult: { error?: unknown } = {};
    await act(async () => {
      if (outcome === 'failure') detach.reject(new Error('detach failed'));
      else detach.resolve();
      clearResult = await clear;
      await flushPromises();
    });
    if (outcome === 'success') {
      expect(clearResult.error).toBeUndefined();
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.clientId).toBeUndefined();
      expect(blocks).toEqual([]);
      expect(reloadedEvents).not.toHaveBeenCalled();
      return;
    }
    await act(async () => {
      await vi.waitFor(() => expect(reloadedEvents).toHaveBeenCalledOnce());
      await flushPromises();
    });
    expect(clearResult.error).toEqual(new Error('detach failed'));
    expect(connection?.status).toBe('connected');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'reloaded transcript',
        }),
      ]),
    );
    let prompt!: Promise<void>;
    act(() => {
      prompt = requireActions(actions).sendPrompt(
        'continue after failed delete',
      );
    });
    await act(async () => {
      await flushPromises();
      expect(reloadedSession.submitPrompt).toHaveBeenCalledOnce();
      responseReleased.resolve();
      await prompt;
    });
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'continued response',
        }),
      ]),
    );
  });

  it.each(['success', 'failure'] as const)(
    'handles stream completion before strict detach %s',
    async (outcome) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const stream = createClosableEvents();
      const detach = createDeferred<void>();
      const detachMock = vi
        .fn()
        .mockReturnValueOnce(detach.promise)
        .mockResolvedValue(undefined);
      const events = vi.fn(stream.events);
      const session = createMockSession({
        sessionId: 'standalone-detach-race',
        clientId: 'client-detach-race',
        session: {
          sessionId: 'standalone-detach-race',
          workspaceCwd: '/private/standalone-detach-race',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('old session transcript'),
        events,
        detach: detachMock,
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      await act(async () => {
        await vi.waitFor(() => {
          expect(events).toHaveBeenCalled();
          expect(connection?.sessionId).toBe(session.sessionId);
          expect(connection?.clientId).toBe(session.clientId);
          expect(blocks.length).toBeGreaterThan(0);
        });
      });
      let pending!: Promise<{ error?: unknown }>;
      act(() => {
        pending = requireActions(actions)
          .clearSession({ requireDetachSessionId: session.sessionId })
          .then(
            () => ({}),
            (error: unknown) => ({ error }),
          );
      });
      await act(async () => {
        await vi.waitFor(() => expect(detachMock).toHaveBeenCalledOnce());
        stream.close();
        await flushPromises();
      });
      let result: { error?: unknown } = {};
      await act(async () => {
        if (outcome === 'failure') detach.reject(new Error('detach failed'));
        else detach.resolve();
        result = await pending;
      });
      if (outcome === 'failure') {
        expect(result.error).toEqual(new Error('detach failed'));
        expect(connection?.sessionId).toBe(session.sessionId);
        expect(connection?.clientId).toBe(session.clientId);
        await act(async () => {
          await expect(
            requireActions(actions).clearSession({
              requireDetachSessionId: session.sessionId,
            }),
          ).resolves.toBeUndefined();
        });
        expect(detachMock).toHaveBeenCalledTimes(2);
      } else {
        expect(result.error).toBeUndefined();
      }
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.clientId).toBeUndefined();
      expect(blocks).toEqual([]);
    },
  );

  it.each([
    ['success', false, false],
    ['failure', false, false],
    ['success', true, false],
    ['success', false, true],
    ['failure', false, true],
  ] as const)(
    'does not resubscribe during strict detach in reconnect backoff (%s, early: %s, offline: %s)',
    async (outcome, detachBeforeBackoff, offline) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const interruptStream = createDeferred<void>();
      const detach = createDeferred<void>();
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await interruptStream.promise;
          throw new TypeError('fetch failed');
        }
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({
        sessionId: 'standalone-backoff-detach',
        clientId: 'client-backoff-detach',
        session: {
          sessionId: 'standalone-backoff-detach',
          workspaceCwd: '/private/standalone-backoff-detach',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        events,
        detach: vi.fn().mockReturnValueOnce(detach.promise).mockResolvedValue(),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      const recovered = createDeferred<void>();
      const availability = offline
        ? new DaemonAvailability(
            'https://offline.example',
            undefined,
            vi.fn(async () => Response.json({ features: [] })),
          )
        : undefined;
      let parked = false;
      if (availability) {
        vi.spyOn(availability, 'waitUntilAvailable').mockImplementation(() =>
          parked ? recovered.promise : Promise.resolve(),
        );
      }
      await renderWithProvider(
        <Harness />,
        {
          autoConnect: true,
          sessionId: session.sessionId,
          sessionContext: { kind: 'standalone' },
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        },
        undefined,
        availability,
      );
      expect(events).toHaveBeenCalledOnce();
      vi.useFakeTimers();
      try {
        await act(async () => {
          interruptStream.resolve();
          await flushPromises();
        });
        expect(connection?.status).toBe('disconnected');
        parked = offline;
        if (availability) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
            await flushPromises();
          });
          expect(availability.waitUntilAvailable).toHaveBeenCalledTimes(2);
        }

        let clear!: Promise<{ error?: unknown }>;
        act(() => {
          clear = requireActions(actions)
            .clearSession({ requireDetachSessionId: session.sessionId })
            .then(
              () => ({}),
              (error: unknown) => ({ error }),
            );
        });
        await act(async () => {
          await flushPromises();
        });
        expect(session.detach).toHaveBeenCalledOnce();

        let result: { error?: unknown } = {};
        if (detachBeforeBackoff) {
          await act(async () => {
            detach.resolve();
            result = await clear;
            await vi.advanceTimersByTimeAsync(1000);
            await flushPromises();
          });
          expect(result.error).toBeUndefined();
          expect(connection?.sessionId).toBeUndefined();
          expect(events).toHaveBeenCalledOnce();
          return;
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
          await flushPromises();
        });
        expect(events).toHaveBeenCalledOnce();
        expect(connection?.status).toBe('disconnected');

        await act(async () => {
          if (outcome === 'failure') detach.reject(new Error('detach failed'));
          else detach.resolve();
          result = await clear;
          await flushPromises();
        });
        if (outcome === 'failure') {
          expect(result.error).toEqual(new Error('detach failed'));
          expect(connection?.sessionId).toBe(session.sessionId);
          if (offline) {
            expect(events).toHaveBeenCalledOnce();
            await act(async () => {
              recovered.resolve();
              await flushPromises();
            });
          }
          expect(events).toHaveBeenCalledTimes(2);
        } else {
          expect(result.error).toBeUndefined();
          expect(connection?.sessionId).toBeUndefined();
          expect(events).toHaveBeenCalledOnce();
          if (offline) {
            await act(async () => {
              recovered.resolve();
              await flushPromises();
            });
            expect(events).toHaveBeenCalledOnce();
            expect(connection?.sessionId).toBeUndefined();
          }
        }
      } finally {
        interruptStream.resolve();
        detach.resolve();
        recovered.resolve();
        availability?.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['end', 'error'] as const)(
    'receives responses after failed strict detach when the stream exits with %s',
    async (streamExit) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const streamEnded = createDeferred<void>();
      const promptAccepted = createDeferred<void>();
      const responseReleased = createDeferred<void>();
      const detach = createDeferred<void>();
      const events = vi.fn(async function* continuationEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        const subscription = events.mock.calls.length;
        const abort = new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        if (subscription === 1) {
          await Promise.race([streamEnded.promise, abort]);
          if (streamExit === 'error' && !opts.signal?.aborted) {
            throw new Error('stream interrupted');
          }
          return;
        }
        await Promise.race([responseReleased.promise, abort]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 10,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'response after failed delete' },
            },
          },
        } satisfies DaemonEvent;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          data: { promptId: 'continuation-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await abort;
      });
      const submitPrompt = vi.fn(async () => {
        promptAccepted.resolve();
        return { promptId: 'continuation-prompt', lastEventId: 9 };
      });
      const session = createMockSession({
        sessionId: 'standalone-continue',
        clientId: 'client-continue',
        session: {
          sessionId: 'standalone-continue',
          workspaceCwd: '/private/standalone-continue',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('old session transcript'),
        events,
        detach: vi.fn(() => detach.promise),
        submitPrompt,
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        streamingState = useDaemonStreamingState();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      expect(events).toHaveBeenCalledOnce();
      let clear!: Promise<{ error?: unknown }>;
      act(() => {
        clear = requireActions(actions)
          .clearSession({ requireDetachSessionId: session.sessionId })
          .then(
            () => ({}),
            (error: unknown) => ({ error }),
          );
      });
      await act(async () => {
        await vi.waitFor(() => expect(session.detach).toHaveBeenCalledOnce());
        streamEnded.resolve();
        await flushPromises();
      });
      await act(async () => {
        detach.reject(new Error('detach failed'));
        expect((await clear).error).toEqual(new Error('detach failed'));
      });
      expect(connection?.sessionId).toBe(session.sessionId);
      expect(connection?.clientId).toBe(session.clientId);
      let promptSettled = false;
      let promptError: unknown;
      await act(async () => {
        void requireActions(actions)
          .sendPrompt('continue after cancelling delete')
          .then(
            () => {
              promptSettled = true;
            },
            (error: unknown) => {
              promptSettled = true;
              promptError = error;
            },
          );
        await promptAccepted.promise;
        await flushPromises();
      });
      expect(submitPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        responseReleased.resolve();
        await flushPromises();
      });
      await act(async () => {
        await expect
          .poll(
            () => ({
              eventSubscriptions: events.mock.calls.length,
              promptSettled,
              streamingState,
              receivedAnswer: blocks.some(
                (block) =>
                  block.kind === 'assistant' &&
                  block.text.includes('response after failed delete'),
              ),
            }),
            { timeout: 1000 },
          )
          .toMatchObject({
            eventSubscriptions: 2,
            promptSettled: true,
            streamingState: 'idle',
            receivedAnswer: true,
          });
      });
      expect(promptError).toBeUndefined();
    },
  );

  it.each([false, true])(
    'keeps a same-session replacement reconnecting after detach (strict clear: %s)',
    async (strictClear) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const detach = createDeferred<void>();
      const loaded = createDeferred<MockSession>();
      const close = createDeferred<void>();
      const first = createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        detach: vi.fn(() => detach.promise),
      });
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        const aborted = new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        if (events.mock.calls.length === 1)
          await Promise.race([close.promise, aborted]);
        else await aborted;
        yield* [];
      });
      const replacement = createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        events,
      });
      sdkMocks.sessions.push(first);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
      });
      await act(async () => flushPromises());
      expect(connection?.sessionId).toBe('session-a');
      sdkMocks.MockDaemonSessionClient.load.mockReturnValueOnce(loaded.promise);
      let loading!: Promise<void>;
      act(() => {
        loading = requireActions(actions).loadSession('session-a');
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(
            sdkMocks.MockDaemonSessionClient.load.mock.calls.at(-1)?.[1],
          ).toBe('session-a'),
        );
      });
      const rejected = vi.fn();
      let clearing: Promise<void> | undefined;
      if (strictClear) {
        act(() => {
          clearing = requireActions(actions)
            .clearSession({ requireDetachSessionId: 'session-a' })
            .catch(rejected);
        });
      }
      await act(async () => {
        loaded.resolve(replacement);
        await loading;
        await flushPromises();
      });
      if (strictClear) expect(events).not.toHaveBeenCalled();
      await act(async () => {
        detach.resolve();
        await clearing;
        await flushPromises();
      });
      if (strictClear) {
        expect(rejected).toHaveBeenCalledWith(
          new Error('Current session changed during detach'),
        );
      } else {
        expect(rejected).not.toHaveBeenCalled();
      }
      expect(events).toHaveBeenCalledOnce();
      expect(connection?.sessionId).toBe('session-a');
      await act(async () => {
        close.resolve();
        await expect
          .poll(() => events.mock.calls.length, { timeout: 2000 })
          .toBeGreaterThan(1);
      });
      expect(connection?.sessionId).toBe('session-a');
      expect(replacement.detach).not.toHaveBeenCalled();
    },
  );

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
    notifications?: TurnNotificationObserver,
    availability?: DaemonAvailability,
  ) {
    const defaultSessionId =
      props.autoConnect === true &&
      !Object.prototype.hasOwnProperty.call(props, 'sessionId') &&
      sdkMocks.sessions.length > 0
        ? sdkMocks.sessions[0]?.sessionId
        : undefined;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const sessionProvider = (
      <DaemonSessionProvider
        baseUrl="http://127.0.0.1:4170"
        autoConnect={false}
        {...(defaultSessionId ? { sessionId: defaultSessionId } : {})}
        {...props}
      >
        {children}
      </DaemonSessionProvider>
    );
    const provider = availability ? (
      <DaemonAvailabilityContext.Provider value={availability}>
        {sessionProvider}
      </DaemonAvailabilityContext.Provider>
    ) : (
      sessionProvider
    );
    act(() => {
      root?.render(
        notifications ? (
          <TurnNotificationContext.Provider value={notifications}>
            {provider}
          </TurnNotificationContext.Provider>
        ) : (
          provider
        ),
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }
});
