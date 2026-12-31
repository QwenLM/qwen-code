/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  ExtensionStore,
  canonicalizeWorkspacePath,
} from '@qwen-code/qwen-code-core/extension/extension-store.js';
import { createExtensionTurnReader } from '@qwen-code/qwen-code-core/extension/turn-readers.js';
import type {
  Extension,
  ExtensionStoreSnapshot,
} from '@qwen-code/qwen-code-core';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { createServeApp } from '../server.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { ServeOptions } from '../types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { ConversationWorkspace } from '../conversations/conversation-workspace.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import * as settingsModule from '@qwen-code/settings/config/settings.js';

const extensionId = 'a'.repeat(64);
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4198,
  mode: 'http-bridge',
};
const activeApps = new Set<ReturnType<typeof createServeApp>>();

function host(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

function makeBridge(): AcpSessionBridge {
  return {
    permissionPolicy: 'first-responder',
    knownClientIds: () => new Set<string>(['client-1']),
    publishWorkspaceEvent: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 1,
      failed: 0,
    })),
    broadcastExtensionsChanged: vi.fn(),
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
    getSessionSummary: vi.fn(() => {
      throw new Error('not found');
    }),
    sessionCount: 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
}

function makeWorkspaceService(): DaemonWorkspaceService {
  return {
    invalidateWorkspaceSkillsStatus: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 1,
      failed: 0,
    })),
  } as unknown as DaemonWorkspaceService;
}

function makeRuntime(
  workspaceCwd: string,
  opts: {
    primary: boolean;
    trusted: boolean;
    workspaceId: string;
    provenance?: 'live-conversation';
    removable?: boolean;
    generationGuard?: WorkspaceGenerationGuard;
  },
): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.runtime'),
    primary: opts.primary,
    trusted: opts.trusted,
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    ...(opts.removable === undefined ? {} : { removable: opts.removable }),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: makeWorkspaceService(),
    routeFileSystemFactory: createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspaceCwd],
      trusted: opts.trusted,
      emit: () => {},
    }),
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    ...(opts.generationGuard ? { generationGuard: opts.generationGuard } : {}),
  };
}

async function makeHarness(opts?: {
  internalRuntime?: boolean;
  secondaryTrusted?: boolean;
  singleWorkspace?: boolean;
  primaryGenerationGuard?: WorkspaceGenerationGuard;
  secondaryGenerationGuard?: WorkspaceGenerationGuard;
}) {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-extension-management-v2-'),
  );
  const primaryCwd = path.join(scratch, 'primary');
  const secondaryCwd = path.join(scratch, 'secondary');
  const conversationWorkspace = opts?.internalRuntime
    ? new ConversationWorkspace({ homeDir: scratch })
    : undefined;
  await fsp.mkdir(primaryCwd, { recursive: true });
  await fsp.mkdir(secondaryCwd, { recursive: true });
  const canonicalPrimary = canonicalizeWorkspace(primaryCwd);
  const canonicalSecondary = canonicalizeWorkspace(secondaryCwd);
  const primary = makeRuntime(canonicalPrimary, {
    primary: true,
    trusted: true,
    workspaceId: 'primary-id',
    ...(opts?.primaryGenerationGuard
      ? { generationGuard: opts.primaryGenerationGuard }
      : {}),
  });
  const secondary = makeRuntime(canonicalSecondary, {
    primary: false,
    trusted: opts?.secondaryTrusted ?? true,
    workspaceId: hashDaemonWorkspace(canonicalSecondary),
    ...(opts?.secondaryGenerationGuard
      ? { generationGuard: opts.secondaryGenerationGuard }
      : {}),
  });
  const conversationRoot = conversationWorkspace
    ? (await conversationWorkspace.getRoot()).canonicalRoot
    : undefined;
  const internal = conversationRoot
    ? makeRuntime(conversationRoot, {
        primary: false,
        trusted: true,
        workspaceId: hashDaemonWorkspace(conversationRoot),
        provenance: 'live-conversation',
        removable: false,
      })
    : undefined;
  const registry = createWorkspaceRegistry(
    opts?.singleWorkspace
      ? [primary]
      : [primary, secondary, ...(internal ? [internal] : [])],
  );
  const app = createServeApp(
    { ...baseOpts, workspace: canonicalPrimary, token: 'secret' },
    undefined,
    {
      workspaceRegistry: registry,
      ...(conversationWorkspace
        ? {
            liveConversationWorkspace: conversationWorkspace,
            checkLegacyConversationOwner: vi.fn(async () => undefined),
          }
        : {}),
    },
  );
  activeApps.add(app);
  return { app, scratch, primary, secondary, internal, registry };
}

