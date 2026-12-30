/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Test-only Broker->Worker loopback proxy wrapper for FG8d's
// `cancel-status-unavailable` gate (#14399). Launched via the broker's
// `--qwen.managed-agent.runtime-broker.node-executable` hook:
//   node hosted-worker-status-proxy.mjs <real-node> <worker-args...>
// Passes the stdin boot record straight to the real managed-runtime worker,
// rewrites only the ready record's loopback `url` to this proxy's origin,
// streams every other request unchanged, and parks `shell-status` calls on
// `/internal/managed-runtime/v3/shells` while the case workspace holds the
// hold marker file.

import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { clearInterval, setInterval } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';

export const SHELL_CONTROL_PATH = '/internal/managed-runtime/v3/shells';
export const WORKER_HOLD_FILENAME = 'fg8-worker-hold-shell-status';
export const WORKER_LOG_FILENAME = 'fg8-worker-shell-log.jsonl';

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', reject);
  });
}

function readReadyLineAndDrain(child) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    const fail = (message) => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    };
    child.stdout.on('data', (chunk) => {
      if (settled) {
        // Keep draining stdout for the worker's lifetime: the worker treats a
        // closed stdout pipe as fatal.
        return;
      }
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) {
        chunks.push(chunk);
        return;
      }
      chunks.push(chunk.subarray(0, newlineIndex));
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdout.on('end', () =>
      fail('Managed worker closed stdout before ready'),
    );
    child.stdout.on('error', (error) => fail(String(error)));
    child.once('exit', (code, signal) =>
      fail(
        `Managed worker exited before ready (code=${code}, signal=${signal})`,
      ),
    );
    child.once('error', (error) => fail(String(error)));
  });
}

function extractWorkspaceDir(bootBytes) {
  try {
    const parsed = JSON.parse(bootBytes.toString('utf8'));
    if (typeof parsed?.mountRoot === 'string' && parsed.mountRoot.length > 0) {
      return parsed.mountRoot;
    }
    if (
      typeof parsed?.workspaceCwd === 'string' &&
      parsed.workspaceCwd.length > 0
    ) {
      return parsed.workspaceCwd;
    }
  } catch {
    // Pass malformed boot records through untouched so the real worker refuses them.
  }
  return null;
}

function appendShellLog(logFile, entry) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Best-effort witness log; never crash the proxy mid-flight.
  }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('aborted', () => reject(new Error('client aborted request body')));
    req.on('error', reject);
  });
}

