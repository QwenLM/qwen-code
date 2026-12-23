/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';
import * as sessionArchive from '../server/session-archive.js';
import { ACP_CONNECTION_HEADER, mountAcpHttp } from './index.js';
import type { MountAcpHttpOptions } from './index.js';
import { QWEN_METHOD_NS } from './json-rpc.js';

type MountOptions = MountAcpHttpOptions;

describe('ACP worktree-claim source liveness', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-claim-probe-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['primary', 'secondary'] as const)(
    'passes live-source context through %s session deletion',
    async (kind) => {
      const primary = makeRetentionRepo(root, 'primary');
      const secondary = makeRetentionRepo(root, 'secondary');
      const bridge = {
        getSessionSummary: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
      } as unknown as Parameters<typeof mountAcpHttp>[1];
      const secondaryRuntime = {
        ...secondary.runtime,
        primary: false,
        bridge,
      } as WorkspaceRuntime;
      const primaryRuntime = { ...primary.runtime, bridge };
      const registry = createWorkspaceRegistry([
        primaryRuntime,
        secondaryRuntime,
      ]);
      const target = kind === 'primary' ? registry.primary : secondaryRuntime;
      const route =
        kind === 'primary'
          ? '/acp'
          : `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceId)}/acp`;
      const app = express();
      app.use(express.json());
      const handle = mountAcpHttp(app, bridge, {
        enabled: true,
        boundWorkspace: primary.repo,
        daemonEnv: primary.runtime.env.effectiveEnv,
        workspace: {} as MountOptions['workspace'],
        workspaceRegistry: registry,
        requestedSessionIdAdmission:
          {} as MountOptions['requestedSessionIdAdmission'],
        workspaceRememberLane: {
          dispose: vi.fn(),
        } as unknown as MountOptions['workspaceRememberLane'],
      });
      expect(handle).toBeDefined();
      if (kind === 'secondary') {
        handle?.ensureWorkspaceRememberLane(secondaryRuntime.workspaceId);
      }
      const deleted = vi
        .spyOn(sessionArchive, 'deleteDaemonSessions')
        .mockResolvedValue({ removed: [], notFound: [], errors: [] });
      try {
        const initialized = await request(app)
          .post(route)
          .send({ jsonrpc: '2.0', id: 'init', method: 'initialize' });
        expect(initialized.status).toBe(200);
        const connectionId = initialized.headers[ACP_CONNECTION_HEADER];
        expect(connectionId).toEqual(expect.any(String));
        const response = await request(app)
          .post(route)
          .set(ACP_CONNECTION_HEADER, connectionId)
          .send({
            jsonrpc: '2.0',
            id: 'delete',
            method: `${QWEN_METHOD_NS}sessions/delete`,
            params: { sessionIds: ['owned-session'] },
          });
        expect(response.status).toBe(202);
        await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
        const probe = deleted.mock.calls[0]![0].isClaimWorkspaceActive;
        expect(probe).toEqual(expect.any(Function));
        expect(probe!(target.workspaceCwd)).toBe(true);
        expect(probe!(path.join(root, 'unknown-workspace'))).toBe(false);
        if (kind === 'primary') {
          expect(
            registry.beginReplacement(registry.primaryEntry, primary.head),
          ).toBe(true);
        } else {
          expect(registry.beginDrain(target)).toBe(true);
        }
        expect(probe!(target.workspaceCwd)).toBe(false);
      } finally {
        handle?.dispose();
      }
    },
    20_000,
  );
});
