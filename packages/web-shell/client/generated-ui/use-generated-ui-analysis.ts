/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { createDaemonRestRequest } from '../daemon/rest-request';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import { composeSignals } from '../utils/compose-signals';
import type { FrameResource } from '../mcp-app/McpAppFrame';
import type { GeneratedUiSurface } from './GeneratedUiSurface';
import {
  inspectUsageSnapshot,
  type UsageSelection,
  type UsageSnapshot,
} from './usage-snapshot';

type Surface = ComponentProps<typeof GeneratedUiSurface>;
export interface GeneratedUiPage {
  baseUrl: string;
  /** Use a stable REST binding for one daemon and credential lifetime. */
  request: ReturnType<typeof createDaemonRestRequest>;
  workspace: Pick<
    DaemonWorkspaceCapability,
    | 'id'
    | 'trusted'
    | 'workspaceGeneration'
    | 'ssh'
    | 'kind'
    | 'generatedUiAvailable'
  >;
  usage: UsageSelection;
}

type Analyze = (
  data: UsageSnapshot['data'],
  signal: AbortSignal,
) => Promise<Response>;

// A transport can ignore cancellation. Do not let it block the next explicit attempt.
function untilAborted<T>(signal: AbortSignal, operation: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    operation
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

async function watchPolicy(
  request: GeneratedUiPage['request'],
  path: string,
  signal: AbortSignal,
  onRevoked: () => void,
) {
  const streamController = new AbortController();
  const stopStream = () => streamController.abort();
  signal.addEventListener('abort', stopStream, { once: true });
  const handshake = AbortSignal.timeout(10_000);
  const openSignal = composeSignals([signal, handshake]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await untilAborted(
      openSignal,
      request(path, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store',
        redirect: 'error',
        signal: streamController.signal,
      }),
    );
    if (
      signal.aborted ||
      response.redirected ||
      response.status !== 200 ||
      !response.headers
        .get('content-type')
        ?.toLowerCase()
        .includes('text/event-stream') ||
      !response.body
    ) {
      if (!signal.aborted) onRevoked();
      return;
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let ready = false;
    while (!signal.aborted) {
      // The daemon heartbeats every 25s; a silent half-open connection must
      // fail closed instead of keeping an authorized view until snapshot expiry.
      const readSignal = ready
        ? composeSignals([signal, AbortSignal.timeout(60_000)])
        : openSignal;
      const { done, value } = await untilAborted(readSignal, reader.read());
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const event = frame
          .split(/\r?\n/)
          .find((line) => line.startsWith('event:'))
          ?.slice('event:'.length)
          .trim();
        if (event === 'ready') ready = true;
        if (event === 'revoked') {
          if (!signal.aborted) onRevoked();
          return;
        }
      }
    }
    if (!signal.aborted) onRevoked();
  } catch {
    if (!signal.aborted) onRevoked();
  } finally {
    signal.removeEventListener('abort', stopStream);
    streamController.abort();
    void reader?.cancel().catch(() => {});
  }
}

async function generate(
  analyze: Analyze,
  data: UsageSnapshot['data'],
  signal: AbortSignal,
): Promise<
  FrameResource['toolResult'] | 'unavailable' | 'revoked' | undefined
> {
  const deadline = AbortSignal.timeout(60_000);
  const requestSignal = composeSignals([signal, deadline]);
  try {
    const response = await untilAborted(
      requestSignal,
      analyze(data, requestSignal),
    );
    if (
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    )
      return 'unavailable';
    if (response.status === 401) return 'revoked';
    if (response.status === 403 || response.status === 409) {
      // Model failures can also return 403/409 without revoking page access.
      const body = await untilAborted(requestSignal, response.json()).catch(
        (error) => {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        },
      );
      return body?.code === 'generated_ui_unavailable' ||
        body?.code === 'operator_required' ||
        body?.code === 'workspace_generation_changed'
        ? 'revoked'
        : undefined;
    }
    if (!response.ok) return;
    const result: FrameResource['toolResult'] = await untilAborted(
      requestSignal,
      response.json(),
    );
    if (
      !result ||
      result.isError ||
      !Array.isArray(result.content) ||
      typeof result.structuredContent?.['title'] !== 'string' ||
      typeof result.structuredContent?.['summary'] !== 'string'
    )
      return;
    return deadline.aborted ? 'unavailable' : result;
  } catch (error) {
    if (
      deadline.aborted ||
      error instanceof TypeError ||
      (error instanceof DOMException &&
        ['TimeoutError', 'NetworkError'].includes(error.name))
    )
      return 'unavailable';
    return;
  }
}