function auth(pending: request.Test): request.Test {
  return pending
    .set('Host', host())
    .set('Authorization', 'Bearer secret')
    .set('X-Qwen-Client-Id', 'client-1');
}

function mockExtensionManager(
  installType: 'archive-url' | 'local' | 'snapshot' = 'archive-url',
): Extension {
  const extension = {
    id: extensionId,
    name: 'demo',
    version: '1.0.0',
    path: '/extensions/demo',
    isActive: true,
    config: { name: 'demo', version: '1.0.0' },
    installMetadata: {
      type: installType,
      source:
        installType === 'archive-url'
          ? 'https://example.com/demo.zip'
          : installType === 'snapshot'
            ? 'snapshot'
            : '/extensions/demo.zip',
    },
    contextFiles: [],
  } as Extension;
  const snapshot: ExtensionStoreSnapshot = {
    version: 2,
    generation: 7,
    legacyProjectionHash: 'hash',
    extensions: {
      [extensionId]: {
        name: 'demo',
        defaultActivation: 'disabled',
        workspaceOverrides: {},
      },
    },
  };
  vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue();
  vi.spyOn(
    ExtensionManager.prototype,
    'refreshCacheWithSnapshot',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'refreshCatalogSnapshot',
  ).mockResolvedValue({ snapshot, extensions: [extension] });
  vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue([
    extension,
  ]);
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionStoreSnapshot',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivation',
  ).mockResolvedValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationForIdentityFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationForNameFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionDefaultActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionDefaultActivations',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionWorkspaceActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionWorkspaceActivations',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'clearExtensionWorkspaceActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'uninstallExtensionById',
  ).mockResolvedValue(snapshot);
  return extension;
}

async function pollOperation(
  app: ReturnType<typeof createServeApp>,
  operationId: string,
  operationBasePath = '/extensions/operations',
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await auth(
      request(app).get(
        `${operationBasePath}/${encodeURIComponent(operationId)}`,
      ),
    );
    expect(response.status).toBe(200);
    if (
      response.body.status !== 'queued' &&
      response.body.status !== 'running'
    ) {
      return response.body;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`operation ${operationId} did not settle`);
}

