/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  restoreEnv,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  fakeStatusProvider,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionNotFoundError } from './acp-session-bridge.js';
import type {
  ServeSessionHooksStatus,
  ServeWorkspaceMcpStatus,
  ServeWorkspaceSkillsStatus,
  ServeWorkspaceToolsStatus,
} from '@qwen-code/acp-bridge/status';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

describe('createServeApp', () => {
  describe('read-only status routes', () => {
    it('registers workspace permissions without settings persistence and requires a live session for writes', async () => {
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-permissions-readonly-'),
      );
      try {
        const expectedWorkspaceCwd = await fsp.realpath(wsRoot);
        const bridge = fakeBridge();
        const invokeWorkspaceCommand = vi.fn(async () => {
          throw new SessionNotFoundError('workspace-command:qwen/permissions');
        });
        bridge.invokeWorkspaceCommand = invokeWorkspaceCommand;
        const app = createServeApp(
          { ...baseOpts, workspace: wsRoot, token: 'secret' },
          undefined,
          { bridge, statusProvider: fakeStatusProvider },
        );

        const read = await request(app)
          .get('/workspace/permissions')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(read.status).toBe(200);
        expect(read.body.v).toBe(1);

        const write = await request(app)
          .post('/workspace/permissions')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({
            scope: 'user',
            ruleType: 'allow',
            rules: ['Bash(git status)'],
          });
        expect(write.status).toBe(409);
        expect(write.body.code).toBe('permission_session_required');
        expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
          'qwen/permissions/setRules',
          {
            cwd: expectedWorkspaceCwd,
            scope: 'user',
            ruleType: 'allow',
            rules: ['Bash(git status)'],
          },
          undefined,
        );
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('returns workspace MCP status from the bridge', async () => {
      expectFixtureIntervalsReleased();
      const payload: ServeWorkspaceMcpStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        discoveryState: 'completed',
        servers: [
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'docs',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
            description: 'Docs server',
          },
        ],
      };
      const bridge = fakeBridge({ workspaceMcpImpl: async () => payload });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, statusProvider: fakeStatusProvider },
      );
      const res = await request(app)
        .get('/workspace/mcp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(payload);
      expect(bridge.workspaceMcpCalls).toBe(1);
    });

    it('round-trips PR 14 budget fields on /workspace/mcp', async () => {
      // Issue #4175 PR 14. The route is a thin JSON forwarder, so the
      // assertion is structural: the new fields (`clientCount`,
      // `clientBudget`, `budgetMode`, `budgets[]`, per-server
      // `disabledReason`) must survive verbatim. Catches future
      // serialization regressions that drop unknown optional fields.
      const payload: ServeWorkspaceMcpStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        discoveryState: 'completed',
        clientCount: 3,
        clientBudget: 2,
        budgetMode: 'enforce',
        budgets: [
          {
            kind: 'mcp_budget',
            scope: 'session',
            status: 'error',
            errorKind: 'budget_exhausted',
            hint: 'Raise --mcp-client-budget or remove servers.',
            liveCount: 2,
            budget: 2,
            mode: 'enforce',
            refusedCount: 1,
          },
        ],
        servers: [
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'a',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'b',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
          {
            kind: 'mcp_server',
            status: 'error',
            errorKind: 'budget_exhausted',
            hint: 'Raise --mcp-client-budget or remove servers from mcpServers config.',
            name: 'c',
            mcpStatus: 'disconnected',
            transport: 'stdio',
            disabled: false,
            disabledReason: 'budget',
          },
        ],
      };
      const bridge = fakeBridge({ workspaceMcpImpl: async () => payload });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/mcp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(payload);
      expect(res.body.budgets).toHaveLength(1);
      expect(res.body.budgets[0]).toMatchObject({
        kind: 'mcp_budget',
        scope: 'session',
        status: 'error',
        errorKind: 'budget_exhausted',
        refusedCount: 1,
      });
      expect(res.body.servers[2].disabledReason).toBe('budget');
    });

    it('returns workspace skills from the bridge and providers from daemon-local settings', async () => {
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-providers-'),
      );
      const previousQwenHome = process.env['QWEN_HOME'];
      const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      const previousSystemSettings =
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      const previousSystemDefaults =
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
      const skills: ServeWorkspaceSkillsStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'project',
            modelInvocable: true,
          },
        ],
      };
      try {
        process.env['QWEN_HOME'] = path.join(tempHome, 'home');
        process.env['QWEN_RUNTIME_DIR'] = path.join(tempHome, 'runtime');
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
          tempHome,
          'system-settings.json',
        );
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
          tempHome,
          'system-defaults.json',
        );
        resetHomeEnvBootstrapForTesting();

        const bridge = fakeBridge({
          workspaceSkillsImpl: async () => skills,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const skillsRes = await request(app)
          .get('/workspace/skills')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const providersRes = await request(app)
          .get('/workspace/providers')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(skillsRes.status).toBe(200);
        expect(skillsRes.body).toEqual({
          ...skills,
          snapshot: {
            observedAt: expect.any(Number),
            ageMs: expect.any(Number),
            stale: expect.any(Boolean),
            refreshing: false,
          },
        });
        expect(skillsRes.body.snapshot.ageMs).toBeGreaterThanOrEqual(0);
        expect(providersRes.status).toBe(200);
        expect(providersRes.body).toMatchObject({
          v: 1,
          workspaceCwd: WS_BOUND,
          initialized: true,
          acpChannelLive: false,
        });
        expect(providersRes.body.providers.length).toBeGreaterThan(0);
        expect(bridge.workspaceSkillsCalls).toBe(1);
        expect(bridge.workspaceProvidersCalls).toBe(0);
      } finally {
        restoreEnv('QWEN_HOME', previousQwenHome);
        restoreEnv('QWEN_RUNTIME_DIR', previousRuntimeDir);
        restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', previousSystemSettings);
        restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', previousSystemDefaults);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(tempHome, { recursive: true, force: true });
      }
    });

    it('mounts primary workspace runtime status and ensure routes', async () => {
      let snapshot = {
        state: 'cold' as const,
        runtimeLive: false,
        runtimeEpoch: 0,
        activeWork: false,
      };
      const bridge = Object.assign(fakeBridge(), {
        getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
        preheat: vi.fn(async () => {
          snapshot = {
            state: 'idle' as const,
            runtimeLive: true,
            runtimeEpoch: 1,
            activeWork: false,
          };
        }),
      });
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, workspaceRegistry },
      );

      const before = await request(app)
        .get('/workspace/runtime/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({ state: 'cold', runtimeEpoch: 0 });

      const ensured = await request(app)
        .post('/workspace/runtime/ensure')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(ensured.status).toBe(200);
      expect(ensured.body).toMatchObject({ state: 'idle', runtimeEpoch: 1 });
      expect(bridge.preheat).toHaveBeenCalledWith({ keepAliveMs: 600_000 });
    });

    it('rejects workspace ACP preheat timeouts above the route cap', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat?timeoutMs=60001')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_timeout',
        error: '`timeoutMs` must be a positive integer no greater than 60000',
      });
    });

    it.each([
      '/workspace/acp/preheat?timeoutMs=',
      '/workspace/acp/preheat?timeoutMs=1&timeoutMs=2',
    ])('rejects malformed workspace ACP preheat timeout %s', async (path) => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post(path)
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_timeout',
        error: '`timeoutMs` must be a positive integer no greater than 60000',
      });
    });

    it('returns workspace ACP preheat status without a timeout override', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: false,
        channelLive: false,
      });
      expect(typeof res.body.durationMs).toBe('number');
    });

    it('returns workspace ACP preheat status with a valid timeout override', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat?timeoutMs=5000')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: false,
        channelLive: false,
      });
      expect(typeof res.body.durationMs).toBe('number');
    });

    it('allows loopback mutation auth before preheating the ACP child', async () => {
      const preheatAcpChild = vi.fn().mockResolvedValue({
        ready: true,
        channelLive: true,
        durationMs: 0,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge: fakeBridge(),
          workspace: {
            preheatAcpChild,
          } as unknown as DaemonWorkspaceService,
        },
      );

      const res = await request(app)
        .post('/workspace/acp/preheat')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: true,
        channelLive: true,
      });
      expect(preheatAcpChild).toHaveBeenCalledOnce();
    });

    it('returns workspace ACP channel status', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/workspace/acp/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ channelLive: false });
    });

    it('returns workspace tools status from the bridge', async () => {
      const tools: ServeWorkspaceToolsStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: true,
        tools: [
          {
            name: 'ReadFile',
            displayName: 'Read',
            description: 'Read a file',
            enabled: true,
          },
          {
            name: 'Shell',
            displayName: 'Shell',
            description: 'Run shell commands',
            enabled: false,
          },
        ],
      };
      const bridge = fakeBridge({ workspaceToolsImpl: async () => tools });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/tools')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(tools);
      expect(bridge.workspaceToolsCalls).toBe(1);
    });

    it('returns workspace env status from the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/env')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: false,
      });
      expect(res.body.cells.length).toBeGreaterThan(0);
    });

    it('returns workspace preflight status from the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/preflight')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: false,
      });
      const cells = res.body.cells as Array<{
        kind: string;
        status: string;
        locality: string;
      }>;
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.some((c) => c.locality === 'daemon')).toBe(true);
      expect(
        cells
          .filter((c) => c.locality === 'acp')
          .every((c) => c.status === 'not_started'),
      ).toBe(true);
    });

    it.each([true, false])('hooks write gate: paired=%s', async (paired) => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', experimentalPairedEngines: paired },
        undefined,
        { bridge, persistSetting: vi.fn(), persistSettings: vi.fn() },
      );
      const res = await request(app)
        .patch('/workspace/hooks/state')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ scope: 'user', disableAllHooks: true });
      expect(res.status).toBe(paired ? 404 : 200);
      const get = await request(app)
        .get('/workspace/hooks')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(get.body.writable).toBe(paired ? false : true);
    });

    it('returns session hooks status from the bridge', async () => {
      const hooks: ServeSessionHooksStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        disabled: false,
        hooks: [],
      };
      const bridge = fakeBridge({
        sessionHooksImpl: async () => hooks,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/session/s-1/hooks')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(hooks);
      expect(bridge.sessionHooksCalls).toEqual(['s-1']);
    });
  });
});
