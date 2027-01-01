/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedAutofixPrWatchesRoutes } from './autofix-pr-watches.js';

function runtime(workspaceId: string, workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

describe('autofix-pr watches batch non-repository reason', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const dir of roots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('POST /autofix-pr/watches carries the confirmed non-repository reason for fast-path non-git workspaces', async () => {
    const plainA = mkdtempSync(join(tmpdir(), 'autofix-batch-plain-a-'));
    const plainB = mkdtempSync(join(tmpdir(), 'autofix-batch-plain-b-'));
    roots.push(plainA, plainB);
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        runtime('primary', plainA),
        runtime('second', plainB),
      ]),
    });
    const prime = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: ['primary', 'second'] });
    expect(prime.status).toBe(200);
    // The first scan records the confirmed non-Git directories; a follow-up
    // batch takes the confirmed non-Git fast path and must keep the reason.
    const res = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: ['primary', 'second'] });
    expect(res.status).toBe(200);
    expect(res.body.workspaces).toEqual([
      {
        workspace: 'primary',
        workspaceId: 'primary',
        cwd: plainA,
        available: false,
        reason: 'not-a-repository',
      },
      {
        workspace: 'second',
        workspaceId: 'second',
        cwd: plainB,
        available: false,
        reason: 'not-a-repository',
      },
    ]);
  });
});
