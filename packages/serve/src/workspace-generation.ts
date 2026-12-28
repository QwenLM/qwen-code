/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  GENERATION_MAX_PROMPT_BYTES,
  GENERATION_PREFLIGHT_ERRORS,
  parseWorkspaceGenerationOptions,
} from './support/acp-integration/generation.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import {
  acpMethodNotFoundPayload,
  isAcpMethodNotFoundError,
} from './server/acp-method-not-found.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { SseAdmissionCaps } from './daemon-status.js';
import {
  formatGenerationSse,
  GENERATION_HEARTBEAT_MS,
  writeGenerationSseChunk,
} from './generation-sse.js';
import { checkSseAdmission, countSseStream } from './sse-occupancy.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from './workspace-route-runtime.js';

interface WorkspaceGenerationRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
  sseAdmissionCaps?: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
}

export function getActiveWorkspaceGenerationRuntime({
  state,
  current,
}: WorkspaceEntry): WorkspaceRuntime | undefined {
  if (state !== 'active' || !current || current.guard.closed) return undefined;
  return current.runtime;
}

export function mountWorkspaceGenerationRoutes(
  app: Application,
  deps: WorkspaceGenerationRouteDeps,
): void {
  app.post('/workspace/generate', deps.mutate(), async (req, res) => {
    const body = deps.safeBody(req);
    const prompt = body['prompt'];
    if (
      typeof prompt !== 'string' ||
      prompt.trim().length === 0 ||
      Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES
    ) {
      res.status(400).json({
        error: `\`prompt\` must be a non-empty string no larger than ${GENERATION_MAX_PROMPT_BYTES} UTF-8 bytes`,
        code: 'invalid_prompt',
      });
      return;
    }
    const clientId = deps.parseClientId(req, res);
    if (clientId === null) return;
    const workspaceId = body['workspaceId'];
    const options = parseWorkspaceGenerationOptions(body);
    if (
      !options ||
      (workspaceId !== undefined &&
        (typeof workspaceId !== 'string' || !workspaceId.trim()))
    ) {
      res.status(400).json({
        error: 'Invalid workspace generation options',
        code: 'invalid_generation_options',
      });
      return;
    }
    const registry = deps.workspaceRegistry;
    const entry =
      workspaceId === undefined
        ? registry.primaryEntry
        : registry.getEntryByWorkspaceId(workspaceId);
    if (!entry) {
      sendWorkspaceMismatch(res, registry);
      return;
    }
    const currentRuntime = entry.current?.runtime;
    if (
      currentRuntime &&
      (workspaceId !== undefined ||
        options.modelPolicy !== undefined ||
        options.reasoningEffort !== undefined) &&
      !requireTrustedWorkspaceRuntime(currentRuntime, res)
    ) {
      return;
    }
    const runtime = getActiveWorkspaceGenerationRuntime(entry);
    if (!runtime) {
      sendWorkspaceRuntimeUnavailable(res, entry);
      return;
    }
    const { bridge } = runtime;
    if (!bridge.generateWorkspaceContent) {
      res.status(501).json({
        error: 'Workspace generation is not supported by this bridge',
        code: 'generation_not_supported',
      });
      return;
    }

    if (
      !checkSseAdmission({
        surface: 'generation',
        req,
        res,
        caps: deps.sseAdmissionCaps,
        daemonLog: deps.daemonLog,
      })
    ) {
      return;
    }
    const abort = new AbortController();
    let completed = false;
    const onClose = () => {
      if (!completed) abort.abort();
    };
    res.once('close', onClose);

    countSseStream('generation', req, res);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let writeChain = Promise.resolve();
    const write = (chunk: string): Promise<void> => {
      writeChain = writeChain.then(() => writeGenerationSseChunk(res, chunk));
      return writeChain;
    };
    const heartbeat = setInterval(() => {
      void write(': heartbeat\n\n').catch(() => abort.abort());
    }, GENERATION_HEARTBEAT_MS);
    heartbeat.unref();

    try {
      const stream = bridge.generateWorkspaceContent(
        prompt.trim(),
        abort.signal,
        clientId,
        options,
      );
      await write(': connected\n\n');
      for await (const event of stream) {
        await write(formatGenerationSse(event.type, event));
      }
    } catch (error) {
      if (!abort.signal.aborted && !res.destroyed) {
        if (isAcpMethodNotFoundError(error)) {
          await write(
            formatGenerationSse('error', {
              type: 'error',
              code: 'not_implemented',
              message: acpMethodNotFoundPayload(error).error,
            }),
          ).catch(() => undefined);
          return;
        }
        const kind = (error as { data?: { errorKind?: unknown } } | null)?.data
          ?.errorKind;
        const code =
          kind === 'fast_model_unavailable' ||
          kind === 'reasoning_not_supported'
            ? kind
            : 'generation_failed';
        if (code === 'generation_failed') {
          writeStderrLine(
            `qwen serve: POST /workspace/generate failed: ${
              error instanceof Error
                ? (error.stack ?? error.message)
                : String(error)
            }`,
          );
        }
        await write(
          formatGenerationSse('error', {
            type: 'error',
            code,
            message:
              code === 'generation_failed'
                ? 'Generation failed'
                : GENERATION_PREFLIGHT_ERRORS[code],
          }),
        ).catch(() => undefined);
      }
    } finally {
      completed = true;
      clearInterval(heartbeat);
      res.off('close', onClose);
      if (!res.destroyed) res.end();
    }
  });
}
