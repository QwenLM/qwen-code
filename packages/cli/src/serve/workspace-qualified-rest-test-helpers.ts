/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { vi } from 'vitest';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { createServeApp } from './server.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from './fs/index.js';
import { SettingScope } from '../config/settings.js';
import type { ServeOptions } from './types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';

export const activeApps = new Set<ReturnType<typeof createServeApp>>();

export function stopActiveApps(): void {
  for (const app of activeApps) {
    (
      app.locals as { stopExtensionGenerationReconciler?: () => void }
    ).stopExtensionGenerationReconciler?.();
  }
  activeApps.clear();
}

export const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4197,
  mode: 'http-bridge',
};

export function host(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

export async function enableMcpServer(
  app: ReturnType<typeof createServeApp>,
  url: string,
  scope: 'user' | 'workspace',
) {
  const socket = new Socket();
  const payload = JSON.stringify({ scope });
  const req = new IncomingMessage(socket);
  req.method = 'POST';
  req.url = url;
  req.headers = {
    authorization: 'Bearer secret',
    host: host(),
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
  };

  const res = new ServerResponse(req);
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    res.end = ((body: string) => {
      try {
        resolve({ status: res.statusCode, body: JSON.parse(body) });
      } catch (error) {
        reject(error);
      }
      return res;
    }) as typeof res.end;
    app(req, res);
    req.push(payload);
    req.push(null);
  });
}

export function makeBridge(): AcpSessionBridge {
  return {
    permissionPolicy: 'first-responder',
    knownClientIds: () => new Set<string>(['client-1']),
    publishWorkspaceEvent: vi.fn(),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
    runWorkspaceMemoryRemember: vi.fn(async () => ({
      summary: 'saved',
      filesTouched: ['/mem/project/secondary.md'],
      touchedScopes: ['project'],
    })),
    runWorkspaceMemoryForget: vi.fn(async () => ({
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: ['project'],
      touchedScopes: ['project'],
    })),
    runWorkspaceMemoryDream: vi.fn(async () => ({
      summary: 'dreamed',
      touchedTopics: ['project'],
      dedupedEntries: 1,
    })),
    manageMcpServer: vi.fn(async (serverName, action, clientId) => ({
      serverName,
      action,
      clientId,
      ok: true,
    })),
    addRuntimeMcpServer: vi.fn(async (name, _config, clientId) => ({
      name,
      replaced: false,
      originatorClientId: clientId,
    })),
    removeRuntimeMcpServer: vi.fn(async (name, clientId) => ({
      name,
      removed: true,
      originatorClientId: clientId,
    })),
    getWorkspaceToolsStatus: vi.fn(async () => ({ v: 1, tools: [] })),
    getWorkspaceMcpToolsStatus: vi.fn(async () => ({ v: 1, tools: [] })),
    getWorkspaceMcpResourcesStatus: vi.fn(async () => ({
      v: 1,
      resources: [],
    })),
    getWorkspaceRuntimeLifecycleSnapshot: vi.fn(() => ({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      activeWork: false,
    })),
    preheat: vi.fn(async () => {}),
    initializeWorkspaceMcp: vi.fn(async () => ({ accepted: true })),
    reloadWorkspaceMcp: vi.fn(async () => ({ accepted: true })),
    getDaemonStatusSnapshot: vi.fn(() => ({
      limits: {
        maxSessions: 20,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
      },
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: false,
      permissionPolicy: 'first-responder',
      sessions: [],
    })),
    listWorkspaceSessions: vi.fn(() => []),
    getSessionGoal: vi.fn(async () => ({
      snapshot: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 1,
          objective: 'qualified objective',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 0,
          activeTimeMs: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
    })),
    getSessionSummary: vi.fn(() => {
      throw new Error('not found');
    }),
    sessionCount: 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
}

export function makeWorkspaceService(label: string): DaemonWorkspaceService {
  return {
    getWorkspaceTrustStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      trusted: true,
      folderTrustEnabled: true,
    })),
    requestWorkspaceTrustChange: vi.fn(async (ctx, request) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      requestedState: request.desiredState,
      accepted: true,
    })),
    setWorkspacePermissionRules: vi.fn(async (ctx, request) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      user: {
        path: '/user/settings.json',
        rules: { allow: [], ask: [], deny: [] },
      },
      workspace: {
        path: `${ctx.workspaceCwd}/.qwen/settings.json`,
        rules: {
          allow: request.ruleType === 'allow' ? request.rules : [],
          ask: request.ruleType === 'ask' ? request.rules : [],
          deny: request.ruleType === 'deny' ? request.rules : [],
        },
      },
    })),
    setWorkspaceToolEnabled: vi.fn(async (_ctx, toolName, enabled) => ({
      toolName,
      enabled,
    })),
    setWorkspaceSkillEnabled: vi.fn(async (_ctx, skillName, enabled) => ({
      skillName,
      enabled,
      changed: true,
      activation: 'deferred' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 0,
    })),
    setWorkspaceSkillsEnabled: vi.fn(
      async (_ctx, skillNames: readonly string[], enabled) => ({
        enabled,
        activation: 'deferred' as const,
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        results: skillNames.map((skillName) => ({
          skillName,
          enabled,
          changed: true,
        })),
        errors: [],
      }),
    ),
    initWorkspace: vi.fn(async (ctx) => ({
      path: `${ctx.workspaceCwd}/QWEN.md`,
      action: 'created' as const,
    })),
    restartMcpServer: vi.fn(async (_ctx, serverName) => ({
      serverName,
      restarted: true,
    })),
    reloadModelProviders: vi.fn(async () => ({ status: 'applied' as const })),
    reload: vi.fn(async (ctx) => ({
      workspaceCwd: ctx.workspaceCwd,
      env: { reloaded: false },
      settings: { reloaded: true },
    })),
    getWorkspaceMcpStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      initialized: true,
      runtimeEpoch: 1,
      source: 'live' as const,
      discoveryState: 'completed' as const,
      servers: [{ name: label }],
    })),
    getWorkspaceSkillsStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      skills: [],
    })),
    getWorkspaceProvidersStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      providers: [],
    })),
    getWorkspaceEnvStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      env: {},
    })),
    getWorkspacePreflightStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      checks: [],
    })),
    getWorkspaceHooksStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      hooks: [],
    })),
  } as unknown as DaemonWorkspaceService;
}

