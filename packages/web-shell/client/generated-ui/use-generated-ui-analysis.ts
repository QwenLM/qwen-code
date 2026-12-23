/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { createDaemonRestRequest } from '../daemon/rest-request';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import type { FrameResource } from '../mcp-app/McpAppFrame';
import type { GeneratedUiSurface } from './GeneratedUiSurface';
import { usageSnapshot, type UsageSelection } from './usage-snapshot';

type Surface = ComponentProps<typeof GeneratedUiSurface>;
type Snapshot = NonNullable<ReturnType<typeof usageSnapshot>>;
interface Page {
  baseUrl: string;
  /** Use a stable REST binding for one daemon and credential lifetime. */
  request: ReturnType<typeof createDaemonRestRequest>;
  workspace: Pick<
    DaemonWorkspaceCapability,
    'id' | 'trusted' | 'workspaceGeneration' | 'ssh' | 'kind'
  >;
  usage: UsageSelection;
}

type Analyze = (
  data: Snapshot['data'],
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

async function generate(
  analyze: Analyze,
  data: Snapshot['data'],
  signal: AbortSignal,
): Promise<FrameResource['toolResult'] | 'unavailable' | undefined> {
  const deadline = AbortSignal.timeout(60_000);
  const requestSignal = AbortSignal.any([signal, deadline]);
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

export function useGeneratedUiAnalysis(page: Page | null) {
  const readOnly = useContext(McpAppReadOnlyContext);
  const workspace = page?.workspace;
  const snapshot =
    page &&
    !readOnly &&
    import.meta.env.MODE !== 'transcript' &&
    workspace?.trusted &&
    !workspace.kind &&
    !workspace.ssh &&
    workspace.workspaceGeneration &&
    /^[a-zA-Z0-9_-]+$/.test(workspace.id)
      ? usageSnapshot(page.usage)
      : undefined;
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
  const [current, setCurrent] = useState<{
    owner: typeof owner;
    surface: Surface;
  }>();
  const surface = current?.owner === owner ? current.surface : undefined;

  function close() {
    if (active.current?.owner !== owner) return;
    active.current.surface = undefined;
    pending.current?.abort();
    pending.current = null;
    setCurrent(undefined);
  }

  useLayoutEffect(() => {
    setCurrent(undefined);
    if (!expiresAt) return;
    active.current = { owner };
    const timer = setTimeout(() => {
      active.current = null;
      pending.current?.abort();
      pending.current = null;
      setCurrent(undefined);
    }, expiresAt - Date.now());
    return () => {
      clearTimeout(timer);
      active.current = null;
      pending.current?.abort();
      pending.current = null;
    };
  }, [owner, expiresAt]);

  async function run(analyze: Analyze) {
    if (
      !page ||
      !scopeId ||
      !snapshot ||
      !request ||
      !workspace?.workspaceGeneration ||
      Date.now() >= snapshot.expiresAt
    )
      return;
    const binding = active.current;
    if (
      binding?.owner !== owner ||
      binding.surface !== surface ||
      pending.current
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const { id, workspaceGeneration } = workspace;
    const path = `/workspaces/${encodeURIComponent(id)}/generated-ui/runtime?workspaceGeneration=${encodeURIComponent(workspaceGeneration)}`;
    const access = async (method: 'GET' | 'HEAD') => {
      const accessSignal = AbortSignal.any([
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
        response.redirected ||
        response.status !== (method === 'GET' ? 200 : 204)
      )
        throw new Error('Page authorization failed');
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
          runtime.workspaceGeneration !== workspaceGeneration ||
          typeof runtime.appHtml !== 'string' ||
          !runtime.appHtml.trim() ||
          new TextEncoder().encode(runtime.appHtml).length > 1024 * 1024
        )
          return close();
        host = { scopeId, baseUrl: page.baseUrl, appHtml: runtime.appHtml };
      }
      if (signal.aborted || Date.now() >= snapshot.expiresAt) return;
      const result = await generate(analyze, snapshot.data, signal);
      if (signal.aborted) return;
      if (!result) return close();
      await access('HEAD');
      if (signal.aborted || Date.now() >= snapshot.expiresAt) return;
      const analysis: Surface['analysis'] =
        result === 'unavailable'
          ? { status: 'unavailable', view: surface?.analysis.view }
          : { status: 'ready', view: { scopeId, result } };
      binding.surface = { host, analysis };
      setCurrent({ owner, surface: binding.surface });
    } catch {
      if (!signal.aborted) close();
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }
  return { surface, run, close };
}
