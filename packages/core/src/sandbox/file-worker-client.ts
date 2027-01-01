/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import {
  executionLaunch,
  executionLauncherEnabled,
} from '../utils/execution-launcher.js';
import { executeSandbox } from './execute-sandbox.js';
import {
  sandboxAsset,
  type ExecutionSandboxPolicy,
} from './sandbox-execution.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  encodeSandboxWriteRequest,
  MAX_FILE_HEADER_BYTES,
  type SandboxWriteRequest,
} from './file-worker-protocol.js';

export async function writeSandboxFile(
  policy: ExecutionSandboxPolicy | undefined,
  request: SandboxWriteRequest,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (!policy) {
    if (!executionLauncherEnabled)
      throw new Error('Missing execution launcher.');
    const launch = executionLaunch(
      getJsInterpreterCommand(import.meta.url).command,
      [sandboxAsset('file-worker')],
    );
    const input = encodeSandboxWriteRequest(request);
    return new Promise<void>((resolve, reject) => {
      const child = execFile(
        launch.command,
        launch.args,
        {
          signal,
          cwd: '/',
          env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
          maxBuffer: MAX_FILE_HEADER_BYTES,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          try {
            checkReply(stdout, error?.code ?? 0, stderr);
            resolve();
          } catch (e) {
            reject(e);
          }
        },
      );
      child.stdin?.on('error', reject);
      child.stdin?.end(input);
    });
  }
  if (policy.filesystem === 'read-only') {
    throw Object.assign(
      new Error('File writes are disabled by the read-only sandbox policy.'),
      { code: 'EROFS' },
    );
  }
  const stdin = encodeSandboxWriteRequest(request);
  let reply = '';
  let diagnostics = '';
  const appendBounded = (current: string, chunk: string) =>
    (current + chunk).slice(-MAX_FILE_HEADER_BYTES);
  const handle = await executeSandbox(
    policy,
    {
      executable: getJsInterpreterCommand(import.meta.url).command,
      args: [sandboxAsset('file-worker')],
      cwd: policy.workspace,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdin,
    },
    (event) => {
      if (event.type !== 'data' || typeof event.chunk !== 'string') return;
      if (event.stream === 'stdout') reply = appendBounded(reply, event.chunk);
      else if (event.stream === 'stderr')
        diagnostics = appendBounded(diagnostics, event.chunk);
    },
    signal,
    false,
    {},
    { streamStdout: true },
  );
  const result = await handle.result;
  if (
    result.sandboxStatus.state !== 'confirmed' ||
    result.error ||
    result.aborted
  ) {
    const detail = [result.error?.message, diagnostics || result.output]
      .filter(Boolean)
      .join('\n');
    throw new Error(
      `Sandbox file write failed (${result.sandboxStatus.state}): ${detail}`,
    );
  }
  checkReply(
    reply,
    result.sandboxStatus.exitCode,
    diagnostics || result.output,
  );
}

function checkReply(
  reply: string,
  exitCode: number | string | null | undefined,
  diagnostics: string,
) {
  let parsedReply: Record<string, unknown> | undefined;
  try {
    parsedReply = JSON.parse(reply.trim()) as Record<string, unknown>;
  } catch {
    if (exitCode === 0) throw new Error('Invalid sandbox file worker reply.');
    throw new Error(
      `Sandbox file worker exited ${exitCode}: ${diagnostics || reply || 'invalid reply'}`,
    );
  }
  if (exitCode === 0 && parsedReply['ok'] === true) return;
  if (parsedReply['ok'] === false && typeof parsedReply['error'] === 'string') {
    throw Object.assign(new Error(parsedReply['error']), {
      ...(typeof parsedReply['code'] === 'string'
        ? { code: parsedReply['code'] }
        : {}),
    });
  }
  throw new Error('Invalid sandbox file worker reply.');
}
