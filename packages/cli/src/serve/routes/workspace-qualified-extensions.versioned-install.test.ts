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
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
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
import * as settingsModule from '../../config/settings.js';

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
  for (let i = 0; i < 100; i++) {
    const response = await auth(
      request(app).get(
        `${operationBasePath}/${encodeURIComponent(operationId)}`,
      ),
    );
    if (
      response.status === 200 &&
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
});
