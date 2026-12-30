/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { createServeApp } from '../server.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import type { ServeOptions } from '../types.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import * as memoryImportModule from '../memory-import.js';
import { mountMcpAppSandbox } from '../mcp-app-sandbox.js';
import { registerA2ATransportRoutes } from '../routes/a2a.js';
import { registerDaemonLinkRoutes } from '../routes/daemon-link.js';
import { registerBrandRoutes } from '../routes/brand.js';
import { registerWorkspaceQualifiedGitRemotesRoutes } from '../routes/workspace-git-remotes.js';
import { registerWorkspaceGitHubPrRoutesBundle } from '../routes/workspace-github-pr-bundle.js';
import {
  mountWorkspaceAgentsRoutes,
  mountWorkspaceQualifiedAgentsRoutes,
} from '../workspace-agents.js';
import { mountWorkspaceGenerationRoutes } from '../workspace-generation.js';
import { registerWorkspaceExtensionRoutes } from '../routes/workspace-extensions.js';
import { registerWorkspaceSetupGithubRoutes } from '../routes/workspace-setup-github.js';
import {
  registerWorkspaceVoiceRoutes,
  registerWorkspaceQualifiedVoiceRoutes,
} from '../routes/workspace-voice.js';
import { registerA2uiActionRoutes } from '../routes/a2ui-action.js';
import * as subscriptionAuthModule from '../routes/subscription-auth.js';
import * as weixinAuthModule from '../routes/weixin-auth.js';
import { registerWorkspaceChannelManagementRoutes } from '../routes/workspace-channel-management.js';
import {
  registerWorkspaceSkillsRoutes,
  registerWorkspaceQualifiedSkillsRoutes,
} from '../routes/workspace-skills.js';
import { registerUsageStatsRoutes } from '../routes/usage-stats.js';
import { registerRemoteAccessRoutes } from '../routes/remote-access.js';
import * as hostedHarnessSessions from '../hosted-harness-session.js';
import { registerHostedPackagePreparation } from '../hosted-package-preparation.js';
import { registerHostedSessionImport } from '../hosted-session-import.js';
import { registerHostedSideQueryRoutes } from '../hosted-side-query.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_PROTOCOL_VERSION,
} from '../hosted-harness-contract.js';