function forwardBuffered(upstream, req, res, body) {
  const headers = { ...req.headers, host: upstream.host };
  delete headers['transfer-encoding'];
  headers['content-length'] = String(body.length);
  const upstreamReq = httpRequest(
    {
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers,
    },
    (upstreamRes) => {
      if (res.destroyed || res.writableEnded) {
        upstreamRes.resume();
        return;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstreamReq.on('error', () => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Upstream worker unreachable');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.once('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });
  upstreamReq.end(body);
}

function forwardStreamed(upstream, req, res) {
  const headers = { ...req.headers, host: upstream.host };
  const upstreamReq = httpRequest(
    {
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers,
    },
    (upstreamRes) => {
      if (res.destroyed || res.writableEnded) {
        upstreamRes.resume();
        return;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstreamReq.on('error', () => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Upstream worker unreachable');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.once('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });
  req.pipe(upstreamReq);
}

async function main() {
  const [realNode, ...workerArgs] = process.argv.slice(2);
  if (!realNode || workerArgs.length === 0) {
    process.exit(2);
  }

  const bootBytes = await readAllStdin();
  const workspaceDir = extractWorkspaceDir(bootBytes);
  const holdFile = workspaceDir
    ? path.join(workspaceDir, WORKER_HOLD_FILENAME)
    : null;
  const logFile = workspaceDir
    ? path.join(workspaceDir, WORKER_LOG_FILENAME)
    : null;

  const child = spawn(realNode, workerArgs, {
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  let shuttingDown = false;
  const wakeParked = new Set();
  let server = null;

  const stopProxy = () => {
    shuttingDown = true;
    for (const wake of wakeParked) {
      wake();
    }
    wakeParked.clear();
    if (server) {
      server.closeAllConnections();
      server.close();
      server = null;
    }
  };

  const forwardStop = (signal) => {
    stopProxy();
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Child already gone.
      }
    } else {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => forwardStop('SIGTERM'));
  process.on('SIGINT', () => forwardStop('SIGINT'));
  process.stdout.on('error', () => forwardStop('SIGTERM'));

  child.once('exit', (code, signal) => {
    stopProxy();
    process.exit(code ?? (signal ? 1 : 0));
  });

  child.stdin.on('error', () => {
    // Worker may close stdin early on a malformed boot record.
  });
  child.stdin.end(bootBytes);

  try {
    const readyLine = await readReadyLineAndDrain(child);
    const readyRecord = JSON.parse(readyLine);
    const upstream = new URL(readyRecord.url);

    const waitWhileHeld = (res, socket) =>
      new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = (aborted) => {
          if (done) return;
          done = true;
          if (timer) clearInterval(timer);
          wakeParked.delete(onShutdown);
          res.off('close', onResponseClose);
          socket?.off('close', onSocketClose);
          resolve(aborted);
        };
        const onShutdown = () => finish(true);
        const onResponseClose = () => {
          if (!res.writableEnded) finish(true);
        };
        const onSocketClose = () => finish(true);
        wakeParked.add(onShutdown);
        res.once('close', onResponseClose);
        socket?.once('close', onSocketClose);
        timer = setInterval(() => {
          if (shuttingDown || res.destroyed || socket?.destroyed) {
            finish(true);
          } else if (!holdFile || !existsSync(holdFile)) {
            finish(false);
          }
        }, 50);
      });

    server = createServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method !== 'POST' || pathname !== SHELL_CONTROL_PATH) {
        forwardStreamed(upstream, req, res);
        return;
      }

      let body;
      try {
        body = await readRequestBody(req);
      } catch {
        return;
      }

      let kind = null;
      let targetOperationId = null;
      let operationId = null;
      try {
        const parsed = JSON.parse(body.toString('utf8'));
        const operation = parsed?.operation;
        if (typeof operation?.kind === 'string') {
          kind = operation.kind;
        }
        if (typeof operation?.targetOperationId === 'string') {
          targetOperationId = operation.targetOperationId;
        }
        if (typeof operation?.operationId === 'string') {
          operationId = operation.operationId;
        }
      } catch {
        // Malformed control bodies relay straight to the worker.
      }

      if (kind === 'shell-status' && holdFile && existsSync(holdFile)) {
        appendShellLog(logFile, {
          ts: Date.now(),
          kind,
          action: 'parked',
          targetOperationId,
          operationId,
          path: pathname,
        });
        const aborted = await waitWhileHeld(res, req.socket);
        if (aborted || shuttingDown || res.destroyed || req.socket?.destroyed) {
          appendShellLog(logFile, {
            ts: Date.now(),
            kind,
            action: 'aborted',
            targetOperationId,
            operationId,
            path: pathname,
          });
          return;
        }
        appendShellLog(logFile, {
          ts: Date.now(),
          kind,
          action: 'released',
          targetOperationId,
          operationId,
          path: pathname,
        });
        forwardBuffered(upstream, req, res, body);
        return;
      }

      if (kind === 'shell-status' || kind === 'shell-terminate') {
        appendShellLog(logFile, {
          ts: Date.now(),
          kind,
          action: 'forwarded',
          targetOperationId,
          operationId,
          path: pathname,
        });
      }
      forwardBuffered(upstream, req, res, body);
    });
    server.requestTimeout = 0;
    server.keepAliveTimeout = 60_000;

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Proxy failed to bind a loopback TCP port');
    }

    const rewrittenReady = {
      ...readyRecord,
      url: `http://127.0.0.1:${address.port}`,
    };
    process.stdout.write(`${JSON.stringify(rewrittenReady)}\n`);
  } catch (error) {
    forwardStop('SIGTERM');
    throw error;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch(() => {
    process.exit(1);
  });
}