type Attempt = 'idle' | 'running' | 'failed' | 'revoked' | 'expired';
type SnapshotIssue = 'expired' | 'clock-skew';

export function useGeneratedUiAnalysis(page: GeneratedUiPage | null): {
  surface: Surface | undefined;
  run: (analyze: Analyze) => Promise<void>;
  close: () => void;
  cancel: () => void;
  ready: boolean;
  attempt: Attempt;
  snapshotIssue?: SnapshotIssue;
} {
  const readOnly = useContext(McpAppReadOnlyContext);
  const workspace = page?.workspace;
  const eligible = Boolean(
    page &&
      !readOnly &&
      import.meta.env.MODE !== 'transcript' &&
      workspace?.trusted &&
      !workspace.kind &&
      !workspace.ssh &&
      workspace.generatedUiAvailable !== false &&
      workspace.workspaceGeneration &&
      typeof workspace.id === 'string' &&
      /^[a-zA-Z0-9_-]+$/.test(workspace.id),
  );
  const inspected = eligible && page ? inspectUsageSnapshot(page.usage) : null;
  const snapshot = inspected?.ok ? inspected.snapshot : undefined;
  const scopeId =
    snapshot &&
    JSON.stringify([
      page?.baseUrl,
      workspace?.id,
      workspace?.workspaceGeneration,
      snapshot.key,
    ]);
  const request = page?.request;
  const expiresAt = snapshot?.expiresAt;
  const owner = useMemo(() => ({ scopeId, request }), [scopeId, request]);
  const active = useRef<{ owner: typeof owner; surface?: Surface } | null>(
    null,
  );
  const pending = useRef<AbortController | null>(null);
  const [attempt, setAttempt] = useState<Attempt>('idle');
  const [current, setCurrent] = useState<{
    owner: typeof owner;
    surface: Surface;
  }>();
  const surface = current?.owner === owner ? current.surface : undefined;
  const hasView = Boolean(surface?.analysis.view);
  const workspaceId = workspace?.id;
  const workspaceGeneration = workspace?.workspaceGeneration;

  function teardown(next: Attempt) {
    if (active.current?.owner !== owner) return;
    active.current.surface = undefined;
    pending.current?.abort();
    pending.current = null;
    setCurrent(undefined);
    setAttempt(next);
  }

  function close() {
    teardown('idle');
  }

  useLayoutEffect(() => {
    setCurrent(undefined);
    setAttempt('idle');
    if (!expiresAt) return;
    active.current = { owner };
    const timer = setTimeout(() => {
      active.current = null;
      pending.current?.abort();
      pending.current = null;
      setCurrent(undefined);
      setAttempt('expired');
    }, expiresAt - Date.now());
    return () => {
      clearTimeout(timer);
      active.current = null;
      pending.current?.abort();
      pending.current = null;
    };
  }, [owner, expiresAt]);

  useEffect(() => {
    if (!hasView || !request || !workspaceId || !workspaceGeneration) return;
    const controller = new AbortController();
    const eventsPath = `/workspaces/${encodeURIComponent(workspaceId)}/generated-ui/events?workspaceGeneration=${encodeURIComponent(workspaceGeneration)}`;
    void watchPolicy(request, eventsPath, controller.signal, () => {
      if (active.current?.owner !== owner) return;
      active.current.surface = undefined;
      pending.current?.abort();
      pending.current = null;
      setCurrent(undefined);
      setAttempt('revoked');
    });
    return () => {
      controller.abort();
    };
  }, [owner, hasView, request, workspaceId, workspaceGeneration]);

  async function run(analyze: Analyze) {
    if (
      !page ||
      !scopeId ||
      !snapshot ||
      !request ||
      !workspace?.workspaceGeneration
    )
      return;
    if (Date.now() >= snapshot.expiresAt) {
      teardown('expired');
      return;
    }
    const binding = active.current;
    if (
      binding?.owner !== owner ||
      binding.surface !== surface ||
      pending.current
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    setAttempt('running');
    const { signal } = controller;
    const { id, workspaceGeneration: generation } = workspace;
    const path = `/workspaces/${encodeURIComponent(id)}/generated-ui/runtime?workspaceGeneration=${encodeURIComponent(generation)}`;
    class AuthorizationError extends Error {}
    const access = async (method: 'GET' | 'HEAD') => {
      const accessSignal = composeSignals([
        signal,
        AbortSignal.timeout(10_000),
      ]);
      const response = await untilAborted(
        accessSignal,
        request(path, {
          method,
          cache: 'no-store',
          redirect: 'error',
          signal: accessSignal,
        }),
      );
      if (
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        throw new Error('Runtime temporarily unavailable');
      }
      if (
        response.redirected ||
        response.status === 401 ||
        response.status === 403 ||
        response.status === 409
      )
        throw new AuthorizationError('Page authorization failed');
      if (response.status !== (method === 'GET' ? 200 : 204))
        throw new Error('Unexpected runtime response');
      if (method === 'GET') return untilAborted(accessSignal, response.json());
      return undefined;
    };
    try {
      let host = surface?.host;
      if (host) {
        await access('HEAD');
      } else {
        const runtime = await access('GET');
        signal.throwIfAborted();
        if (
          runtime?.version !== 1 ||
          runtime.workspaceId !== id ||
          runtime.workspaceGeneration !== generation ||
          typeof runtime.appHtml !== 'string' ||
          !runtime.appHtml.trim() ||
          new TextEncoder().encode(runtime.appHtml).length > 1024 * 1024
        )
          throw new Error('Invalid runtime');
        host = { scopeId, baseUrl: page.baseUrl, appHtml: runtime.appHtml };
      }
      if (signal.aborted) return;
      if (Date.now() >= snapshot.expiresAt) return teardown('expired');
      const result = await generate(analyze, snapshot.data, signal);
      if (signal.aborted) return;
      if (result === 'revoked') return teardown('revoked');
      if (Date.now() >= snapshot.expiresAt) return teardown('expired');
      if (!result) throw new Error('Invalid analysis');
      await access('HEAD');
      if (signal.aborted) return;
      if (Date.now() >= snapshot.expiresAt) return teardown('expired');
      const analysis: Surface['analysis'] =
        result === 'unavailable'
          ? { status: 'unavailable', view: surface?.analysis.view }
          : { status: 'ready', view: { scopeId, result } };
      binding.surface = { host, analysis };
      setCurrent({ owner, surface: binding.surface });
      setAttempt('idle');
    } catch (error) {
      if (!signal.aborted) {
        teardown(error instanceof AuthorizationError ? 'revoked' : 'failed');
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }
  const snapshotIssue: SnapshotIssue | undefined =
    attempt === 'expired'
      ? 'expired'
      : inspected && !inspected.ok && inspected.reason !== 'invalid'
        ? inspected.reason
        : undefined;
  return {
    surface,
    run,
    close,
    cancel() {
      if (active.current?.owner !== owner || !pending.current) return;
      pending.current.abort();
      pending.current = null;
      setAttempt('idle');
    },
    ready: Boolean(snapshot) && attempt !== 'expired',
    attempt,
    ...(snapshotIssue ? { snapshotIssue } : {}),
  };
}