function makeBridge(): AcpSessionBridge {
  return {
    isChannelLive: vi.fn(() => false),
    knownClientIds: vi.fn(() => new Set<string>()),
    queryWorkspaceStatus: vi.fn(),
    invokeWorkspaceCommand: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

const TOKEN = 'lazy-wiring-test-token';
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
  token: TOKEN,
};

describe('createServeApp lazy-route wiring regressions', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('R1-2: routes GET and DELETE channel-qr-logins through lazy channel-management mount (not generic 404)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-qr-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const channelManagementService = {
      qrLoginState: vi.fn(() => undefined),
      cancelQrLogin: vi.fn(() => false),
    };
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
      channelManagementService: () => channelManagementService as never,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    const getPrimary = await request(app)
      .get('/workspace/channel-qr-logins/missing-id')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(getPrimary.status).toBe(404);
    expect(getPrimary.body?.code).toBe('channel_qr_login_not_found');

    const delPrimary = await request(app)
      .delete('/workspace/channel-qr-logins/missing-id')
      .set('Host', '127.0.0.1:4170')
      .set('Origin', 'http://127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(delPrimary.status).toBe(404);
    expect(delPrimary.body?.code).toBe('channel_qr_login_not_found');

    const primaryWorkspaceId = hashDaemonWorkspace(tmpDir);

    const getQualified = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(primaryWorkspaceId)}/channel-qr-logins/missing-id`,
      )
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(getQualified.status).toBe(404);
    expect(getQualified.body?.code).toBe('channel_qr_login_not_found');
  });

  it('R1-5: routes mixed-case and trailing-slash A2A requests through the lazy A2A mount', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-a2a-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    await fs.mkdir(path.join(tmpDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.qwen', 'settings.json'),
      JSON.stringify({ experimental: { agentCollaboration: true } }),
      'utf8',
    );

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    const trailingSlashCard = await request(app)
      .get('/.well-known/agent-card.json/')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(trailingSlashCard.status).toBe(200);
    expect(trailingSlashCard.body).toHaveProperty('name');

    const upperCard = await request(app)
      .get('/.WELL-KNOWN/AGENT-CARD.JSON')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(upperCard.status).toBe(200);
    expect(upperCard.body).toHaveProperty('name');

    // Uppercase A2A RPC path reaches the A2A JSON-RPC router rather than Express HTML 404.
    const upperRpc = await request(app)
      .post('/A2A/V1')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'unknown/method' });
    expect(upperRpc.headers['content-type']).toMatch(
      /application\/(?:a2a\+)?json/,
    );
  });

  it('R1-4: triggers memory-import startup recovery asynchronously at createServeApp boot without any HTTP request', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-mi-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const mountSpy = vi.spyOn(memoryImportModule, 'mountMemoryImportRoutes');
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    // Without sending any /memory/import request, createServeApp kicks off
    // ensureLoaded() so mountMemoryImportRoutes runs its startup recovery sweep.
    await vi.waitFor(() => expect(mountSpy).toHaveBeenCalledTimes(1));
  });

  it('logs memory-import startup recovery failures and retries registration on later requests', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-mi-retry-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const loadSpy = vi
      .spyOn(memoryImportModule, 'mountMemoryImportRoutes')
      .mockImplementationOnce(() => {
        throw new Error('memory-import-load-failed');
      })
      .mockImplementationOnce((router) => {
        router.get(
          '/workspaces/:workspace/memory/import/batches',
          (_req, res) => res.json({ batches: [], retried: true }),
        );
        return async () => {};
      });
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    await vi.waitFor(() => {
      const stderr = stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(stderr).toContain('memory-import recovery failed');
      expect(stderr).toContain('memory-import-load-failed');
    });

    const workspaceId = hashDaemonWorkspace(tmpDir);
    const res = await request(app)
      .get(`/workspaces/${workspaceId}/memory/import/batches`)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ batches: [], retried: true });
    expect(loadSpy).toHaveBeenCalledTimes(2);
  });

  it('drains memory-import mount on serve app lifecycle close', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-mi-drain-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const stopSpy = vi.fn(async () => {});
    const mountSpy = vi
      .spyOn(memoryImportModule, 'mountMemoryImportRoutes')
      .mockReturnValue(stopSpy);

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);

    await vi.waitFor(() => expect(mountSpy).toHaveBeenCalledTimes(1));
    expect(mountSpy.mock.calls[0]?.[1].stopSignal).toBeInstanceOf(AbortSignal);
    expect(mountSpy.mock.calls[0]?.[1].stopSignal?.aborted).toBe(false);

    await getServeAppLifecycle(app).close();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(mountSpy.mock.calls[0]?.[1].stopSignal?.aborted).toBe(true);
  });

  it('exposes app.locals.stopMemoryImport so failed-startup disposal stops memory-import without lifecycle close', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-mi-local-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const stopSpy = vi.fn(async () => {});
    const mountSpy = vi
      .spyOn(memoryImportModule, 'mountMemoryImportRoutes')
      .mockReturnValue(stopSpy);

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    await vi.waitFor(() => expect(mountSpy).toHaveBeenCalledTimes(1));
    const stopMemoryImport = (app.locals as { stopMemoryImport?: () => void })
      .stopMemoryImport;
    expect(typeof stopMemoryImport).toBe('function');
    stopMemoryImport?.();
    expect(mountSpy.mock.calls[0]?.[1].stopSignal?.aborted).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('skips mounting memory-import routes when lifecycle closes before the dynamic import settles', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-mi-early-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const mountSpy = vi.spyOn(memoryImportModule, 'mountMemoryImportRoutes');

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    await getServeAppLifecycle(app).close();

    expect(mountSpy).not.toHaveBeenCalled();
  });

  it('does not run initial extension generation reconciliation if onReconcilerStop already stopped it', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ext-stop-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const snapshotSpy = vi
      .spyOn(ExtensionManager.prototype, 'getExtensionStoreSnapshot')
      .mockResolvedValue({ generation: 1, extensions: [] } as never);

    const bridge = makeBridge();
    const registry = createWorkspaceRegistry([
      {
        workspaceId: hashDaemonWorkspace(tmpDir),
        workspaceCwd: tmpDir,
        bridge,
        workspaceService: {
          invalidateWorkspaceSkillsStatus: vi.fn(),
        } as never,
        trusted: true,
        primary: true,
      } as never,
    ]);
    const stoppedApp = express();
    let stopCalled = false;
    const stopPrepStopped = registerWorkspaceExtensionRoutes(stoppedApp, {
      boundWorkspace: tmpDir,
      bridge,
      workspace: {} as never,
      env: {},
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body ?? {},
      sendBridgeError: (_res, err) => {
        throw err;
      },
      workspaceRegistry: registry,
      runInitialReconcile: true,
      onReconcilerStop: (stop) => {
        stopCalled = true;
        stop();
      },
    });
    cleanups.push(() => stopPrepStopped());
    expect(stopCalled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(snapshotSpy).not.toHaveBeenCalled();

    // Positive control: when not stopped during registration, runInitialReconcile
    // invokes getExtensionStoreSnapshot immediately.
    const activeApp = express();
    let activeStop: (() => void) | undefined;
    const stopPrepActive = registerWorkspaceExtensionRoutes(activeApp, {
      boundWorkspace: tmpDir,
      bridge,
      workspace: {} as never,
      env: {},
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body ?? {},
      sendBridgeError: (_res, err) => {
        throw err;
      },
      workspaceRegistry: registry,
      runInitialReconcile: true,
      onReconcilerStop: (stop) => {
        activeStop = stop;
      },
    });
    cleanups.push(() => {
      activeStop?.();
      return stopPrepActive();
    });
    await vi.waitFor(() => expect(snapshotSpy).toHaveBeenCalledTimes(1));
  });

  it('drains loaded subscription and Weixin auth handlers through app-local stopSync hooks', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-auth-stop-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const stopSubscription = vi.fn();
    const stopWeixin = vi.fn();
    const realSubscriptionRegister =
      subscriptionAuthModule.registerSubscriptionAuthRoutes;
    const realWeixinRegister = weixinAuthModule.registerWeixinAuthRoutes;
    vi.spyOn(
      subscriptionAuthModule,
      'registerSubscriptionAuthRoutes',
    ).mockImplementation((...args) => {
      const dispose = realSubscriptionRegister(...args);
      return () => {
        stopSubscription();
        dispose();
      };
    });
    vi.spyOn(weixinAuthModule, 'registerWeixinAuthRoutes').mockImplementation(
      (...args) => {
        const dispose = realWeixinRegister(...args);
        return () => {
          stopWeixin();
          dispose();
        };
      },
    );

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    for (const path of [
      '/auth/subscription/flows/nonexistent-id',
      '/auth/weixin/flows/nonexistent-id',
    ]) {
      const res = await request(app)
        .get(path)
        .set('Host', '127.0.0.1:4170')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('flow_not_found');
    }

    expect(
      subscriptionAuthModule.registerSubscriptionAuthRoutes,
    ).toHaveBeenCalledTimes(1);
    expect(weixinAuthModule.registerWeixinAuthRoutes).toHaveBeenCalledTimes(1);
    await expect(getServeAppLifecycle(app).close()).resolves.toBeUndefined();
    expect(stopSubscription).toHaveBeenCalledTimes(1);
    expect(stopWeixin).toHaveBeenCalledTimes(1);
  });

  it('R3-2: routes every registered path across all lazy mounts through createServeApp without Express fallthrough 404', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-all-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    await fs.mkdir(path.join(tmpDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.qwen', 'settings.json'),
      JSON.stringify({ experimental: { agentCollaboration: true } }),
      'utf8',
    );
    const webShellDir = path.join(tmpDir, 'web-shell');
    await fs.mkdir(webShellDir, { recursive: true });
    const webShellHtml = '<!doctype html><html><body>ok</body></html>';
    await fs.writeFile(
      path.join(webShellDir, 'index.html'),
      webShellHtml,
      'utf8',
    );

    // Block any real outbound network requests from auth/start routes while
    // keeping localhost supertest requests (which use node:http) unaffected.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('outbound fetch disabled in wiring test'),
    );

    type RouteEntry = { method: string; pattern: string };
    interface ExpressStackLayer {
      route?: {
        path?: string | string[];
        methods?: Record<string, boolean>;
      };
      name?: string;
      handle?: { stack?: ExpressStackLayer[] };
    }

    const joinMountPath = (prefix: string, routePath: string): string => {
      if (!prefix) return routePath;
      if (routePath === '/' || routePath === '') return prefix;
      return `${prefix.replace(/\/+$/, '')}/${routePath.replace(/^\/+/, '')}`;
    };

    const collectRouterStackRoutes = (
      stack: ExpressStackLayer[],
      out: RouteEntry[],
      prefix = '',
      mountedPrefixes?: WeakMap<object, string>,
    ): void => {
      for (const layer of stack) {
        if (layer.route?.path !== undefined && layer.route.methods) {
          const paths = Array.isArray(layer.route.path)
            ? layer.route.path
            : [layer.route.path];
          for (const method of Object.keys(layer.route.methods)) {
            if (!layer.route.methods[method]) continue;
            const upper = method.toUpperCase();
            if (upper === '_ALL') continue;
            for (const p of paths) {
              out.push({ method: upper, pattern: joinMountPath(prefix, p) });
            }
          }
        } else if (layer.name === 'router' && layer.handle?.stack) {
          const subPrefix = mountedPrefixes?.get(layer.handle) ?? '';
          collectRouterStackRoutes(
            layer.handle.stack,
            out,
            joinMountPath(prefix, subPrefix),
            mountedPrefixes,
          );
        }
      }
    };

    const extractRoutes = (
      register: (
        router: express.Application,
      ) =>
        | void
        | (() => void | Promise<void>)
        | { close?: () => Promise<void> },
    ): RouteEntry[] => {
      const router = express.Router();
      const mountedPrefixes = new WeakMap<object, string>();
      const origUse = router.use.bind(router);
      (router as unknown as { use: (...args: unknown[]) => unknown }).use = (
        ...args: unknown[]
      ) => {
        if (typeof args[0] === 'string') {
          for (const arg of args.slice(1)) {
            if (arg && (typeof arg === 'function' || typeof arg === 'object')) {
              mountedPrefixes.set(arg as object, args[0]);
            }
          }
        }
        return (origUse as (...a: unknown[]) => unknown)(...args);
      };
      Object.defineProperty(router, 'locals', {
        value: {},
        configurable: true,
      });
      const cleanup = register(router as unknown as express.Application);
      if (typeof cleanup === 'function') {
        void Promise.resolve(cleanup()).catch(() => {});
      } else if (cleanup && typeof cleanup.close === 'function') {
        void cleanup.close().catch(() => {});
      }
      const stack = (router as unknown as { stack?: ExpressStackLayer[] })
        .stack;
      const routes: RouteEntry[] = [];
      collectRouterStackRoutes(stack ?? [], routes, '', mountedPrefixes);
      expect(routes.length).toBeGreaterThan(0);
      return routes;
    };

    const noopMutate = () => (_req: unknown, _res: unknown, next: () => void) =>
      next();
    const noopSafeBody = () => ({});
    const noopSendError = () => {};
    const stubRegistry = createWorkspaceRegistry([
      {
        workspaceId: hashDaemonWorkspace(tmpDir),
        workspaceCwd: tmpDir,
        sessionRuntimeBaseDir: tmpDir,
        bridge: makeBridge(),
        workspaceService: {} as never,
        trusted: true,
        primary: true,
      } as never,
    ]);

    const standardRouteSets: Array<{ name: string; routes: RouteEntry[] }> = [
      {
        name: 'a2a',
        routes: extractRoutes((r) =>
          registerA2ATransportRoutes(r, stubRegistry, undefined, () => true),
        ),
      },
      {
        name: 'daemon-link',
        routes: extractRoutes((r) =>
          registerDaemonLinkRoutes(r, {
            authenticator: vi.fn() as never,
            workspaces: {} as never,
            workspaceRegistry: stubRegistry,
          }),
        ),
      },
      {
        name: 'brand',
        routes: extractRoutes((r) =>
          registerBrandRoutes(r, { boundWorkspace: tmpDir }),
        ),
      },
      {
        name: 'workspace-git-remotes',
        routes: extractRoutes((r) =>
          registerWorkspaceQualifiedGitRemotesRoutes(r, {
            workspaceRegistry: stubRegistry,
            sendBridgeError: noopSendError as never,
            mutate: noopMutate as never,
          }),
        ),
      },
      {
        name: 'workspace-github-prs',
        routes: extractRoutes((r) =>
          registerWorkspaceGitHubPrRoutesBundle(r, {
            workspaceRegistry: stubRegistry,
            sendBridgeError: noopSendError as never,
            mutate: noopMutate as never,
          }),
        ),
      },
      {
        name: 'memory-import',
        routes: extractRoutes((r) =>
          memoryImportModule.mountMemoryImportRoutes(r, {
            workspaceRegistry: stubRegistry,
            mutate: noopMutate as never,
          }),
        ),
      },
      {
        name: 'workspace-agents-primary',
        routes: extractRoutes((r) =>
          mountWorkspaceAgentsRoutes(r, {
            bridge: makeBridge(),
            boundWorkspace: tmpDir,
            mutate: noopMutate as never,
            parseClientId: () => undefined,
            safeBody: noopSafeBody as never,
          }),
        ),
      },
      {
        name: 'workspace-agents-qualified',
        routes: extractRoutes((r) =>
          mountWorkspaceQualifiedAgentsRoutes(r, {
            workspaceRegistry: stubRegistry,
            mutate: noopMutate as never,
            parseClientId: () => undefined,
            safeBody: noopSafeBody as never,
          }),
        ),
      },
      {
        name: 'workspace-generation',
        routes: extractRoutes((r) =>
          mountWorkspaceGenerationRoutes(r, {
            workspaceRegistry: stubRegistry,
            mutate: noopMutate as never,
            parseClientId: () => undefined,
            safeBody: noopSafeBody as never,
            sseAdmissionCaps: {} as never,
          }),
        ),
      },
      {
        name: 'workspace-extensions',
        routes: extractRoutes((r) =>
          registerWorkspaceExtensionRoutes(r, {
            boundWorkspace: tmpDir,
            bridge: makeBridge(),
            workspace: {} as never,
            env: {},
            mutate: noopMutate as never,
            safeBody: noopSafeBody as never,
            sendBridgeError: noopSendError as never,
            workspaceRegistry: stubRegistry,
            onReconcilerStop: (stop) => stop(),
          }),
        ),
      },
      {
        name: 'workspace-setup-github',
        routes: extractRoutes((r) =>
          registerWorkspaceSetupGithubRoutes(r, {
            boundWorkspace: tmpDir,
            bridge: makeBridge(),
            env: {},
            mutate: noopMutate as never,
            parseClientId: () => undefined,
            safeBody: noopSafeBody as never,
          }),
        ),
      },
      {
        name: 'workspace-voice',
        routes: [
          ...extractRoutes((r) =>
            registerWorkspaceVoiceRoutes(r, {
              boundWorkspace: tmpDir,
              mutate: noopMutate as never,
              safeBody: noopSafeBody as never,
              env: {},
              broadcastSettingsChanged: () => {},
              parseAndValidateClientId: () => undefined,
            }),
          ),
          ...extractRoutes((r) =>
            registerWorkspaceQualifiedVoiceRoutes(r, {
              workspaceRegistry: stubRegistry,
              mutate: noopMutate as never,
              safeBody: noopSafeBody as never,
              acquireVoiceLease: () => undefined as never,
              parseAndValidateClientId: () => undefined,
              invalidateServeFeaturesCache: () => {},
            }),
          ),
        ],
      },
      {
        name: 'a2ui-action',
        routes: extractRoutes((r) =>
          registerA2uiActionRoutes(r, {
            boundWorkspace: tmpDir,
            mutate: noopMutate as never,
            safeBody: noopSafeBody as never,
            env: {},
            isWorkspaceTrusted: () => true,
            getMcpServers: async () => [],
          }),
        ),
      },
      {
        name: 'subscription-auth',
        routes: extractRoutes((r) =>
          subscriptionAuthModule.registerSubscriptionAuthRoutes(
            r,
            noopMutate as never,
          ),
        ),
      },
      {
        name: 'weixin-auth',
        routes: extractRoutes((r) =>
          weixinAuthModule.registerWeixinAuthRoutes(r, noopMutate as never),
        ),
      },
      {
        name: 'workspace-channel-management',
        routes: extractRoutes((r) =>
          registerWorkspaceChannelManagementRoutes(r, {
            primaryRuntime: stubRegistry.listAll()[0]!,
            workspaceRegistry: stubRegistry,
            resolveService: () => ({}) as never,
            mutate: noopMutate as never,
            safeBody: noopSafeBody as never,
            parseAndValidateClientId: () => undefined,
            daemonEnv: {},
          }),
        ),
      },
      {
        name: 'workspace-skills',
        routes: [
          ...extractRoutes((r) =>
            registerWorkspaceSkillsRoutes(r, {
              archiveInstalls: {} as never,
              installWorkspaceSkill: vi.fn() as never,
              deleteWorkspaceSkill: vi.fn() as never,
              workspaceRuntime: stubRegistry.listAll()[0]!,
              boundWorkspace: tmpDir,
              bridge: makeBridge(),
              workspace: {} as never,
              env: {},
              mutate: noopMutate as never,
              safeBody: noopSafeBody as never,
              sendBridgeError: noopSendError as never,
            } as never),
          ),
          ...extractRoutes((r) =>
            registerWorkspaceQualifiedSkillsRoutes(r, {
              archiveInstalls: {} as never,
              installWorkspaceSkill: vi.fn() as never,
              deleteWorkspaceSkill: vi.fn() as never,
              workspaceRegistry: stubRegistry,
              mutate: noopMutate as never,
              safeBody: noopSafeBody as never,
              sendBridgeError: noopSendError as never,
            } as never),
          ),
        ],
      },
      {
        name: 'usage-stats',
        routes: extractRoutes((r) => registerUsageStatsRoutes(r, {})),
      },
      {
        name: 'remote-access',
        routes: extractRoutes((r) =>
          registerRemoteAccessRoutes(r, {
            service: {
              getStatus: () => ({ active: false }),
              dispose: async () => {},
            } as never,
            primaryHostname: '127.0.0.1',
            trustedLoopbackMode: false,
            mutate: noopMutate as never,
          }),
        ),
      },
    ];

    // Mount all 19 non-WebShell lazy API route groups WITHOUT webShellDir so any
    // missed predicate falls through to Express's real 404 rather than the Web
    // Shell SPA fallback `index.html`.
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
      subSessionWorkspaces: {
        getLauncher: () => undefined,
      },
      channelManagementService: () =>
        ({
          listChannelTypes: () => [],
          listChannels: async () => ({ channels: [] }),
          getChannel: async () => undefined,
          qrLoginState: () => undefined,
          cancelQrLogin: () => false,
        }) as never,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    const materializePath = (pattern: string): string =>
      pattern.replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => {
        if (
          name === 'workspaceId' ||
          (name === 'id' && pattern.startsWith('/workspaces/'))
        ) {
          return 'nonexistent-workspace-id';
        }
        if (name === 'prNumber' || name === 'number') return '1';
        return 'nonexistent-id';
      });

    const isGenericExpress404 = (res: request.Response): boolean =>
      res.status === 404 &&
      /\bCannot [A-Z]+ /i.test(res.text.replace(/<[^>]+>/g, ' '));

    // Positive control: prove our detector actually recognizes Express's
    // default fallthrough 404 on this app before checking all lazy routes.
    const unmatchedControl = await request(app)
      .get('/__lazy_route_wiring_unmatched_control__')
      .set('Host', '127.0.0.1:4170')
      .set('Origin', 'http://127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(isGenericExpress404(unmatchedControl)).toBe(true);

    let checkedRoutes = 0;
    for (const group of standardRouteSets) {
      for (const route of group.routes) {
        const concretePath = materializePath(route.pattern);
        const methodKey = route.method.toLowerCase() as
          | 'get'
          | 'post'
          | 'put'
          | 'patch'
          | 'delete';
        if (typeof request(app)[methodKey] !== 'function') continue;

        let req = request(app)
          [methodKey](concretePath)
          .set('Host', '127.0.0.1:4170')
          .set('Origin', 'http://127.0.0.1:4170')
          .set('Authorization', `Bearer ${TOKEN}`)
          .set('X-Qwen-Client-Id', 'wiring-client');
        if (
          methodKey === 'post' ||
          methodKey === 'put' ||
          methodKey === 'patch'
        ) {
          req = req.send({});
        }
        const res = await req;
        expect(
          isGenericExpress404(res),
          `${group.name}: ${route.method} ${route.pattern} (${concretePath}) fell through to Express 404`,
        ).toBe(false);
        checkedRoutes += 1;
      }
    }
    expect(checkedRoutes).toBeGreaterThanOrEqual(45);

    // Mount #20: mcp-app-sandbox (requires webShellDir; verify it serves the
    // sandbox document rather than falling through to the Web Shell index.html).
    const sandboxRoutes = extractRoutes((r) =>
      mountMcpAppSandbox(r, () => true),
    );
    const webShellApp = createServeApp(baseOpts, undefined, {
      webShellDir,
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(webShellApp).close());
    for (const route of sandboxRoutes) {
      const res = await request(webShellApp)
        .get(route.pattern)
        .query({ mode: 'data', hostOrigin: 'http://127.0.0.1:4170' })
        .set('Host', '127.0.0.1:4170')
        .set('Origin', 'http://127.0.0.1:4170');
      expect(res.status, `mcp-app-sandbox: ${route.pattern}`).toBe(200);
      expect(res.text).not.toBe(webShellHtml);
    }

    // Mount #21: hosted-harness lazy mount via direct createServeApp({ profile: 'hosted-harness' }).
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'wiring-inst');
    const hostedContract = {
      instanceId: 'wiring-inst',
      bootId: '00000000-0000-4000-8000-000000000001',
      protocolVersion: HOSTED_HARNESS_PROTOCOL_VERSION,
    };
    const hostedRoutes: RouteEntry[] = [
      ...extractRoutes((r) => {
        const ordinary =
          hostedHarnessSessions.registerHostedHarnessSessionRoutes(
            r,
            hostedContract as never,
            tmpDir,
          );
        const prep = registerHostedPackagePreparation(
          r,
          hostedContract as never,
          ordinary,
        );
        const imports = registerHostedSessionImport(
          r,
          hostedContract as never,
          ordinary,
        );
        registerHostedSideQueryRoutes(r, hostedContract as never, ordinary);
        return async () => {
          (
            r.locals as { stopHostedMountHandbacks?: () => void }
          ).stopHostedMountHandbacks?.();
          await prep.close();
          await imports.close();
        };
      }),
    ];
    const registerHostedSessions = vi.spyOn(
      hostedHarnessSessions,
      'registerHostedHarnessSessionRoutes',
    );
    const hostedApp = createServeApp(
      {
        ...baseOpts,
        profile: 'hosted-harness',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
        managedRuntimeBrokerUrl: 'http://runtime-broker:4182',
        managedRuntimeBrokerToken: TOKEN,
        managedRuntimeBrokerRequireTls: false,
      },
      undefined,
      {
        boundWorkspace: tmpDir,
        bridge: makeBridge(),
        primaryWorkspaceTrusted: true,
      } as never,
    );
    cleanups.push(() => getServeAppLifecycle(hostedApp).close());

    const discovery = await request(hostedApp)
      .get('/internal/hosted-harness/v1/instance')
      .set('Host', '127.0.0.1:4170')
      .set('Origin', 'http://127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set(
        HOSTED_HARNESS_PROTOCOL_HEADER,
        String(HOSTED_HARNESS_PROTOCOL_VERSION),
      );
    expect(discovery.status).toBe(400);
    expect(discovery.body.code).toBe('invalid_hosted_harness_boot_id');
    expect(registerHostedSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      tmpDir,
      {
        baseUrl: 'http://runtime-broker:4182',
        token: TOKEN,
        requireTls: false,
      },
      expect.anything(),
    );
    const liveBootId = discovery.headers['x-qwen-harness-boot-id'];
    expect(liveBootId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    for (const route of hostedRoutes) {
      const concretePath = materializePath(route.pattern);
      const methodKey = route.method.toLowerCase() as
        | 'get'
        | 'post'
        | 'put'
        | 'patch'
        | 'delete';
      if (typeof request(hostedApp)[methodKey] !== 'function') continue;

      let req = request(hostedApp)
        [methodKey](concretePath)
        .set('Host', '127.0.0.1:4170')
        .set('Origin', 'http://127.0.0.1:4170')
        .set('Authorization', `Bearer ${TOKEN}`)
        .set(
          HOSTED_HARNESS_PROTOCOL_HEADER,
          String(HOSTED_HARNESS_PROTOCOL_VERSION),
        )
        .set(HOSTED_HARNESS_BOOT_ID_HEADER, liveBootId);
      if (
        methodKey === 'post' ||
        methodKey === 'put' ||
        methodKey === 'patch'
      ) {
        req = req.send({});
      }
      const res = await req;
      if (
        methodKey === 'get' &&
        concretePath === '/internal/hosted-harness/v1/instance'
      ) {
        expect(res.status).toBe(200);
        expect(res.body.instanceId).toBe('wiring-inst');
        expect(res.body.state).toBe('ACCEPTING');
      }
      const isPlainFallthrough404 =
        res.status === 404 && res.text.trim() === 'Not Found';
      expect(
        isPlainFallthrough404,
        `hosted-harness: ${route.method} ${route.pattern} (${concretePath}) fell through to lazy-route 404`,
      ).toBe(false);
    }
  });
});
