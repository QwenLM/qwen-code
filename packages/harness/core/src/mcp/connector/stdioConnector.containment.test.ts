/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression: a stdio server launched through a wrapper (`npx` / `npm exec`
 * shape) spawns the real server as a grandchild. Closing the transport must
 * reap the whole tree, not just the direct child, or the grandchild is
 * reparented to init and accumulates as an orphan.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { StdioMcpConnector } from './stdioConnector.js';
import type { McpConnectorContext } from './types.js';

const WRAPPER_SOURCE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
});
fs.writeFileSync(process.argv[2], String(child.pid));
setInterval(() => {}, 1000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function makeContext(): McpConnectorContext {
  return {
    debugMode: false,
    cliConfig: {
      isTrustedFolder: () => true,
      sanitizationConfig: {
        allowedEnvironmentVariables: [],
        blockedEnvironmentVariables: [],
        enableEnvironmentVariableRedaction: false,
      },
    },
  } as unknown as McpConnectorContext;
}

describe('stdio connector process-tree containment', () => {
  it('closing the transport reaps the wrapper grandchild, not only the direct child', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'mcp-stdio-tree-'));
    const wrapper = path.join(dir, 'wrapper.cjs');
    const pidFile = path.join(dir, 'grandchild.pid');
    await fs.writeFile(wrapper, WRAPPER_SOURCE);

    const connector = new StdioMcpConnector();
    const { transport } = await connector.connect(
      {
        serverName: 'wrapped-server',
        config: { command: process.execPath, args: [wrapper, pidFile] },
      },
      makeContext(),
    );

    let grandPid = 0;
    try {
      await transport.start();
      expect(
        await waitFor(() => {
          try {
            grandPid = Number(readFileSync(pidFile, 'utf8'));
            return Number.isInteger(grandPid) && grandPid > 1;
          } catch {
            return false;
          }
        }, 5000),
      ).toBe(true);
      expect(isAlive(grandPid)).toBe(true);

      const closing = transport.close();
      expect(transport.close()).toBe(closing);
      await closing;

      // The grandchild must exit with the tree; before containment it survived
      // the close and was reparented to init.
      expect(await waitFor(() => !isAlive(grandPid), 5000)).toBe(true);
    } finally {
      if (grandPid > 1 && isAlive(grandPid)) {
        try {
          process.kill(grandPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      await transport.close().catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20000);
});