export async function makeHarness(opts?: {
  primaryTrusted?: boolean;
  secondaryTrusted?: boolean;
  secondaryDirName?: string;
  token?: string;
  persistSetting?: boolean;
  primaryWriteHold?: { hold: Promise<void>; onWriteStart?: () => void };
  liveConversation?: boolean;
}) {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-workspace-qualified-rest-'),
  );
  const primaryCwd = canonicalizeWorkspace(path.join(scratch, 'primary'));
  const secondaryCwd = canonicalizeWorkspace(
    path.join(scratch, opts?.secondaryDirName ?? 'secondary'),
  );
  await fsp.mkdir(primaryCwd, { recursive: true });
  await fsp.mkdir(secondaryCwd, { recursive: true });
  await fsp.writeFile(path.join(primaryCwd, 'target.txt'), 'primary');
  await fsp.writeFile(path.join(secondaryCwd, 'target.txt'), 'secondary');

  const primaryFsFactoryBase = createWorkspaceFileSystemFactory({
    boundWorkspaces: [primaryCwd],
    trusted: opts?.primaryTrusted ?? true,
    emit: () => {},
  });
  // A Proxy (not a spread) so prototype methods like resolve/stat are
  // preserved; only writeBytesAtomic is intercepted to hold the gate slot.
  const primaryFsFactory = opts?.primaryWriteHold
    ? {
        assertCanWrite: () => {},
        forRequest: (
          ctx: Parameters<typeof primaryFsFactoryBase.forRequest>[0],
        ) => {
          const realFs = primaryFsFactoryBase.forRequest(ctx);
          return new Proxy(realFs, {
            get(target, prop, receiver) {
              if (prop === 'writeBytesAtomic') {
                return (
                  p: Parameters<typeof realFs.writeBytesAtomic>[0],
                  data: Buffer,
                ) => {
                  opts.primaryWriteHold?.onWriteStart?.();
                  return opts.primaryWriteHold!.hold.then(() =>
                    target.writeBytesAtomic(p, data),
                  );
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      }
    : primaryFsFactoryBase;
  const secondaryFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [secondaryCwd],
    trusted: true,
    emit: () => {},
  });
  const untrustedFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [secondaryCwd],
    trusted: false,
    emit: () => {},
  });

  const primaryWorkspaceService = makeWorkspaceService('primary');
  const secondaryWorkspaceService = makeWorkspaceService('secondary');
  const primary: WorkspaceRuntime = {
    workspaceId: 'same-as-path',
    workspaceCwd: primaryCwd,
    sessionRuntimeBaseDir: path.join(primaryCwd, '.runtime'),
    primary: true,
    trusted: opts?.primaryTrusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: primaryWorkspaceService,
    routeFileSystemFactory: primaryFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    generationGuard: createWorkspaceGenerationGuard(),
  };
  const secondary: WorkspaceRuntime = {
    workspaceId: hashDaemonWorkspace(secondaryCwd),
    workspaceCwd: secondaryCwd,
    sessionRuntimeBaseDir: path.join(secondaryCwd, '.runtime'),
    primary: false,
    trusted: opts?.secondaryTrusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: secondaryWorkspaceService,
    routeFileSystemFactory:
      opts?.secondaryTrusted === false
        ? untrustedFsFactory
        : secondaryFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    generationGuard: createWorkspaceGenerationGuard(),
  };

  const conversationsCwd = canonicalizeWorkspace(
    path.join(scratch, 'conversations'),
  );
  const conversations: WorkspaceRuntime | undefined = opts?.liveConversation
    ? {
        workspaceId: 'conversations-id',
        workspaceCwd: conversationsCwd,
        sessionRuntimeBaseDir: path.join(conversationsCwd, '.runtime'),
        primary: false,
        trusted: true,
        provenance: 'live-conversation',
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: makeBridge(),
        workspaceService: makeWorkspaceService('conversations'),
        routeFileSystemFactory: createWorkspaceFileSystemFactory({
          boundWorkspaces: [conversationsCwd],
          trusted: true,
          emit: () => {},
        }),
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      }
    : undefined;

  // Really apply Workspace-scope writes to the workspace settings file. The
  // Session Workflow route pushes the post-write EFFECTIVE value read back
  // via loadSettings, so a pure spy would leave the read-back at the mercy of
  // the host machine's own user/system settings files.
  const persistSetting = vi.fn(
    async (cwd: string, scope: SettingScope, key: string, value: unknown) => {
      if (scope !== SettingScope.Workspace) return;
      const file = path.join(cwd, '.qwen', 'settings.json');
      let current: Record<string, unknown> = {};
      try {
        current = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        // No settings file yet — start fresh.
      }
      const segments = key.split('.');
      let node = current;
      for (const segment of segments.slice(0, -1)) {
        const next = node[segment];
        node[segment] =
          next && typeof next === 'object' && !Array.isArray(next) ? next : {};
        node = node[segment] as Record<string, unknown>;
      }
      node[segments.at(-1)!] = value;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(current, null, 2));
    },
  );
  const workspaceRegistry = createWorkspaceRegistry([
    primary,
    secondary,
    ...(conversations ? [conversations] : []),
  ]);
  const app = createServeApp(
    { ...baseOpts, workspace: primaryCwd, token: opts?.token },
    undefined,
    {
      workspaceRegistry,
      ...(opts?.persistSetting === false ? {} : { persistSetting }),
    },
  );
  activeApps.add(app);

  return {
    app,
    scratch,
    primaryCwd,
    secondaryCwd,
    secondaryId: secondary.workspaceId,
    conversationsId: conversations?.workspaceId,
    primaryBridge: primary.bridge,
    secondaryBridge: secondary.bridge,
    primaryWorkspaceService,
    secondaryWorkspaceService,
    persistSetting,
    workspaceRegistry,
  };
}