describe('extension management v2 REST versioned installs', () => {
  afterEach(() => {
    for (const app of activeApps) {
      (
        app.locals as { stopExtensionGenerationReconciler?: () => void }
      ).stopExtensionGenerationReconciler?.();
    }
    activeApps.clear();
    vi.restoreAllMocks();
  });

  it('rejects the documented versioned-install validation failures with 400', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const cases = [
        {
          activation: {
            scope: 'workspace',
            workspaceId: h.secondary.workspaceId,
            versioned: 'yes',
          },
          error: '`activation.versioned` must be a boolean',
        },
        {
          activation: {
            scope: 'workspace',
            workspaceId: h.secondary.workspaceId,
            versioned: true,
            declarationOwned: 'yes',
          },
          error: '`activation.declarationOwned` must be a boolean',
        },
        {
          activation: { scope: 'user', versioned: true },
          error:
            '`activation.versioned` and `declarationOwned` require workspace scope',
        },
        {
          activation: {
            scope: 'workspace',
            workspaceId: h.secondary.workspaceId,
            declarationOwned: true,
          },
          error:
            '`activation.declarationOwned` requires `activation.versioned: true`',
        },
      ];
      for (const { activation, error } of cases) {
        const response = await auth(
          request(h.app).post('/extensions/install').send({
            source: 'https://example.com/demo.zip',
            consent: true,
            activation,
          }),
        );
        expect(response.status).toBe(400);
        expect(response.body.error).toBe(error);
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('requires the versioned-install target to exist and be trusted', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    mockExtensionManager();
    const prepareInstall = vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    );
    try {
      const untrusted = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: 'https://example.com/demo.zip',
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(untrusted.status).toBe(403);
      expect(untrusted.body.code).toBe('untrusted_workspace');

      const unknown = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: 'https://example.com/demo.zip',
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: 'missing-workspace-id',
              versioned: true,
            },
          }),
      );
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('workspace_mismatch');
      expect(prepareInstall).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('rejects a declaration-owned versioned install of a credentialed source', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const response = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: 'https://user:token@example.com/repo.git',
            consent: true,
            credentialPersistence: 'stored',
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: true,
            },
          }),
      );
      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        '`activation.declarationOwned` is not supported for credentialed Git install sources',
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('carries declarationOwned: false into the prepared versioned install', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-versioned-ext');
    await fsp.mkdir(source);
    const prepareInstall = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
      .mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'local-versioned-ext' },
      version: '2.0.0',
      versionKey: 'local:2.0.0:abc123',
      versionSlot: '2.0.0-abc123',
      generation: 9,
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(prepareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          initialActivation: {
            scope: 'workspace',
            workspacePath: h.secondary.workspaceCwd,
            versioned: true,
            declarationOwned: false,
          },
        }),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('attributes commit warnings to the target workspace for a versioned install', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-versioned-ext');
    await fsp.mkdir(source);
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'local-versioned-ext' },
      version: '2.0.0',
      versionKey: 'local:2.0.0:abc123',
      versionSlot: '2.0.0-abc123',
      generation: 9,
      warnings: [
        { code: 'extension_reload_failed', error: 'reload blew up in B' },
      ],
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(started.status).toBe(202);
      const operation = await pollOperation(h.app, started.body.operationId);
      expect(operation.status).toBe('succeeded_with_warnings');
      expect(operation.warnings).toHaveLength(1);
      expect(operation.warnings[0]).toMatchObject({
        workspaceId: h.secondary.workspaceId,
        workspaceCwd: h.secondary.workspaceCwd,
        code: 'extension_reload_failed',
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('installs a versioned extension through the target workspace only', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const loadSettings = vi.spyOn(settingsModule, 'loadSettings');
    const source = path.join(h.scratch, 'local-versioned-ext');
    await fsp.mkdir(source);
    const prepareInstall = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
      .mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'local-versioned-ext' },
      version: '2.0.0',
      versionKey: 'local:2.0.0:abc123',
      versionSlot: '2.0.0-abc123',
      generation: 9,
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: {
          status: 'installed',
          extensionId,
          name: 'local-versioned-ext',
          version: '2.0.0',
          versionKey: 'local:2.0.0:abc123',
          versionSlot: '2.0.0-abc123',
        },
      });
      expect(prepareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: h.secondary.workspaceCwd,
          initialActivation: {
            scope: 'workspace',
            workspacePath: h.secondary.workspaceCwd,
            versioned: true,
            declarationOwned: true,
          },
        }),
      );
      // The manager is rooted at the target workspace, so its settings (and
      // not the primary workspace's) drive locale, telemetry, and proxy.
      expect(loadSettings).toHaveBeenCalledWith(h.secondary.workspaceCwd, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: false,
        workspaceTrusted: true,
        consumeCorruptionEnvVars: false,
        preserveInvalidWorkspaceSettings: true,
      });
      // Only the target workspace runtime is refreshed; primary is untouched.
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(1);
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('fails a versioned install when the target workspace generation closes mid-prepare', async () => {
    const secondaryGuard = createWorkspaceGenerationGuard();
    const primaryGuard = createWorkspaceGenerationGuard();
    const h = await makeHarness({
      secondaryGenerationGuard: secondaryGuard,
      primaryGenerationGuard: primaryGuard,
    });
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-versioned-guarded');
    await fsp.mkdir(source);
    let enterPrepare!: () => void;
    let releasePrepare!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      enterPrepare = resolve;
    });
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockImplementation(async () => {
      enterPrepare();
      await prepareGate;
      return {} as never;
    });
    const commit = vi
      .spyOn(ExtensionManager.prototype, 'commitPreparedExtension')
      .mockResolvedValue({
        identity: { id: extensionId, name: 'local-versioned-guarded' },
        version: '2.0.0',
        versionKey: 'local:2.0.0:guarded',
        versionSlot: '2.0.0-guarded',
        generation: 9,
      } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(started.status).toBe(202);
      await prepareEntered;
      secondaryGuard.close();
      releasePrepare();
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({ status: 'failed' });
      expect(commit).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.broadcastExtensionsChanged,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.broadcastExtensionsChanged,
      ).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('rejects a versioned install at the store lock if its target has started draining', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-versioned-draining');
    await fsp.mkdir(source);
    const store = new ExtensionStore({
      extensionsDir: path.join(h.scratch, 'extensions'),
      versionsDir: path.join(h.scratch, 'versions'),
      storeDir: path.join(h.scratch, 'store'),
      enablementPath: path.join(h.scratch, 'extension-enablement.json'),
    });
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockImplementation(async () => {
      expect(h.registry.beginDrain(h.secondary)).toBe(true);
      await store.setWorkspaceActivation(
        { id: extensionId, name: 'demo' },
        h.secondary.workspaceCwd,
        'enabled',
      );
      throw new Error('The store should have rejected the stale generation');
    });
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'failed',
        code: 'workspace_generation_closed',
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('keeps a versioned install into a healthy target when the primary generation closes', async () => {
    const secondaryGuard = createWorkspaceGenerationGuard();
    const primaryGuard = createWorkspaceGenerationGuard();
    const h = await makeHarness({
      secondaryGenerationGuard: secondaryGuard,
      primaryGenerationGuard: primaryGuard,
    });
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-versioned-healthy-target');
    await fsp.mkdir(source);
    let enterPrepare!: () => void;
    let releasePrepare!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      enterPrepare = resolve;
    });
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockImplementation(async () => {
      enterPrepare();
      await prepareGate;
      return {} as never;
    });
    const commit = vi
      .spyOn(ExtensionManager.prototype, 'commitPreparedExtension')
      .mockResolvedValue({
        identity: { id: extensionId, name: 'local-versioned-healthy-target' },
        version: '2.0.0',
        versionKey: 'local:2.0.0:healthy',
        versionSlot: '2.0.0-healthy',
        generation: 9,
      } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
            },
          }),
      );
      expect(started.status).toBe(202);
      await prepareEntered;
      primaryGuard.close();
      releasePrepare();
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'installed', versionSlot: '2.0.0-healthy' },
      });
      expect(commit).toHaveBeenCalledTimes(1);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(1);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('still fails a legacy workspace install when the primary generation closes mid-prepare', async () => {
    const secondaryGuard = createWorkspaceGenerationGuard();
    const primaryGuard = createWorkspaceGenerationGuard();
    const h = await makeHarness({
      secondaryGenerationGuard: secondaryGuard,
      primaryGenerationGuard: primaryGuard,
    });
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-legacy-guarded');
    await fsp.mkdir(source);
    let enterPrepare!: () => void;
    let releasePrepare!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      enterPrepare = resolve;
    });
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockImplementation(async () => {
      enterPrepare();
      await prepareGate;
      return {} as never;
    });
    const commit = vi
      .spyOn(ExtensionManager.prototype, 'commitPreparedExtension')
      .mockResolvedValue({
        identity: { id: extensionId, name: 'local-legacy-guarded' },
        version: '2.0.0',
        versionKey: 'local:2.0.0:legacy',
        versionSlot: '2.0.0-legacy',
        generation: 9,
      } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
            },
          }),
      );
      expect(started.status).toBe(202);
      await prepareEntered;
      primaryGuard.close();
      releasePrepare();
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({ status: 'failed' });
      expect(commit).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('advertises versioned_workspace_extensions in GET /capabilities', async () => {
    const h = await makeHarness();
    try {
      const response = await auth(request(h.app).get('/capabilities'));
      expect(response.status).toBe(200);
      expect(response.body.features).toContain(
        'versioned_workspace_extensions',
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('validates sourceDigest, suppressGlobalFallback, and POST /extensions/prune inputs with 400', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      for (const badDigest of [
        '',
        '   ',
        123,
        'bad\ndigest',
        'a'.repeat(257),
      ]) {
        const res = await auth(
          request(h.app)
            .post('/extensions/install')
            .send({
              source: 'https://example.com/demo.zip',
              consent: true,
              sourceDigest: badDigest,
              activation: {
                scope: 'workspace',
                workspaceId: h.secondary.workspaceId,
                versioned: true,
              },
            }),
        );
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('`sourceDigest`');
      }

      const badBatchFlag = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo'],
            state: 'inherit',
            suppressGlobalFallback: 'yes',
          }),
      );
      expect(badBatchFlag.status).toBe(400);
      expect(badBatchFlag.body.error).toBe(
        '`suppressGlobalFallback` must be a boolean',
      );

      const batchFlagWithEnabled = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo'],
            state: 'enabled',
            suppressGlobalFallback: true,
          }),
      );
      expect(batchFlagWithEnabled.status).toBe(400);
      expect(batchFlagWithEnabled.body.error).toBe(
        '`suppressGlobalFallback` requires `state: "inherit"`',
      );

      const badDeleteQuery = await auth(
        request(h.app).delete(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation?suppressGlobalFallback=maybe`,
        ),
      );
      expect(badDeleteQuery.status).toBe(400);

      const mismatchDelete = await auth(
        request(h.app)
          .delete(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation?suppressGlobalFallback=true`,
          )
          .send({ suppressGlobalFallback: false }),
      );
      expect(mismatchDelete.status).toBe(400);

      for (const badBody of [
        { dryRun: 'true' },
        { missingWorkspaces: 1 },
        { pruneDisabled: 'no' },
      ]) {
        const res = await auth(
          request(h.app).post('/extensions/prune').send(badBody),
        );
        expect(res.status).toBe(400);
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('completes end-to-end versioned workspace HTTP flow: list metadata, sourceDigest, workspace-scoped batch, suppressGlobalFallback, and HTTP prune', async () => {
    const h = await makeHarness();
    const qwenHome = path.join(h.scratch, 'qwen-home');
    await fsp.mkdir(qwenHome, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const makeLocalSource = async (
        dirName: string,
        name: string,
        version: string,
      ) => {
        const dir = path.join(h.scratch, dirName);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, 'qwen-extension.json'),
          JSON.stringify({ name, version }),
        );
        return dir;
      };
      const globalSrc = await makeLocalSource('src-global', 'demo', '1.0.0');
      const v2Src = await makeLocalSource('src-v2', 'demo', '2.0.0');
      const v3Src = await makeLocalSource('src-v3', 'declared-ext', '1.0.0');

      // 1. Install legacy global plain extension `demo@1.0.0`.
      const installGlobal = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: globalSrc,
            consent: true,
            activation: { scope: 'user' },
          }),
      );
      expect(installGlobal.status).toBe(202);
      const globalOp = await pollOperation(
        h.app,
        installGlobal.body.operationId,
      );
      expect(globalOp.status).toBe('succeeded');

      // 2. Install versioned `demo@2.0.0` into primary and secondary with distinct sourceDigests.
      const installPrimary = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: v2Src,
            consent: true,
            sourceDigest: 'sha256:primary-archive',
            activation: {
              scope: 'workspace',
              workspaceId: h.primary.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(installPrimary.status).toBe(202);
      const primaryOp = await pollOperation(
        h.app,
        installPrimary.body.operationId,
      );
      expect(primaryOp.status).toBe('succeeded');
      expect(primaryOp.result).toMatchObject({
        status: 'installed',
        name: 'demo',
        version: '2.0.0',
        sourceDigest: 'sha256:primary-archive',
      });
      const v2Id: string = primaryOp.result.extensionId;
      const v2VersionKey: string = primaryOp.result.versionKey;
      const v2VersionSlot: string = primaryOp.result.versionSlot;
      expect(v2VersionKey).toMatch(/^content:demo:/);
      expect(v2VersionSlot).toMatch(/^2\.0\.0-/);

      const installSecondary = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: v2Src,
            consent: true,
            sourceDigest: 'sha256:secondary-archive',
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(installSecondary.status).toBe(202);
      const secondaryOp = await pollOperation(
        h.app,
        installSecondary.body.operationId,
      );
      expect(secondaryOp.status).toBe('succeeded');
      expect(secondaryOp.result.extensionId).toBe(v2Id);
      expect(secondaryOp.result.sourceDigest).toBe('sha256:secondary-archive');

      // 3. GET /workspaces/:workspace/extensions returns versionKey, versionSlot, and per-workspace sourceDigest.
      const listPrimary = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions`,
        ),
      );
      expect(listPrimary.status).toBe(200);
      expect(listPrimary.body.extensions).toContainEqual(
        expect.objectContaining({
          extensionId: v2Id,
          name: 'demo',
          version: '2.0.0',
          versionKey: v2VersionKey,
          versionSlot: v2VersionSlot,
          sourceDigest: 'sha256:primary-archive',
          effectiveActivation: 'enabled',
        }),
      );

      const listSecondary = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(listSecondary.status).toBe(200);
      expect(listSecondary.body.extensions).toContainEqual(
        expect.objectContaining({
          extensionId: v2Id,
          name: 'demo',
          version: '2.0.0',
          versionKey: v2VersionKey,
          versionSlot: v2VersionSlot,
          sourceDigest: 'sha256:secondary-archive',
          effectiveActivation: 'enabled',
        }),
      );

      // 4. PUT /workspaces/:workspace/extensions/activation is workspace-scoped:
      // an active turn-reader in primary does NOT block batch activation in secondary.
      const storeDir = path.join(qwenHome, 'extension-store');
      const releasePrimaryReader = await createExtensionTurnReader(
        storeDir,
        canonicalizeWorkspacePath(h.primary.workspaceCwd),
      );
      try {
        const batchDisableSecondary = await auth(
          request(h.app)
            .put(
              `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
            )
            .send({ extensionNames: ['demo'], state: 'disabled' }),
        );
        expect(batchDisableSecondary.status).toBe(202);
        const batchOp = await pollOperation(
          h.app,
          batchDisableSecondary.body.operationId,
        );
        expect(batchOp.status).toBe('succeeded');

        // Primary itself IS blocked by its own turn reader.
        const blockedPrimary = await auth(
          request(h.app)
            .put(
              `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions/activation`,
            )
            .send({ extensionNames: ['demo'], state: 'disabled' }),
        );
        expect(blockedPrimary.status).toBe(202);
        const blockedOp = await pollOperation(
          h.app,
          blockedPrimary.body.operationId,
        );
        expect(blockedOp).toMatchObject({
          status: 'failed',
          code: 'extension_store_in_use',
        });
      } finally {
        await releasePrimaryReader();
      }

      // 5. Unbind primary with suppressGlobalFallback=true -> does NOT revive global demo@1.0.0.
      const unbindPrimary = await auth(
        request(h.app).delete(
          `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions/${v2Id}/activation?suppressGlobalFallback=true`,
        ),
      );
      expect(unbindPrimary.status).toBe(202);
      expect(
        await pollOperation(h.app, unbindPrimary.body.operationId),
      ).toMatchObject({ status: 'succeeded', result: { status: 'disabled' } });

      const afterUnbindPrimary = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions`,
        ),
      );
      expect(afterUnbindPrimary.body.extensions).toContainEqual(
        expect.objectContaining({
          name: 'demo',
          version: '1.0.0',
          workspaceActivation: 'disabled',
          effectiveActivation: 'disabled',
        }),
      );

      // 6. Install a declaration-owned extension in secondary with sourceDigest so
      // GET /workspaces/:ws/extensions echoes sourceDigest and POST /extensions/prune protects it.
      const installDeclared = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: v3Src,
            consent: true,
            sourceDigest: 'sha256:declared-archive',
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: true,
            },
          }),
      );
      expect(installDeclared.status).toBe(202);
      const declaredOp = await pollOperation(
        h.app,
        installDeclared.body.operationId,
      );
      expect(declaredOp.status).toBe('succeeded');
      expect(declaredOp.result.sourceDigest).toBe('sha256:declared-archive');
      const declaredId: string = declaredOp.result.extensionId;

      const listWithDeclared = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(listWithDeclared.status).toBe(200);
      expect(listWithDeclared.body.extensions).toContainEqual(
        expect.objectContaining({
          extensionId: declaredId,
          name: 'declared-ext',
          sourceDigest: 'sha256:declared-archive',
          effectiveActivation: 'enabled',
        }),
      );

      // 7. POST /extensions/prune dryRun + pruneDisabled reclaims disabled-only demo@2.0.0
      // without reviving global demo@1.0.0 in secondary, and protects declared-ext.
      const dryRunPrune = await auth(
        request(h.app)
          .post('/extensions/prune')
          .send({ dryRun: true, pruneDisabled: true }),
      );
      expect(dryRunPrune.status).toBe(202);
      expect(
        await pollOperation(h.app, dryRunPrune.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          dryRun: true,
          removedWorkspaceRefs: 1,
          pruned: [
            {
              extensionId: v2Id,
              name: 'demo',
              versionSlot: v2VersionSlot,
            },
          ],
        },
      });

      const actualPrune = await auth(
        request(h.app).post('/extensions/prune').send({ pruneDisabled: true }),
      );
      expect(actualPrune.status).toBe(202);
      expect(
        await pollOperation(h.app, actualPrune.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          dryRun: false,
          removedWorkspaceRefs: 1,
          pruned: [
            {
              extensionId: v2Id,
              name: 'demo',
              versionSlot: v2VersionSlot,
            },
          ],
        },
      });

      // Secondary stays disabled on demo@1.0.0 (no global revival) and still has declared-ext active.
      const afterPruneSecondary = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(afterPruneSecondary.body.extensions).toContainEqual(
        expect.objectContaining({
          name: 'demo',
          version: '1.0.0',
          workspaceActivation: 'disabled',
          effectiveActivation: 'disabled',
        }),
      );
      expect(afterPruneSecondary.body.extensions).toContainEqual(
        expect.objectContaining({
          extensionId: declaredId,
          name: 'declared-ext',
          effectiveActivation: 'enabled',
        }),
      );

      // 8. Re-install versioned demo@2.0.0 into secondary, then batch-unbind with
      // state: 'inherit' + suppressGlobalFallback: true and prune without pruneDisabled.
      const reinstallSecondary = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: v2Src,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(reinstallSecondary.status).toBe(202);
      expect(
        await pollOperation(h.app, reinstallSecondary.body.operationId),
      ).toMatchObject({ status: 'succeeded' });

      const batchUnbind = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo'],
            state: 'inherit',
            suppressGlobalFallback: true,
          }),
      );
      expect(batchUnbind.status).toBe(202);
      expect(
        await pollOperation(h.app, batchUnbind.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'updated',
          updated: true,
          results: [
            {
              name: 'demo',
              workspaceActivation: 'disabled',
              effectiveActivation: 'disabled',
            },
          ],
        },
      });

      const plainPrune = await auth(
        request(h.app).post('/extensions/prune').send({}),
      );
      expect(plainPrune.status).toBe(202);
      expect(
        await pollOperation(h.app, plainPrune.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          dryRun: false,
          removedWorkspaceRefs: 0,
          pruned: [
            {
              extensionId: v2Id,
              name: 'demo',
              versionSlot: v2VersionSlot,
            },
          ],
        },
      });

      // 9. POST /extensions/prune with missingWorkspaces: true drops deleted workspace bindings.
      const ephemeralWs = path.join(h.scratch, 'ephemeral-ws');
      await fsp.mkdir(ephemeralWs, { recursive: true });
      const canonicalEphemeral = canonicalizeWorkspacePath(ephemeralWs);
      const ephemeralRuntime = makeRuntime(canonicalEphemeral, {
        primary: false,
        trusted: true,
        workspaceId: hashDaemonWorkspace(canonicalEphemeral),
      });
      h.registry.add(ephemeralRuntime);
      const installEphemeral = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: v2Src,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: ephemeralRuntime.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(installEphemeral.status).toBe(202);
      expect(
        await pollOperation(h.app, installEphemeral.body.operationId),
      ).toMatchObject({ status: 'succeeded' });

      await fsp.rm(ephemeralWs, { recursive: true, force: true });
      const pruneMissing = await auth(
        request(h.app)
          .post('/extensions/prune')
          .send({ missingWorkspaces: true }),
      );
      expect(pruneMissing.status).toBe(202);
      expect(
        await pollOperation(h.app, pruneMissing.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          dryRun: false,
          removedWorkspaceRefs: 1,
          pruned: [
            {
              extensionId: v2Id,
              name: 'demo',
              versionSlot: v2VersionSlot,
            },
          ],
        },
      });

      // 10. Body-only DELETE suppressGlobalFallback (no query param) works for
      // both declaration-owned and host-bound versioned extensions.
      const globalDeclaredSrc = await makeLocalSource(
        'src-global-declared',
        'declared-ext',
        '0.9.0',
      );
      const installGlobalDeclared = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: globalDeclaredSrc,
            consent: true,
            activation: { scope: 'user' },
          }),
      );
      expect(installGlobalDeclared.status).toBe(202);
      expect(
        await pollOperation(h.app, installGlobalDeclared.body.operationId),
      ).toMatchObject({ status: 'succeeded' });

      const unbindDeclaredViaBody = await auth(
        request(h.app)
          .delete(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${declaredId}/activation`,
          )
          .send({ suppressGlobalFallback: true }),
      );
      expect(unbindDeclaredViaBody.status).toBe(202);
      expect(
        await pollOperation(h.app, unbindDeclaredViaBody.body.operationId),
      ).toMatchObject({ status: 'succeeded', result: { status: 'disabled' } });

      const afterUnbindDeclared = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(afterUnbindDeclared.status).toBe(200);
      expect(afterUnbindDeclared.body.extensions).toContainEqual(
        expect.objectContaining({
          name: 'declared-ext',
          version: '0.9.0',
          workspaceActivation: 'disabled',
          effectiveActivation: 'disabled',
        }),
      );

      // 11. Discriminating test for cross-workspace declaration protection in
      // POST /extensions/prune: install a slot with declarationOwned: false,
      // disable it, and declare it in secondary's .qwen/extensions.json.
      // Because policy.declarationOwned is NOT set, only additionalProtectedIds
      // protects it from pruneDisabled; removing the manifest allows reclamation.
      const manifestProtectedSrc = await makeLocalSource(
        'src-manifest-protected',
        'manifest-protected',
        '1.0.0',
      );
      const installProtected = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: manifestProtectedSrc,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
              versioned: true,
              declarationOwned: false,
            },
          }),
      );
      expect(installProtected.status).toBe(202);
      const protectedOp = await pollOperation(
        h.app,
        installProtected.body.operationId,
      );
      expect(protectedOp.status).toBe('succeeded');
      const protectedId: string = protectedOp.result.extensionId;
      const protectedVersionKey: string = protectedOp.result.versionKey;
      const protectedVersionSlot: string = protectedOp.result.versionSlot;

      const disableProtected = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${protectedId}/activation`,
          )
          .send({ state: 'disabled' }),
      );
      expect(disableProtected.status).toBe(202);
      expect(
        await pollOperation(h.app, disableProtected.body.operationId),
      ).toMatchObject({ status: 'succeeded' });

      const secondaryManifestDir = path.join(h.secondary.workspaceCwd, '.qwen');
      const secondaryManifestPath = path.join(
        secondaryManifestDir,
        'extensions.json',
      );
      await fsp.mkdir(secondaryManifestDir, { recursive: true });
      await fsp.writeFile(
        secondaryManifestPath,
        JSON.stringify({
          version: 1,
          extensions: {
            'manifest-protected': {
              source: { type: 'local', source: manifestProtectedSrc },
              versionKey: protectedVersionKey,
              enabled: false,
            },
          },
        }),
      );

      const pruneWhileDeclared = await auth(
        request(h.app).post('/extensions/prune').send({ pruneDisabled: true }),
      );
      expect(pruneWhileDeclared.status).toBe(202);
      expect(
        await pollOperation(h.app, pruneWhileDeclared.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          pruned: [],
          removedWorkspaceRefs: 0,
        },
      });

      // Control run: once secondary's manifest no longer declares the slot,
      // POST /extensions/prune { pruneDisabled: true } reclaims it.
      await fsp.rm(secondaryManifestPath, { force: true });
      const pruneAfterManifestRemoved = await auth(
        request(h.app).post('/extensions/prune').send({ pruneDisabled: true }),
      );
      expect(pruneAfterManifestRemoved.status).toBe(202);
      expect(
        await pollOperation(h.app, pruneAfterManifestRemoved.body.operationId),
      ).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'pruned',
          dryRun: false,
          removedWorkspaceRefs: 1,
          pruned: [
            {
              extensionId: protectedId,
              name: 'manifest-protected',
              versionSlot: protectedVersionSlot,
            },
          ],
        },
      });
    } finally {
      vi.unstubAllEnvs();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});
