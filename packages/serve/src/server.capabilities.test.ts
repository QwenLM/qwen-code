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
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  nonTrustedEmbedOpts,
  serverTestEnvironmentRoot,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { withSessionWorkflowWriteLock } from './routes/workspace-settings.js';
import {
  getAdvertisedServeFeatures,
  getServeProtocolVersions,
} from './capabilities.js';
import { isNativeDirectoryPickerAvailable } from './native-directory-picker.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from './local-path-open.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { type AcpSessionBridge } from './acp-session-bridge.js';
import { CAPABILITIES_SCHEMA_VERSION } from './types.js';
import type { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';

describe('createServeApp', () => {
  describe('GET /capabilities', () => {
    it('does not mount collaboration routes when the opt-in is off', async () => {
      const app = createServeApp(baseOpts, undefined, { bridge: fakeBridge() });
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(capabilities.body.features).not.toContain(
        'agent_collaboration_v1',
      );
      expect(typeof app.locals['stopSessionAgentOrchestrators']).toBe(
        'function',
      );

      const primary = capabilities.body.workspaces.find(
        (workspace: { primary?: boolean }) => workspace.primary,
      );
      expect(primary).toBeDefined();
      expect(primary.agentCollaborationEnabled).toBeUndefined();
      await request(app)
        .get(`/workspaces/${primary.id}/agent/agents`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .expect(404);
    });

    it('does not mount local Codex routes on a non-loopback bind', async () => {
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge: fakeBridge(),
      });

      expect(app.locals['stopSessionAgentOrchestrators']).toBeUndefined();
    });

    it('keeps collaboration enabled while workspace settings are malformed', async () => {
      const root = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-agent-collaboration-settings-'),
      );
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      const disabledWorkspace = path.join(root, 'disabled-workspace');
      const workspaceSettings = path.join(workspace, '.qwen', 'settings.json');
      const previousQwenHome = process.env['QWEN_HOME'];
      let app: ReturnType<typeof createServeApp> | undefined;
      try {
        await fsp.mkdir(home);
        await fsp.mkdir(disabledWorkspace);
        await fsp.mkdir(path.dirname(workspaceSettings), { recursive: true });
        await fsp.writeFile(
          workspaceSettings,
          JSON.stringify({
            experimental: { agentCollaboration: true },
          }),
        );
        process.env['QWEN_HOME'] = home;
        resetHomeEnvBootstrapForTesting();
        const bridge = fakeBridge();
        app = createServeApp({ ...baseOpts, workspace }, undefined, {
          bridge,
          workspaceRegistry: createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'primary-id',
              workspaceCwd: workspace,
              primary: true,
              bridge,
            }),
            makeWorkspaceRuntimeForTest({
              workspaceId: 'disabled-id',
              workspaceCwd: disabledWorkspace,
              primary: false,
              bridge,
            }),
          ]),
        });

        const before = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(before.body.features).toContain('agent_collaboration_v1');
        expect(before.body.workspaces[0].agentCollaborationEnabled).toBe(true);
        expect(
          before.body.workspaces.find(
            (entry: { id: string }) => entry.id === 'disabled-id',
          ).agentCollaborationEnabled,
        ).toBe(false);

        await fsp.writeFile(workspaceSettings, '{');
        const after = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(after.body.features).toContain('agent_collaboration_v1');
        expect(after.body.workspaces[0].agentCollaborationEnabled).toBe(true);
        await expect(fsp.readFile(workspaceSettings, 'utf8')).resolves.toBe(
          '{',
        );
      } finally {
        (
          app?.locals['stopSessionAgentOrchestrators'] as
            | (() => void)
            | undefined
        )?.();
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it('advertises the SSH descriptor and disables its workflow while keeping anchor ownership', async () => {
      const primary = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const base = makeWorkspaceRuntimeForTest({
        workspaceId: 'ssh-id',
        workspaceCwd: '/workspace/ssh-anchor',
        primary: false,
        bridge: fakeBridge(),
      });
      const ssh = { host: 'user@host', port: 2222, directory: '/srv/project' };
      const secondary: WorkspaceRuntime = {
        ...base,
        routeFileSystemFactory: {
          ...base.routeFileSystemFactory,
          sshWorkspace: ssh,
        },
      };
      const app = createServeApp(baseOpts, undefined, {
        bridge: primary.bridge,
        workspaceRegistry: createWorkspaceRegistry([primary, secondary]),
        daemonEnv: { QWEN_CODE_ENABLE_WORKFLOWS: '1' },
      });
      const response = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.status).toBe(200);
      expect(response.body.workspaces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'primary-id', workflowsEnabled: true }),
          expect.objectContaining({
            id: 'ssh-id',
            cwd: '/workspace/ssh-anchor',
            ssh,
            workflowsEnabled: false,
          }),
        ]),
      );
    });

    it('rejects an injected SSH primary before starting its bridge', () => {
      const base = makeWorkspaceRuntimeForTest({
        workspaceId: 'ssh-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const primary: WorkspaceRuntime = {
        ...base,
        routeFileSystemFactory: {
          ...base.routeFileSystemFactory,
          sshWorkspace: { host: 'host', directory: '/srv/project' },
        },
      };
      expect(() =>
        createServeApp(baseOpts, undefined, {
          bridge: primary.bridge,
          workspaceRegistry: createWorkspaceRegistry([primary]),
        }),
      ).toThrow('Start qwen serve in a local workspace');
    });

    it.each([undefined, '25', '256'])(
      'freezes registration capacity %s and does not infer an injected channel limit',
      async (configured) => {
        const daemonEnv = { QWEN_SERVE_MAX_WORKSPACES: configured };
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
          daemonEnv,
          getChannelWorkerSnapshot: () => ({
            enabled: false,
            state: 'disabled',
            channels: [],
          }),
        });
        daemonEnv.QWEN_SERVE_MAX_WORKSPACES = '2';
        const response = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.body.limits.maxRegisteredWorkspaces).toBe(
          configured === undefined ? 256 : Number(configured),
        );
        expect(response.body.limits).not.toHaveProperty(
          'maxChannelControlWorkspaces',
        );
        expect(response.body.limits).not.toHaveProperty('maxTotalSessions');
      },
    );

    it('rejects an injected registry above registration capacity', () => {
      const runtimes = [WS_BOUND, '/workspace/secondary'].map((cwd, index) =>
        makeWorkspaceRuntimeForTest({
          workspaceId: `id-${index}`,
          workspaceCwd: cwd,
          primary: index === 0,
          bridge: fakeBridge(),
        }),
      );
      expect(() =>
        createServeApp({ ...baseOpts, maxRegisteredWorkspaces: 1 }, undefined, {
          workspaceRegistry: createWorkspaceRegistry(runtimes),
        }),
      ).toThrow(/Initial workspace registry exceeds/);
    });

    it('exempts the internal Conversations runtime from that limit', () => {
      const runtimes: WorkspaceRuntime[] = [
        makeWorkspaceRuntimeForTest({
          workspaceId: 'user-0',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: fakeBridge(),
        }),
        {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'live-0',
            workspaceCwd: '/workspace/conversations',
            primary: false,
            bridge: fakeBridge(),
          }),
          provenance: 'live-conversation',
        },
      ];
      expect(() =>
        createServeApp({ ...baseOpts, maxRegisteredWorkspaces: 1 }, undefined, {
          workspaceRegistry: createWorkspaceRegistry(runtimes),
        }),
      ).not.toThrow();
    });

    it('advertises an explicitly enforced channel limit and total admission with one workspace', async () => {
      const app = createServeApp(
        { ...baseOpts, maxTotalSessions: 800 },
        undefined,
        { bridge: fakeBridge(), maxChannelControlWorkspaces: 25 },
      );
      const response = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.body.limits).toMatchObject({
        maxRegisteredWorkspaces: 256,
        maxChannelControlWorkspaces: 25,
        maxTotalSessions: 800,
      });
    });

    it.each([
      [undefined, 5_000],
      ['', 5_000],
      ['   ', 5_000],
      ['invalid', 5_000],
      ['10000ms', 5_000],
      ['NaN', 5_000],
      ['Infinity', 5_000],
      ['0', 5_000],
      ['-1', 5_000],
      ['999', 5_000],
      ['1000.5', 5_000],
      ['2147483648', 5_000],
      ['1000', 1_000],
      ['10000', 10_000],
      [' 30000 ', 30_000],
      ['2147483647', 2_147_483_647],
    ])(
      'resolves live-state polling environment %s to %i ms',
      async (value, expected) => {
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
          daemonEnv: { QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS: value },
        });
        const response = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.status).toBe(200);
        expect(response.body.sessionLiveStatePollIntervalMs).toBe(expected);
      },
    );

    it('keeps the process-wide live-state interval from the startup environment', async () => {
      const daemonEnv = { QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS: '10000' };
      const primary = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const secondary: WorkspaceRuntime = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: fakeBridge(),
        }),
        env: {
          mode: 'runtime-overlay',
          overlayKeys: ['QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS'],
          effectiveEnv: { QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS: '30000' },
        },
      };
      const app = createServeApp(baseOpts, undefined, {
        bridge: primary.bridge,
        workspaceRegistry: createWorkspaceRegistry([primary, secondary]),
        daemonEnv,
      });
      daemonEnv.QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS = '20000';
      const response = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.status).toBe(200);
      expect(response.body.sessionLiveStatePollIntervalMs).toBe(10_000);
    });

    it('advertises workflow availability per workspace before a session exists', async () => {
      const primaryBridge = fakeBridge();
      const primary = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: primaryBridge,
      });
      const secondary: WorkspaceRuntime = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: fakeBridge(),
        }),
        env: {
          mode: 'runtime-overlay',
          overlayKeys: [
            'QWEN_CODE_ENABLE_WORKFLOWS',
            'QWEN_CODE_DISABLE_WORKFLOWS',
          ],
          effectiveEnv: {
            QWEN_CODE_ENABLE_WORKFLOWS: '1',
            QWEN_CODE_DISABLE_WORKFLOWS: '1',
          },
        },
      };
      const settingsEnabled = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'settings-enabled-id',
          workspaceCwd: '/workspace/settings-enabled',
          primary: false,
          bridge: fakeBridge(),
        }),
        env: {
          mode: 'runtime-overlay' as const,
          overlayKeys: [],
          effectiveEnv: {},
          workflowsEnabledBySettings: true,
        },
      };
      const untrusted = makeWorkspaceRuntimeForTest({
        workspaceId: 'untrusted-id',
        workspaceCwd: '/workspace/untrusted',
        primary: false,
        bridge: fakeBridge(),
        trusted: false,
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: createWorkspaceRegistry([
          primary,
          secondary,
          settingsEnabled,
          untrusted,
        ]),
        daemonEnv: { QWEN_CODE_ENABLE_WORKFLOWS: '1' },
      });

      const response = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(response.status).toBe(200);
      expect(response.body.workspaces).toEqual([
        expect.objectContaining({
          id: 'primary-id',
          workflowsEnabled: true,
        }),
        expect.objectContaining({
          id: 'secondary-id',
          workflowsEnabled: false,
        }),
        expect.objectContaining({
          id: 'settings-enabled-id',
          workflowsEnabled: true,
        }),
        expect.objectContaining({
          id: 'untrusted-id',
          workflowsEnabled: false,
        }),
      ]);
    });

    it('advertises the scoped workspace-memory tags on the wire', async () => {
      // The three tags this PR adds are pinned against a real `/capabilities`
      // body only in integration-tests/cli/qwen-serve-routes.test.ts, which no
      // workspace test command collects and which CI skipped at this PR's
      // head — so a descriptor that never reached the envelope would have
      // shipped green. The registry assertions in 'serve capability registry'
      // prove the entries exist; this proves the daemon advertises them, in
      // the order a client reading the list positionally expects.
      const res = await request(
        createServeApp(baseOpts, undefined, { bridge: fakeBridge() }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      const features = res.body.features as string[];
      expect(features).toEqual(
        expect.arrayContaining([
          'workspace_memory_remember_project_scope',
          'workspace_memory_remember_user_scope',
          'workspace_memory_forget_scope',
        ]),
      );
      // Each scoped tag sits directly behind the unscoped tag it refines, so
      // a client that feature-detects `workspace_memory_remember` and then
      // reads forward finds the scope support without a second lookup.
      const window = features.slice(
        features.indexOf('workspace_memory'),
        features.indexOf('workspace_memory_dream') + 1,
      );
      expect(window).toEqual([
        'workspace_memory',
        'memory_import_v1',
        'workspace_memory_remember',
        'workspace_memory_remember_project_scope',
        'workspace_memory_remember_user_scope',
        'workspace_memory_forget',
        'workspace_memory_forget_scope',
        'workspace_memory_dream',
      ]);
    });

    it('advertises the effective session restore timeout', async () => {
      const defaultResponse = await request(
        createServeApp(baseOpts, undefined, { bridge: fakeBridge() }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(defaultResponse.body.limits.sessionRestoreTimeoutMs).toBe(60_000);

      const raisedResponse = await request(
        createServeApp(
          { ...baseOpts, initializeTimeoutMs: 120_000 },
          undefined,
          { bridge: fakeBridge() },
        ),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(raisedResponse.body.limits.sessionRestoreTimeoutMs).toBe(120_000);

      // A tightened startup check must not advertise a sub-default restore
      // budget — that is the #8678 regression.
      const flooredResponse = await request(
        createServeApp(
          { ...baseOpts, initializeTimeoutMs: 10_000 },
          undefined,
          { bridge: fakeBridge() },
        ),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(flooredResponse.body.limits.sessionRestoreTimeoutMs).toBe(60_000);

      const configuredResponse = await request(
        createServeApp(
          { ...baseOpts, sessionRestoreTimeoutMs: 90_000 },
          undefined,
          { bridge: fakeBridge() },
        ),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(configuredResponse.body.limits.sessionRestoreTimeoutMs).toBe(
        90_000,
      );
    });

    it('advertises session generation only when every bridge supports it', async () => {
      const supported = await request(
        createServeApp(baseOpts, undefined, { bridge: fakeBridge() }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(supported.body.features).toContain('session_generation');

      const unsupportedBridge = fakeBridge();
      delete unsupportedBridge.generateSessionContent;
      const unsupported = await request(
        createServeApp(baseOpts, undefined, { bridge: unsupportedBridge }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unsupported.body.features).not.toContain('session_generation');
    });

    it('advertises streaming BTW only when the bridge supports it', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const capabilities = () =>
        request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect((await capabilities()).body.features).not.toContain(
        'session_btw_stream',
      );
      bridge.generateSessionBtwStream = async function* () {
        yield {
          type: 'done',
          requestId: 'request',
          model: 'main',
          modelSource: 'main',
        };
      };
      expect((await capabilities()).body.features).toContain(
        'session_btw_stream',
      );
      delete bridge.generateSessionBtwStream;
      const legacy = await capabilities();
      expect(legacy.body.features).not.toContain('session_btw_stream');
      expect(legacy.body.features).toContain('session_btw');
    });

    it('advertises current-session scheduling only with managed task sessions', async () => {
      const unmanaged = await request(
        createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
          currentSessionSchedulingAvailable: true,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unmanaged.body.features).not.toContain(
        'scheduled_task_session_reuse',
      );

      const managed = await request(
        createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
          manageScheduledTaskSessions: true,
          currentSessionSchedulingAvailable: true,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(managed.body.features).toContain('scheduled_task_session_reuse');
    });

    it('advertises workspace runtime stop only with the full managed stop wiring', async () => {
      const bridge = Object.assign(fakeBridge(), {
        stopWorkspaceRuntime: vi.fn(),
        getRuntimeStopCompletion: vi.fn(),
        getRuntimeStopSnapshot: vi.fn(),
      });
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const runtimeRemoval = {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      };
      const wiredDeps = {
        bridge,
        workspaceRegistry,
        managedChildProcesses: {
          registry: new ProcessRegistry(),
          policy: createChildHeapPolicy({
            budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
            mode: 'admit',
          }),
        },
        workspaceRuntimeRemoval: runtimeRemoval,
        voiceCoordinator: new WorkspaceVoiceCoordinator(),
        getSessionBridges: () => [bridge],
        manageScheduledTaskSessions: true,
      };

      // Every leg of the boot-time conjunction is present: the capabilities
      // route must advertise the stop surface from that production wiring.
      const wired = await request(
        createServeApp(baseOpts, undefined, wiredDeps),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(wired.body.features).toContain('workspace_runtime_stop');

      // Drop exactly one required leg and the same route must stop
      // advertising it, so a regression in any single leg is observable.
      const { manageScheduledTaskSessions: _dropped, ...partialDeps } =
        wiredDeps;
      const missingLeg = await request(
        createServeApp(baseOpts, undefined, partialDeps),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(missingLeg.body.features).not.toContain('workspace_runtime_stop');
    });

    it('refuses scheduled task sessions in the Hosted Harness profile', () => {
      expect(() =>
        createServeApp(
          {
            ...baseOpts,
            profile: 'hosted-harness',
            token: 'hosted-secret',
            serveWebShell: false,
            hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
          },
          undefined,
          { manageScheduledTaskSessions: true },
        ),
      ).toThrow('cannot manage scheduled task sessions');
    });

    it('records Hosted Harness requests in the telemetry middleware', async () => {
      const recordDaemonRequest = vi.fn();
      const app = createServeApp(
        {
          ...baseOpts,
          profile: 'hosted-harness',
          token: 'hosted-secret',
          serveWebShell: false,
          hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
        },
        undefined,
        { recordDaemonRequest },
      );
      for (const path of ['/session/s1/prompt', '/session/s1/lifecycle']) {
        const response = await request(app)
          .post(path)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer hosted-secret')
          .send({});
        expect(recordDaemonRequest).toHaveBeenLastCalledWith(
          expect.any(Number),
          response.status,
          `POST ${path.replace('s1', ':id')}`,
        );
      }
    });

    it.each([true, false])(
      'advertises prompt-only generation for an open primary bridge with trusted=%s',
      async (trusted) => {
        const bridge = fakeBridge();
        const generationGuard = createWorkspaceGenerationGuard();
        const registry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            bridge,
            trusted,
            generationGuard,
          }),
        ]);
        const app = createServeApp(baseOpts, undefined, {
          bridge,
          workspaceRegistry: registry,
        });
        const generationFeatures = async () => {
          const response = await request(app)
            .get('/capabilities')
            .set('Host', `127.0.0.1:${baseOpts.port}`);
          return response.body.features.filter((feature: string) =>
            feature.startsWith('workspace_generation'),
          );
        };
        expect(await generationFeatures()).toEqual([]);

        bridge.generateWorkspaceContent = async function* () {};
        expect(await generationFeatures()).toEqual(
          trusted
            ? ['workspace_generation', 'workspace_generation_options']
            : ['workspace_generation'],
        );

        generationGuard.close();
        expect(await generationFeatures()).toEqual([]);
      },
    );

    it.each([true, false])(
      'advertises generation options for a secondary-only bridge with trusted=%s',
      async (trusted) => {
        const primaryBridge = fakeBridge();
        const secondaryBridge = fakeBridge();
        secondaryBridge.generateWorkspaceContent = async function* () {};
        const registry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            bridge: primaryBridge,
          }),
          makeWorkspaceRuntimeForTest({
            workspaceId: 'secondary-id',
            workspaceCwd: '/work/secondary',
            primary: false,
            bridge: secondaryBridge,
            trusted,
          }),
        ]);
        const app = createServeApp(baseOpts, undefined, {
          bridge: primaryBridge,
          workspaceRegistry: registry,
        });
        const response = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.body.features).not.toContain('workspace_generation');
        expect(
          response.body.features.includes('workspace_generation_options'),
        ).toBe(trusted);
        expect(
          response.body.features.includes('workspace_github_pr_review_guide'),
        ).toBe(trusted);
      },
    );

    it('returns the v1 envelope', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-capabilities-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        resetHomeEnvBootstrapForTesting();

        const app = createServeApp(baseOpts);
        const res = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.v).toBe(CAPABILITIES_SCHEMA_VERSION);
        expect(res.body.protocolVersions).toEqual(getServeProtocolVersions());
        expect(res.body.mode).toBe('http-bridge');
        // F2 (#4175 commit 5): the server.ts call site flips
        // `mcpPoolActive` to default-ON via `opts.mcpPoolActive !== false`
        // (so a daemon booted without the kill switch advertises the F2
        // pool surface by default). Voice transcription is conditional on
        // a usable batch ASR model, so the isolated test settings do not
        // advertise it.
        expect(res.body.features).toEqual(
          getAdvertisedServeFeatures(undefined, {
            mcpPoolActive: true,
            sessionArtifactsPersistenceAvailable: true,
            sessionGenerationAvailable: true,
            sessionBtwStreamAvailable: true,
            workspaceGenerationAvailable: true,
            workspaceRuntimeAvailable: true,
            acpHttpEnabled: true,
            // Mirror the server.ts probe so the expectation matches on both
            // GUI and headless hosts.
            nativeDirectoryPickerAvailable: isNativeDirectoryPickerAvailable(),
            localPathOpenAvailable: isLocalPathOpenAvailable(),
            localFileOpenAvailable: isLocalPathOpenAvailable(),
            localTerminalOpenAvailable: isLocalTerminalAvailable(),
          }),
        );
        expect(res.body.modelServices).toEqual([]);
        expect(res.body.limits).toMatchObject({
          maxPendingPromptsPerSession: 5,
        });
      } finally {
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('forwards the native directory picker probe result to capabilities', async () => {
      // M5 witness (#9406): the envelope mirror above calls the same probe
      // as the product path, so on a headless host both sides say "tag
      // absent" even when server.ts stops wiring the flag. Inject the probe
      // result instead so the wiring is assertable on every host.
      const enabled = await request(
        createServeApp(baseOpts, undefined, {
          nativeDirectoryPickerAvailable: true,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(enabled.body.features).toContain('native_directory_picker');

      const disabled = await request(
        createServeApp(baseOpts, undefined, {
          nativeDirectoryPickerAvailable: false,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(disabled.body.features).not.toContain('native_directory_picker');
    });

    it('forwards the local path open probe result to capabilities', async () => {
      const enabled = await request(
        createServeApp(baseOpts, undefined, {
          localPathOpenAvailable: true,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(enabled.body.features).toContain('workspace_local_open');
      expect(enabled.body.features).toContain('workspace_local_file_open');

      const disabled = await request(
        createServeApp(baseOpts, undefined, {
          localPathOpenAvailable: false,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(disabled.body.features).not.toContain('workspace_local_open');
      expect(disabled.body.features).not.toContain('workspace_local_file_open');
    });

    it('forwards the local terminal open probe result to capabilities', async () => {
      const enabled = await request(
        createServeApp(baseOpts, undefined, {
          localTerminalOpenAvailable: true,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(enabled.body.features).toContain('workspace_local_terminal');

      const disabled = await request(
        createServeApp(baseOpts, undefined, {
          localTerminalOpenAvailable: false,
        }),
      )
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(disabled.body.features).not.toContain('workspace_local_terminal');
    });

    it('omits artifact persistence when the durable sink is unavailable', async () => {
      const app = createServeApp(baseOpts, undefined, {
        sessionArtifactsPersistenceAvailable: false,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('session_artifacts_persistence');
      expect(res.body.features).not.toContain('workspace_artifact_library');
      expect(res.body.features).not.toContain(
        'workspace_artifact_library_stream',
      );
    });

    it('reflects a dynamically added workspace and persistence support', async () => {
      const primaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
          generationGuard: createWorkspaceGenerationGuard(),
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: registry,
        createWorkspaceRuntime: vi.fn(),
        workspaceRegistrationStore: {} as unknown as WorkspaceRegistrationStore,
        daemonEnv: { QWEN_SERVE_ACP_HTTP: '0' },
        deviceFlowRegistry: { dispose: vi.fn() } as never,
        serveAppLifecycle: new ServeAppLifecycleController(),
        githubPrTasks: {
          secret: 's'.repeat(32),
          webhook: vi.fn(async () => true),
          query: { list: vi.fn(), report: vi.fn(), usage: vi.fn() },
        } as never,
      });

      const before = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(before.status).toBe(200);
      expect(before.body.features).toContain(
        'persistent_workspace_registration',
      );
      expect(before.body.features).toContain('dynamic_workspace_registration');
      expect(before.body.features).not.toContain(
        'scratch_workspace_registration',
      );
      expect(before.body.features).not.toContain('multi_workspace_sessions');
      expect(before.body.workspaces).toEqual([
        {
          id: 'primary-id',
          cwd: WS_BOUND,
          primary: true,
          trusted: true,
          codexDiagnostics: true,
          generatedUiAvailable: false,
          workflowsEnabled: false,
          workspaceGeneration: expect.any(String),
        },
      ]);

      registry.add(
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: fakeBridge(),
        }),
      );
      const after = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(after.status).toBe(200);
      expect(after.body.features).toContain('multi_workspace_sessions');
      expect(after.body.workspaces).toHaveLength(2);
    });

    it('marks workspaces PR-ineligible when channels are disabled or hosted harness', async () => {
      const makeApp = (
        opts: typeof baseOpts,
        extraDeps: Record<string, unknown> = {},
      ) => {
        const bridge = fakeBridge();
        const registry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            bridge,
            generationGuard: createWorkspaceGenerationGuard(),
          }),
        ]);
        return createServeApp(opts, undefined, {
          bridge,
          workspaceRegistry: registry,
          daemonEnv: { QWEN_SERVE_ACP_HTTP: '0' },
          deviceFlowRegistry: { dispose: vi.fn() } as never,
          serveAppLifecycle: new ServeAppLifecycleController(),
          githubPrTasks: {
            secret: 's'.repeat(32),
            webhook: vi.fn(async () => true),
            query: { list: vi.fn(), report: vi.fn(), usage: vi.fn() },
          } as never,
          ...extraDeps,
        });
      };
      const getCapabilities = (
        app: ReturnType<typeof createServeApp>,
        token?: string,
      ) => {
        const req = request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        return token ? req.set('Authorization', `Bearer ${token}`) : req;
      };

      const eligible = await getCapabilities(makeApp(baseOpts));
      expect(eligible.status).toBe(200);
      expect(eligible.body.workspaces[0].inboxPrEligible).toBeUndefined();
      expect(eligible.body.inboxPrTasksAvailable).toBe(true);

      const disabled = await getCapabilities(
        makeApp(baseOpts, { disableChannels: true }),
      );
      expect(disabled.status).toBe(200);
      expect(disabled.body.workspaces[0].inboxPrEligible).toBe(false);
      expect(disabled.body.inboxPrTasksAvailable).toBe(false);

      const hostedOpts = {
        ...baseOpts,
        profile: 'hosted-harness' as const,
        token: 'hosted-secret',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      };
      const hosted = await getCapabilities(
        makeApp(hostedOpts as typeof baseOpts),
        'hosted-secret',
      );
      expect(hosted.status).toBe(200);
      expect(hosted.body.workspaces[0].inboxPrEligible).toBe(false);
      expect(hosted.body.inboxPrTasksAvailable).toBe(false);
    });

    it('keeps workspace PR eligibility when PR task routes are absent', async () => {
      const bridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard: createWorkspaceGenerationGuard(),
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        workspaceRegistry: registry,
        daemonEnv: { QWEN_SERVE_ACP_HTTP: '0' },
        deviceFlowRegistry: { dispose: vi.fn() } as never,
        serveAppLifecycle: new ServeAppLifecycleController(),
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.workspaces[0].inboxPrEligible).toBeUndefined();
      expect(res.body.inboxPrTasksAvailable).toBe(false);
    });

    it('does not reuse cached capabilities across codex diagnostics eligibility', async () => {
      const bridge = fakeBridge();
      const generationGuard = createWorkspaceGenerationGuard();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        workspaceRegistry: registry,
        createWorkspaceRuntime: vi.fn(),
        workspaceRegistrationStore: {} as unknown as WorkspaceRegistrationStore,
        daemonEnv: {},
      });

      const eligible = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(eligible.status).toBe(200);
      expect(eligible.body.workspaces[0].codexDiagnostics).toBe(true);

      generationGuard.close();
      const ineligible = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(ineligible.status).toBe(200);
      expect(ineligible.body.workspaces[0]).toMatchObject({
        id: 'primary-id',
        trusted: true,
      });
      expect(ineligible.body.workspaces[0]).not.toHaveProperty(
        'codexDiagnostics',
      );
      expect(ineligible.headers.etag).not.toBe(eligible.headers.etag);
    });

    it('does not expose Codex diagnostics on a non-loopback daemon', async () => {
      const bridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge,
        workspaceRegistry: registry,
        createWorkspaceRuntime: vi.fn(),
        workspaceRegistrationStore: {} as unknown as WorkspaceRegistrationStore,
        daemonEnv: {},
      });

      const capabilities = await request(app).get('/capabilities');
      expect(capabilities.status).toBe(200);
      expect(capabilities.body.workspaces[0]).not.toHaveProperty(
        'codexDiagnostics',
      );
      expect(capabilities.body.workspaces[0]).not.toHaveProperty('localCodex');

      await request(app)
        .post('/workspaces/primary-id/codex/diagnostics')
        .expect(404);
    });

    it('advertises local Codex independently of diagnostics policy', async () => {
      const bridge = {
        ...fakeBridge(),
        permissionPolicy: 'local-only' as const,
      } as unknown as AcpSessionBridge;
      const baseRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
      });
      const runtime = {
        ...baseRuntime,
        env: { ...baseRuntime.env, effectiveEnv: {} },
      } as WorkspaceRuntime;
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        workspaceRegistry: createWorkspaceRegistry([runtime]),
        createWorkspaceRuntime: vi.fn(),
        workspaceRegistrationStore: {} as unknown as WorkspaceRegistrationStore,
        daemonEnv: {},
      });
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capabilities.body.workspaces[0]).toMatchObject({
        id: 'primary-id',
        localCodex: true,
      });
      expect(capabilities.body.workspaces[0].codexDiagnostics).toBeUndefined();
      runtime.trusted = false;
      const untrusted = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(untrusted.body.workspaces[0]).not.toHaveProperty('localCodex');
      runtime.trusted = true;
      Object.assign(runtime.routeFileSystemFactory, {
        sshWorkspace: { host: 'remote', directory: '/srv/project' },
      });
      const ssh = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(ssh.body.workspaces[0]).not.toHaveProperty('localCodex');
    });

    it('does not advertise local Codex when a loopback admission guard is active', async () => {
      const localCodexScenario = async (
        opts: Record<string, unknown> = {},
        deps: Record<string, unknown> = {},
      ) => {
        const bridge = {
          ...fakeBridge(),
          permissionPolicy: 'local-only' as const,
        } as unknown as AcpSessionBridge;
        const baseRuntime = makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        });
        const runtime = {
          ...baseRuntime,
          env: { ...baseRuntime.env, effectiveEnv: {} },
        } as WorkspaceRuntime;
        const app = createServeApp(
          { ...baseOpts, ...opts } as unknown as Parameters<
            typeof createServeApp
          >[0],
          undefined,
          {
            bridge,
            workspaceRegistry: createWorkspaceRegistry([runtime]),
            createWorkspaceRuntime: vi.fn(),
            workspaceRegistrationStore:
              {} as unknown as WorkspaceRegistrationStore,
            daemonEnv: {},
            ...deps,
          } as unknown as Parameters<typeof createServeApp>[2],
        );
        const req = request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const response = await (opts['token']
          ? req.set('Authorization', `Bearer ${String(opts['token'])}`)
          : req);
        return {
          app,
          workspace: response.body.workspaces[0] as Record<string, unknown>,
        };
      };
      expect((await localCodexScenario()).workspace).toMatchObject({
        localCodex: true,
      });
      const exclusions: Array<
        [Record<string, unknown>, Record<string, unknown>]
      > = [
        [{ experimentalPairedEngines: true }, {}],
        [
          {
            externalToolGuard: {
              mode: 'required',
              endpoint: 'http://127.0.0.1:9',
              token: 'guard',
            },
          },
          {},
        ],
        [
          {
            profile: 'hosted-harness',
            token: 'hosted-secret',
            serveWebShell: false,
            hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
          },
          {},
        ],
        [{ hostname: '0.0.0.0' }, {}],
        [
          {},
          { executionSandbox: { filesystem: 'read-only', network: 'closed' } },
        ],
      ];
      for (const [opts, deps] of exclusions) {
        const { app, workspace } = await localCodexScenario(opts, deps);
        expect(workspace).not.toHaveProperty('localCodex');
        if (opts['externalToolGuard'] || opts['experimentalPairedEngines']) {
          await request(app)
            .post(
              '/workspaces/primary-id/agent/sessions/0f8fad5b-d9cb-469f-a165-70867728950e/codex',
            )
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({})
            .expect(404);
        }
      }
    });

    it('confirms full Generated UI coverage from the bound settings route in a single workspace', async () => {
      const invokeWorkspaceCommand = vi
        .fn()
        .mockResolvedValueOnce({ restartRequired: true })
        .mockResolvedValueOnce({ restartRequired: false });
      const bridge = {
        ...fakeBridge({ knownClientIds: ['client-1'] }),
        invokeWorkspaceCommand,
        publishWorkspaceEvent: vi.fn(),
      } as unknown as AcpSessionBridge;
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge,
        workspaceRegistry: registry,
        persistSetting: vi.fn(async () => undefined),
      });
      const save = (scope: 'user' | 'workspace', value: boolean) =>
        request(app)
          .post('/workspace/settings')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ scope, key: 'experimental.generatedUi', value });

      const user = await save('user', true).expect(200);
      expect(user.body.requiresRestart).toBe(true);
      const workspace = await save('workspace', false).expect(200);
      expect(workspace.body).toMatchObject({
        requiresRestart: false,
        restartCheckCoversAllWorkspaces: true,
      });
    });

    it('fans a user-scope Session Workflow write out to sibling workspace bridges (R6-4)', async () => {
      // A user-scope write persists to the global user file and flips the
      // gate for every workspace, but each runtime owns its own bridge. The
      // legacy route's push must reach the sibling runtimes too, not just
      // the primary.
      const primaryInvoke = vi.fn().mockResolvedValue(undefined);
      const secondaryInvoke = vi.fn().mockResolvedValue(undefined);
      const primaryPublish = vi.fn();
      const secondaryPublish = vi.fn();
      const primaryBridge = {
        ...fakeBridge({ knownClientIds: ['client-1'] }),
        invokeWorkspaceCommand: primaryInvoke,
        publishWorkspaceEvent: primaryPublish,
      } as unknown as AcpSessionBridge;
      const secondaryBridge = {
        ...fakeBridge(),
        invokeWorkspaceCommand: secondaryInvoke,
        publishWorkspaceEvent: secondaryPublish,
      } as unknown as AcpSessionBridge;
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: registry,
        persistSetting: vi.fn(async () => undefined),
      });

      let releaseSiblingWrite!: () => void;
      let siblingWriteStarted!: () => void;
      const siblingWriteReady = new Promise<void>((resolve) => {
        siblingWriteStarted = resolve;
      });
      const siblingWriteBlocked = new Promise<void>((resolve) => {
        releaseSiblingWrite = resolve;
      });
      const heldSiblingWrite = withSessionWorkflowWriteLock(
        '/workspace/secondary',
        async () => {
          siblingWriteStarted();
          await siblingWriteBlocked;
        },
      );
      await siblingWriteReady;

      const response = request(app)
        .post('/workspace/settings')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          scope: 'user',
          key: 'experimental.sessionWorkflow',
          value: true,
        })
        .then((res) => res);

      await vi.waitFor(() => expect(primaryInvoke).toHaveBeenCalled());
      expect(secondaryInvoke).not.toHaveBeenCalled();
      releaseSiblingWrite();
      const res = await response;
      await heldSiblingWrite;

      expect(res.status).toBe(200);
      expect(primaryInvoke).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
        { enabled: expect.any(Boolean) },
      );
      expect(secondaryInvoke).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
        { enabled: expect.any(Boolean) },
      );
      const expectedEvent = {
        type: 'settings_changed',
        data: {
          key: 'experimental.sessionWorkflow',
          value: true,
          scope: 'user',
        },
        originatorClientId: 'client-1',
      };
      expect(primaryPublish).toHaveBeenCalledWith(expectedEvent);
      expect(secondaryPublish).toHaveBeenCalledWith({
        type: 'settings_changed',
        data: expectedEvent.data,
      });
    });

    it('classifies the daemon-owned Live runtime without exposing provenance', async () => {
      const primaryBridge = fakeBridge();
      const liveRuntime: WorkspaceRuntime = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'live-id',
          workspaceCwd: '/conversations',
          primary: false,
          bridge: fakeBridge(),
          generationGuard: createWorkspaceGenerationGuard(),
        }),
        displayName: 'Conversations',
        provenance: 'live-conversation',
      };
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
          generationGuard: createWorkspaceGenerationGuard(),
        }),
        liveRuntime,
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: registry,
        daemonEnv: {},
      });

      const response = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(response.status).toBe(200);
      expect(
        response.body.workspaces.find(
          (entry: { id: string }) => entry.id === 'live-id',
        ),
      ).toEqual({
        id: 'live-id',
        cwd: '/conversations',
        displayName: 'Conversations',
        primary: false,
        trusted: true,
        generatedUiAvailable: false,
        inboxPrEligible: false,
        workflowsEnabled: false,
        workspaceGeneration: expect.any(String),
        kind: 'live',
      });
      expect(response.body.features).not.toContain('multi_workspace_sessions');
      expect(response.body.limits).toHaveProperty('maxSessionsPerWorkspace');
      expect(response.body.limits).toHaveProperty('maxTotalSessions');

      expect(registry.beginDrain(liveRuntime)).toBe(true);
      const draining = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(draining.status).toBe(200);
      expect(draining.body.workspaces).toEqual([
        expect.objectContaining({ id: 'primary-id' }),
      ]);
    });

    it('reports the current primary runtime permission policy after replacement', async () => {
      const initialBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: initialBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: initialBridge,
        workspaceRegistry: registry,
      });
      const replacementBridge = fakeBridge();
      Object.defineProperty(replacementBridge, 'permissionPolicy', {
        value: 'consensus',
      });
      registry.beginReplacement(registry.primaryEntry, 'next');
      registry.activateReplacement(
        registry.primaryEntry,
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: replacementBridge,
        }),
        'next',
      );

      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.policy.permission).toBe('consensus');
    });

    it('advertises scratch only with a compatible root and complete disposal owner', async () => {
      const primaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: registry,
        createWorkspaceRuntime: vi.fn(),
        managedScratchRoot: {
          canonicalRoot: '/managed-scratch',
          device: 1,
          inode: 1,
        },
        workspaceRuntimeRemoval: {},
        voiceCoordinator: {},
        getSessionBridges: () =>
          registry.listManaged().map((runtime) => runtime.bridge),
      } as Parameters<typeof createServeApp>[2]);

      const supported = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(supported.body.features).toContain(
        'scratch_workspace_registration',
      );

      registry.add(
        makeWorkspaceRuntimeForTest({
          workspaceId: 'conflict',
          workspaceCwd: '/managed-scratch/project',
          primary: false,
          bridge: fakeBridge(),
        }),
      );
      const conflicted = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(conflicted.body.features).not.toContain(
        'scratch_workspace_registration',
      );
    });

    it('advertises workspace voice transcription when a batch ASR model is configured', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-voice-capability-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        resetHomeEnvBootstrapForTesting();
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify(
            {
              modelProviders: {
                openai: [
                  {
                    id: 'qwen3-asr-flash',
                    baseUrl: 'http://127.0.0.1:65535/v1',
                  },
                ],
              },
            },
            null,
            2,
          ),
          'utf8',
        );

        const app = createServeApp(baseOpts);
        const res = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.features).toContain('workspace_voice_transcription');
      } finally {
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('rejects primary voice admission while its runtime is transitioning', async () => {
      const bridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge,
        workspaceRegistry: registry,
      });
      registry.beginReplacement(registry.primaryEntry, 'next');

      const res = await request(app)
        .post('/workspace/voice/transcribe')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('audio'));

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_draining');
    });

    it('reads primary settings from the runtime overlay rather than the daemon home', async () => {
      const home = await fsp.mkdtemp(
        path.join(serverTestEnvironmentRoot, 'primary-'),
      );
      await fsp.writeFile(
        path.join(home, 'settings.json'),
        JSON.stringify({ serve: { maxSessions: 137 } }),
      );
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
        primaryRuntimeEnv: {
          mode: 'runtime-overlay',
          overlayKeys: ['QWEN_HOME'],
          effectiveEnv: { QWEN_HOME: home },
        },
        persistSetting: vi.fn(),
      });
      const res = await request(app)
        .get('/workspace/settings')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .expect(200);
      expect(res.body.settings).toContainEqual(
        expect.objectContaining({
          key: 'serve.maxSessions',
          values: expect.objectContaining({ user: 137 }),
        }),
      );
    });

    it('returns runtime unavailable before trust errors while primary trust is applying', async () => {
      const bridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge,
        workspaceRegistry: registry,
        persistSetting: vi.fn(),
      });
      registry.beginReplacement(registry.primaryEntry, 'next');

      const res = await request(app)
        .get('/workspace/settings')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.body.code).toBe('workspace_runtime_unavailable');

      const permissions = await request(app)
        .get('/workspace/permissions')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(permissions.status).toBe(503);
      expect(permissions.body.code).toBe('workspace_runtime_unavailable');

      const tools = await request(app)
        .post('/workspace/tools/test-tool/enable')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ enabled: true });
      expect(tools.status).toBe(503);
      expect(tools.body.code).toBe('workspace_runtime_unavailable');

      const extensions = await request(app)
        .get('/workspace/extensions')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(extensions.status).toBe(503);
      expect(extensions.body.code).toBe('workspace_runtime_unavailable');

      const refreshExtensions = await request(app)
        .post('/workspace/extensions/refresh')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(refreshExtensions.status).toBe(503);
      expect(refreshExtensions.body.code).toBe('workspace_runtime_unavailable');

      const git = await request(app)
        .get('/workspace/git')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(git.status).toBe(503);
      expect(git.body.code).toBe('workspace_runtime_unavailable');

      const mcp = await request(app)
        .post('/workspace/mcp/initialize')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(mcp.status).toBe(503);
      expect(mcp.body.code).toBe('workspace_runtime_unavailable');

      const providers = await request(app)
        .get('/workspace/providers')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(providers.status).toBe(503);
      expect(providers.body.code).toBe('workspace_runtime_unavailable');

      const environment = await request(app)
        .get('/workspace/env')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(environment.status).toBe(503);
      expect(environment.body.code).toBe('workspace_runtime_unavailable');
    });

    it('rejects an MCP control result completed by a stale generation', async () => {
      const initialized = deferred<{ accepted: boolean }>();
      const bridge = fakeBridge({
        initializeWorkspaceMcpImpl: () => initialized.promise,
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge,
        workspaceRegistry: registry,
      });
      const responsePromise = request(app)
        .post('/workspace/mcp/initialize')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .then((response) => response);
      await vi.waitFor(() => {
        expect(bridge.workspaceMcpInitializeCalls).toBe(1);
      });

      registry.beginReplacement(registry.primaryEntry, 'next');
      initialized.resolve({ accepted: true });

      const response = await responsePromise;
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('workspace_runtime_unavailable');
    });

    it('drops cached Voice capability and runtime env while trust is applying', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-voice-capability-transition-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        resetHomeEnvBootstrapForTesting();
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-asr-flash',
                  baseUrl: 'https://asr.example/v1',
                  envKey: 'WORKSPACE_ASR_KEY',
                },
              ],
            },
          }),
          'utf8',
        );
        const bridge = fakeBridge();
        bridge.generateWorkspaceContent = async function* () {};
        const runtime: WorkspaceRuntime = {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            bridge,
          }),
          env: {
            mode: 'runtime-overlay',
            overlayKeys: ['WORKSPACE_ASR_KEY'],
            effectiveEnv: { WORKSPACE_ASR_KEY: 'runtime-secret' },
          },
        };
        const registry = createWorkspaceRegistry([runtime]);
        const app = createServeApp(baseOpts, undefined, {
          bridge,
          workspaceRegistry: registry,
          workspaceTrustHotReloadAvailable: true,
          getSessionBridges: () =>
            registry.listManaged().map((runtime) => runtime.bridge),
          daemonEnv: {},
        });

        const before = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(before.body.features).toContain('workspace_voice_transcription');
        expect(before.body.features).toContain('workspace_generation');

        registry.beginReplacement(registry.primaryEntry, 'next');
        (
          app.locals as { invalidateServeFeaturesCache?: () => void }
        ).invalidateServeFeaturesCache?.();
        const applying = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(applying.status).toBe(200);
        expect(applying.body.features).not.toContain(
          'workspace_voice_transcription',
        );
        expect(applying.body.features).not.toContain('workspace_generation');
        expect(applying.body.features).not.toContain(
          'workspace_generation_options',
        );
      } finally {
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('loads workspace environment for direct-embed Voice capability checks', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const previousWorkspaceAsrKey = process.env['WORKSPACE_ASR_KEY'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-voice-capability-env-'),
      );
      const workspace = path.join(tempHome, 'workspace');
      try {
        await fsp.mkdir(workspace);
        await fsp.writeFile(
          path.join(workspace, '.env'),
          'WORKSPACE_ASR_KEY=workspace-secret\n',
          'utf8',
        );
        process.env['QWEN_HOME'] = tempHome;
        resetHomeEnvBootstrapForTesting();
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-asr-flash',
                  baseUrl: 'https://asr.example/v1',
                  envKey: 'WORKSPACE_ASR_KEY',
                },
              ],
            },
          }),
          'utf8',
        );

        const app = createServeApp({ ...baseOpts, workspace });
        const res = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.features).toContain('workspace_voice_transcription');
      } finally {
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        restoreEnv('WORKSPACE_ASR_KEY', previousWorkspaceAsrKey);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('reports disabled prompt queue cap as null in capabilities', async () => {
      const app = createServeApp({
        ...baseOpts,
        maxPendingPromptsPerSession: 0,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.limits).toMatchObject({
        maxPendingPromptsPerSession: null,
      });
    });

    it('reports explicit prompt queue cap in capabilities', async () => {
      const app = createServeApp({
        ...baseOpts,
        maxPendingPromptsPerSession: 12,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.limits).toMatchObject({
        maxPendingPromptsPerSession: 12,
      });
    });

    it('advertises browser automation MCP only when the CDP adapter can connect', async () => {
      const previousCdpMcpCommand = process.env['QWEN_CDP_MCP_COMMAND'];
      const previousAcpHttp = process.env['QWEN_SERVE_ACP_HTTP'];
      try {
        process.env['QWEN_CDP_MCP_COMMAND'] = '/opt/qwen-cdp-mcp-adapter';
        delete process.env['QWEN_SERVE_ACP_HTTP'];

        const enabledApp = createServeApp({
          ...baseOpts,
          cdpTunnelOverWs: true,
        });
        const enabledRes = await request(enabledApp)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(enabledRes.status).toBe(200);
        expect(enabledRes.body.features).toContain('browser_automation_mcp');

        process.env['QWEN_SERVE_ACP_HTTP'] = '0';
        const disabledApp = createServeApp({
          ...baseOpts,
          cdpTunnelOverWs: true,
        });
        const disabledRes = await request(disabledApp)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(disabledRes.status).toBe(200);
        expect(disabledRes.body.features).not.toContain(
          'browser_automation_mcp',
        );
      } finally {
        restoreEnv('QWEN_CDP_MCP_COMMAND', previousCdpMcpCommand);
        restoreEnv('QWEN_SERVE_ACP_HTTP', previousAcpHttp);
      }
    });

    it('omits mcp_workspace_pool / mcp_pool_restart when mcpPoolActive=false (F2 #4175 commit 5)', async () => {
      expectFixtureIntervalsReleased();
      // Mirrors the env-var kill switch path: `run-qwen-serve.ts` infers
      // `mcpPoolActive: false` when the parent process has
      // `QWEN_SERVE_NO_MCP_POOL=1`. Verify the capability envelope
      // tracks the toggle so SDK clients pre-flighting on the tags
      // observe accurate "pool is off" semantics.
      const app = createServeApp({ ...baseOpts, mcpPoolActive: false });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('mcp_workspace_pool');
      expect(res.body.features).not.toContain('mcp_pool_restart');
      // The legacy MCP surface tags still advertise.
      expect(res.body.features).toContain('workspace_mcp');
      expect(res.body.features).toContain('workspace_mcp_restart');
    });

    it('reports the bound workspace (#3803 §02)', async () => {
      const app = createServeApp({ ...baseOpts, workspace: WS_BOUND });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.workspaceCwd).toBe(WS_BOUND);
    });

    it('falls back to process.cwd() when --workspace is omitted', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      // `createServeApp` runs `canonicalizeWorkspace` on
      // `process.cwd()`, which collapses symlinks via
      // `realpathSync.native`. On macOS the default tmpdir is
      // `/var/folders/...` whose canonical form is
      // `/private/var/folders/...`; a raw `process.cwd()` assertion
      // would diverge there. Use the same realpath the route does.
      expect(res.body.workspaceCwd).toBe(realpathSync.native(process.cwd()));
    });

    it('omits the `require_auth` feature tag by default (#4175 PR 15)', async () => {
      // Default loopback no-token daemon: existing clients see the
      // bit-for-bit pre-PR feature list. This is the backward-compat
      // anchor — adding the tag unconditionally would make every
      // daemon look like it required auth.
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('require_auth');
    });

    it('advertises `require_auth` when the daemon was started with --require-auth', async () => {
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        requireAuth: true,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('require_auth');
    });

    it.each([undefined, ''])(
      'rejects direct requireAuth construction with token=%j',
      (token) => {
        expect(() =>
          createServeApp({ ...baseOpts, requireAuth: true, token }),
        ).toThrow(/requireAuth requires a non-empty bearer token/);
      },
    );

    it('omits `session_shell_command` by default', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('session_shell_command');
    });

    it('advertises `session_shell_command` when enabled on trusted loopback', async () => {
      const app = createServeApp({
        ...baseOpts,
        enableSessionShell: true,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('session_shell_command');
    });

    it('omits `session_shell_command` in a non-trusted embed', async () => {
      const app = createServeApp({
        ...nonTrustedEmbedOpts,
        enableSessionShell: true,
      });
      const res = await request(app).get('/capabilities');
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('session_shell_command');
    });

    it('advertises `session_shell_command` when enabled with a token', async () => {
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        enableSessionShell: true,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('session_shell_command');
    });

    it('treats an empty token string as no token for session shell capability', async () => {
      const app = createServeApp({
        ...baseOpts,
        token: '',
        enableSessionShell: true,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('session_shell_command');
    });
  });
});
