/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import {
  clearProjectMcpJsonCache,
  createMcpRegistration,
  gateDenyMessage,
  getProjectMcpJsonPath,
  getProjectMcpServerStatus,
  getProjectMcpWriteOptions,
  isRecord,
  loadProjectMcpJson,
  MCP_PROCESS_ENV,
  MCPServerStatus,
  mcpServerKeyId,
  runLogger,
  Storage,
  type McpManager,
  type McpServerGate,
  type McpServerKey,
  type McpServerRegistration,
  type PluginManagerFactory,
} from '@qwen-code/core';
import {
  canWriteScopedSettingsFile,
  type SettingsService,
} from '@qwen-code/resource';
import { checkProjectMcpConfig } from '../../../config/mcpServerValidation.js';
import { resolveProjectMcpServers } from '../../../config/projectMcpServers.js';
import { getBaseProcessEnvironment } from '../../../config/settings.js';
import { collectPluginMcpRegistrations } from '../../../mcp/framework.js';
import {
  defaultMcpAuthMethod,
  requireManager,
  type DaemonMcpContext,
} from './context.js';
import type { DaemonMcpServerDetail } from './daemonMcpService.js';
import { DaemonMcpError } from './errors.js';
import type { McpPoolDiff } from './poolSync.js';
import {
  connectError,
  discoveredCounts,
  transportOf,
  type McpInvalidEntry,
  type McpServerList,
  type McpServerSummary,
  type ResolvedMcpServer,
} from './queries.js';
import { pluginMcpServerId, projectMcpServerId, type ProjectMcpSource } from './serverIds.js';
import {
  canonicalJson,
  mcpConfigVersion,
  requireReadable,
} from './userSettings.js';

interface ProjectEntry {
  readonly source: ProjectMcpSource | 'plugin';
  readonly configPath?: string;
  readonly raw: Record<string, unknown>;
  readonly registration: McpServerRegistration;
  readonly rejected: boolean;
  readonly shadowedBy?: ProjectMcpSource;
  readonly order: number;
}

interface ProjectView {
  readonly directory: string;
  readonly configPath: string;
  readonly configVersion: string;
  readonly writable: Readonly<Record<ProjectMcpSource, boolean>>;
  readonly entries: readonly ProjectEntry[];
  readonly invalidEntries: readonly McpInvalidEntry[];
  readonly allowList: readonly string[];
  readonly excludeList: readonly string[];
}

interface LoadedProject {
  readonly owner: string;
  readonly manager: McpManager;
  view: ProjectView;
  readonly stop: AbortController;
  readonly connecting: Map<string, AbortController>;
  generation: number;
  work: Promise<void>;
  registrations: readonly McpServerRegistration[];
  activeIds: ReadonlyMap<string, string>;
}

interface ProjectServerTarget {
  readonly projectDirectory: string;
  readonly configKey: string;
  readonly plugin?: ProjectEntry;
}

/** Holds one pool owner per loaded project until daemon shutdown. */
export class ProjectPoolSync {
  private readonly projects = new Map<string, LoadedProject>();
  private readonly serverIndex = new Map<string, ProjectServerTarget>();
  private policy?: { gate: McpServerGate; ready: Promise<McpServerGate> };
  private readyGate?: McpServerGate;
  private disposed = false;

  constructor(
    private readonly context: Pick<
      DaemonMcpContext,
      'getMcpManager' | 'authMethodOf' | 'hasCredentials'
    >,
    private readonly getSettingsService: () => SettingsService,
    private readonly onRegistrationRemoved?: (key: McpServerKey) => void,
    private readonly onStatus?: (serverId: string) => void,
    private readonly pluginManagerFactory?: PluginManagerFactory,
  ) {}

  async load(inputs: readonly string[]) {
    this.assertActive();
    const manager = requireManager(this.context);
    const seen = new Set<string>();
    const results = [];
    for (const input of inputs) {
      if (seen.has(input)) continue;
      let directory = input;
      try {
        directory = projectDirectory(input);
        if (seen.has(directory)) continue;
        results.push(await this.loadDirectory(directory, manager));
      } catch (error) {
        if (
          !(error instanceof DaemonMcpError) ||
          (error.code !== 'INVALID_DIRECTORY' && error.code !== 'SETTINGS_UNREADABLE')
        ) {
          throw error;
        }
        results.push({ projectDirectory: directory, error });
      }
      seen.add(directory);
    }
    return results;
  }

  private async loadDirectory(directory: string, manager: McpManager) {
    const view = await this.readProject(directory, manager);
    this.assertActive();
    const existing = this.projects.get(directory);
    if (existing) {
      existing.view = view;
      this.schedule(existing);
    } else {
      const project: LoadedProject = {
        owner: `daemon-mcp-project:${randomUUID()}`,
        manager,
        view,
        stop: new AbortController(),
        connecting: new Map(),
        generation: 0,
        work: Promise.resolve(),
        registrations: [],
        activeIds: new Map(),
      };
      this.projects.set(directory, project);
      this.schedule(project);
    }
    return {
      projectDirectory: directory,
      configVersion: view.configVersion,
      alreadyLoaded: existing !== undefined,
      sync: 'background' as const,
    };
  }

  async list(inputs: readonly string[]): Promise<McpServerList> {
    this.assertActive();
    const manager = requireManager(this.context);
    const directories = [...new Set(inputs.map(projectDirectory))];
    const views = await Promise.all(
      directories.map((directory) => this.readProject(directory, manager)),
    );
    const gate = await this.getGate(manager);
    const single = views.length === 1 ? views[0] : undefined;
    return {
      ...(single && {
        configPath: single.configPath,
        configVersion: single.configVersion,
      }),
      configs: views.map(({ directory, configPath, configVersion }) => ({
        projectDirectory: directory,
        configPath,
        configVersion,
      })),
      invalidEntries: views.flatMap((view) => view.invalidEntries),
      servers: await Promise.all(
        views.flatMap((view) =>
          view.entries.map(
            async (entry) =>
              (await this.describe(view, entry, manager, gate)).server,
          ),
        ),
      ),
    };
  }

  async get(
    serverId: string,
  ): Promise<DaemonMcpServerDetail & { server: McpServerSummary }> {
    this.assertActive();
    const target = this.serverIndex.get(serverId);
    if (!target)
      throw new DaemonMcpError('NOT_FOUND', 'Project MCP server not found.');
    const manager = requireManager(this.context);
    const view = await this.readProject(projectDirectory(target.projectDirectory), manager);
    const entry = view.entries.find(
      (candidate) => entryId(view, candidate) === serverId,
    );
    if (!entry)
      throw new DaemonMcpError('NOT_FOUND', 'Project MCP server not found.');
    const { server, client } = await this.describe(
      view,
      entry,
      manager,
      await this.getGate(manager),
    );
    const info = client?.isConnected() ? client.getServerInfo() : undefined;
    return {
      serverId,
      server,
      info: info
        ? {
            source: info.source,
            capabilities: info.capabilities,
            raw: info.raw,
          }
        : null,
      tools:
        client?.isConnected() && !client.getToolDiscoveryError()
          ? client.getDiscoveredTools()
          : [],
    };
  }

  async prepareOperation(serverId: string): Promise<void> {
    this.assertActive();
    const manager = this.context.getMcpManager();
    if (!manager) return;
    await this.getGate(manager);
    const target = this.serverIndex.get(serverId);
    if (target?.plugin) {
      // Re-resolve plugin ownership and configuration before acting on an ID.
      await this.readProject(projectDirectory(target.projectDirectory), manager);
    }
  }

  readForEdit(input: string) {
    this.assertActive();
    const directory = projectDirectory(input);
    const manager = requireManager(this.context);
    const view = this.read(directory, manager);
    // A key-only set_enabled can request the resulting detail before any list.
    for (const entry of view.entries) this.indexEntry(directory, entry);
    return {
      ...view,
      configIssues: (key: string, input: unknown) =>
        checkProjectMcpConfig(key, input, manager).issues,
      isPlugin: (id: string) => {
        const target = this.serverIndex.get(id);
        return target?.projectDirectory === directory && !!target.plugin;
      },
      // Recheck all three sources after acquiring the target file's lock.
      reread: () => this.readFiles(directory),
    };
  }

  async refreshProject(directory: string): Promise<void> {
    const manager = requireManager(this.context);
    const view = await this.readProject(directory, manager);
    const project = this.projects.get(directory);
    if (project) {
      project.view = view;
      this.schedule(project);
    }
  }

  serverId(key: McpServerKey): string | undefined {
    const id = mcpServerKeyId(key);
    for (const project of this.projects.values()) {
      const serverId = project.activeIds.get(id);
      if (
        serverId &&
        project.view.entries.some(
          (entry) =>
            !entry.shadowedBy &&
            entry.registration.config.disabled !== true &&
            mcpServerKeyId(entry.registration.key) === id &&
            entryId(project.view, entry) === serverId,
        )
      )
        return serverId;
    }
    return undefined;
  }

  async prepareReload(serverIds?: readonly string[]): Promise<{
    diff: McpPoolDiff;
    applying: Promise<void>;
    targets: ReadonlyMap<string, readonly string[]>;
  }> {
    this.assertActive();
    const selected = new Map<string, Map<string, string>>();
    for (const id of serverIds ?? []) {
      const target = this.serverIndex.get(id) ?? this.registeredTarget(id);
      if (!target)
        throw new DaemonMcpError(
          'NOT_FOUND',
          `Project MCP server "${id}" not found.`,
        );
      const entries =
        selected.get(target.projectDirectory) ?? new Map<string, string>();
      entries.set(id, target.configKey);
      selected.set(target.projectDirectory, entries);
    }
    const diff: McpPoolDiff = {
      added: [],
      removed: [],
      changed: [],
      unchanged: [],
    };
    const targets = new Map<string, readonly string[]>();
    const tasks: Array<Promise<void>> = [];
    const directories = [
      ...(serverIds === undefined ? this.projects.keys() : selected.keys()),
    ];
    const prepared = await Promise.all(directories.map(async (directory) => ({
      project: this.projects.get(directory),
      view: await this.readProject(directory, requireManager(this.context)),
      selected: selected.get(directory),
    })));
    for (const { project, view, selected } of prepared) {
      const before = entryMap(project?.view);
      const after = entryMap(view);
      const ids =
        selected?.keys() ?? new Set([...before.keys(), ...after.keys()]);
      for (const id of ids) {
        const previous = before.get(id);
        const next = after.get(id);
        if (!next) diff.removed.push(id);
        else if (!previous && project) diff.added.push(id);
        else if (previous && entryChanged(previous, next))
          diff.changed.push(id);
        else diff.unchanged.push(id);
      }
      const names = selected && new Set(selected.values());
      if (names) targets.set(view.directory, [...names]);
      if (!project) continue;
      if (names && selected) {
        // File declarations shadow each other by name. Plugins are independent
        // even when a file or another plugin declares the same server name.
        const fileNames = new Set(
          [...selected].filter(([id]) =>
            (before.get(id) ?? after.get(id))?.source !== 'plugin',
          ).map(([, name]) => name),
        );
        const matches = (id: string, entry: ProjectEntry) =>
          entry.source === 'plugin' ? selected.has(id) : fileNames.has(entry.registration.key.name);
        // Replacing an existing Map value keeps its position. Stdio dedup
        // depends on the first eligible declaration, even on a targeted reload.
        const positions = new Map<string, number>();
        for (const [id, entry] of before) {
          if (entry.source !== 'plugin') positions.set(entry.registration.key.name, entry.order);
          if (matches(id, entry) && !after.has(id)) {
            before.delete(id);
          }
        }
        for (const [id, entry] of after) {
          if (!matches(id, entry)) continue;
          const order = entry.source === 'plugin' ? undefined : positions.get(entry.registration.key.name);
          before.set(id, order === undefined ? entry : { ...entry, order });
        }
        project.view = { ...view, entries: [...before.values()] };
      } else {
        project.view = view;
      }
      this.schedule(project, new Set(selected?.keys() ?? after.keys()));
      tasks.push(project.work);
    }
    return { diff, targets, applying: Promise.all(tasks).then(() => {}) };
  }

  private registeredTarget(serverId: string): ProjectServerTarget | undefined {
    for (const { view } of this.projects.values()) {
      const entry = view.entries.find(
        (candidate) => entryId(view, candidate) === serverId,
      );
      if (entry)
        return {
          projectDirectory: view.directory,
          configKey: entry.registration.key.name,
          ...(entry.source === 'plugin' && { plugin: entry }),
        };
    }
    return undefined;
  }

  resolve(
    serverId: string,
    options: {
      readonly allowDisabled?: boolean;
      readonly allowShadowed?: boolean;
    } = {},
  ): ResolvedMcpServer {
    this.assertActive();
    const target = this.serverIndex.get(serverId);
    if (!target)
      throw new DaemonMcpError('NOT_FOUND', 'Project MCP server not found.');
    const manager = requireManager(this.context);
    const directory = projectDirectory(target.projectDirectory);
    const view = this.read(directory, manager);
    const findEntry = (candidateView: typeof view) => {
      if (target.plugin) {
        const plugin = this.serverIndex.get(serverId)?.plugin;
        const id = plugin?.registration.config.plugin?.id;
        return id && candidateView.settings.merged.enabledPlugins?.[id] === true
          ? plugin
          : undefined;
      }
      return candidateView.entries.find(
        (candidate) => entryId(candidateView, candidate) === serverId,
      );
    };
    const entry = findEntry(view);
    if (!entry)
      throw new DaemonMcpError('NOT_FOUND', 'Project MCP server not found.');
    if (entry.shadowedBy && !options.allowShadowed) {
      throw new DaemonMcpError(
        'NOT_CONNECTED',
        `MCP server "${target.configKey}" is shadowed by ${entry.shadowedBy}.`,
      );
    }
    const configEnabled = entry.registration.config.disabled !== true;
    if (!configEnabled && !options.allowDisabled) {
      throw new DaemonMcpError(
        'DISABLED',
        `MCP server "${target.configKey}" is disabled.`,
      );
    }
    const denialOf = (candidateView: ProjectView, candidate: ProjectEntry) => {
      if (candidate.shadowedBy) return undefined;
      if (this.readyGate) return denyReason(candidateView, candidate, this.readyGate);
      return candidate.rejected
        ? 'This project MCP server was explicitly rejected.'
        : undefined;
    };
    const denied = denialOf(view, entry);
    if (denied !== undefined && !options.allowDisabled) {
      throw new DaemonMcpError('NOT_WRITABLE', denied);
    }
    const enabled = configEnabled && !entry.shadowedBy && denied === undefined;
    const expectedKeyId = mcpServerKeyId(entry.registration.key);
    return {
      key: entry.registration.key,
      flowKey: serverId,
      name: target.configKey,
      source: entry.source,
      config: entry.registration.config,
      enabled,
      assertCurrent: () => {
        if (this.disposed) {
          throw new DaemonMcpError(
            'INVALID_CONFIG',
            'Project MCP server configuration changed during authorization.',
          );
        }
        const latest = this.read(directory, manager);
        const latestEntry = findEntry(latest);
        if (
          !latestEntry ||
          latestEntry.shadowedBy ||
          latestEntry.registration.config.disabled === true ||
          denialOf(latest, latestEntry) !== undefined ||
          mcpServerKeyId(latestEntry.registration.key) !== expectedKeyId
        ) {
          throw new DaemonMcpError(
            'INVALID_CONFIG',
            'Project MCP server configuration changed during authorization.',
          );
        }
      },
      stillExists: () => {
        if (this.disposed) return false;
        try {
          const latest = this.read(directory, manager);
          const latestEntry = findEntry(latest);
          return (
            latestEntry !== undefined &&
            !latestEntry.shadowedBy &&
            mcpServerKeyId(latestEntry.registration.key) === expectedKeyId
          );
        } catch (error) {
          // Unreadable/transient read failure counts as present so a freshly saved token is never dropped.
          return !(error instanceof DaemonMcpError && error.code === 'INVALID_DIRECTORY');
        }
      },
      reconnect: async () => {
        const loaded = this.projects.get(directory);
        if (loaded) await loaded.work;
        if (manager.getClient(entry.registration.key)) {
          await manager.reconnect(entry.registration.key, false);
        }
      },
      describe: async () => {
        const latest = this.read(directory, manager);
        const latestEntry = findEntry(latest) ?? entry;
        return (
          await this.describe(
            latest,
            latestEntry,
            manager,
            await this.getGate(manager),
          )
        ).server;
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.policy?.gate.stop?.();
    this.readyGate = undefined;
    this.serverIndex.clear();
    const projects = [...this.projects.values()];
    this.projects.clear();
    await Promise.all(
      projects.map(async ({ stop, manager, owner, work }) => {
        stop.abort();
        await Promise.all([manager.unregisterSession(owner), work]);
      }),
    );
  }

  private assertActive(): void {
    if (this.disposed)
      throw new DaemonMcpError(
        'MCP_UNAVAILABLE',
        'MCP management has stopped.',
      );
  }

  private getGate(manager: McpManager): Promise<McpServerGate> {
    if (!this.policy) {
      const gate = manager.createManagementGate();
      const ready = Promise.resolve()
        .then(async () => {
          await gate.initialize?.();
          if (!this.disposed) {
            this.readyGate = gate;
            gate.start?.(() => {
              for (const project of this.projects.values())
                this.schedule(project);
            });
          }
          return gate;
        })
        .catch((error: unknown) => {
          if (this.policy?.gate === gate) this.policy = undefined;
          gate.stop?.();
          throw error;
        });
      this.policy = { gate, ready };
    }
    return this.policy.ready;
  }

  private schedule(
    project: LoadedProject,
    reconnectIds?: ReadonlySet<string>,
  ): void {
    project.generation += 1;
    if (this.readyGate && project.connecting.size > 0) {
      const wanted = eligibleEntries(project.view, this.readyGate);
      for (const [id, controller] of project.connecting) {
        if (!wanted.has(id)) controller.abort();
      }
    }
    project.work = project.work
      .then(async () => {
        const { manager, owner, stop, connecting } = project;
        if (stop.signal.aborted) return;
        const gate = await this.getGate(manager);
        if (stop.signal.aborted) return;
        const { view, generation, activeIds: previous } = project;
        const eligible = eligibleEntries(view, gate);
        const registrations = manager.filterDuplicateStdioMcpServers(
          [...eligible.values()].map((entry) => entry.registration),
        );
        const activeIds = new Map(
          registrations.map((registration) => {
            const id = mcpServerKeyId(registration.key);
            return [id, entryId(view, eligible.get(id)!)] as const;
          }),
        );
        project.activeIds = activeIds;
        const removed = project.registrations.filter(
          (r) => !activeIds.has(mcpServerKeyId(r.key)),
        );
        if (removed.length) {
          for (const registration of removed) {
            this.onRegistrationRemoved?.(registration.key);
          }
          await manager.unregisterMcpServers(
            owner,
            removed.map((r) => r.key),
          );
        }
        for (const [id, serverId] of previous) {
          if (activeIds.get(id) !== serverId) this.onStatus?.(serverId);
        }
        project.registrations = project.registrations.filter((r) =>
          activeIds.has(mcpServerKeyId(r.key)),
        );
        if (stop.signal.aborted || project.generation !== generation) return;
        const registeredIds = new Set(
          project.registrations.map((r) => mcpServerKeyId(r.key)),
        );
        const added = registrations.filter(
          (r) => !registeredIds.has(mcpServerKeyId(r.key)),
        );
        const canceled = await Promise.all(
          added.map(async (registration) => {
            const id = mcpServerKeyId(registration.key);
            const controller = new AbortController();
            connecting.set(id, controller);
            try {
              await manager.registerMcpServers(owner, [registration], false, {
                signal: AbortSignal.any([stop.signal, controller.signal]),
              });
              return controller.signal.aborted ? registration : undefined;
            } finally {
              connecting.delete(id);
            }
          }),
        );
        if (stop.signal.aborted) return;
        const revoked = canceled.filter((entry) => entry !== undefined);
        if (revoked.length) {
          for (const entry of revoked) this.onRegistrationRemoved?.(entry.key);
          await manager.unregisterMcpServers(
            owner,
            revoked.map((entry) => entry.key),
          );
        }
        const revokedIds = new Set(
          revoked.map((entry) => mcpServerKeyId(entry.key)),
        );
        project.registrations = registrations.filter(
          (entry) => !revokedIds.has(mcpServerKeyId(entry.key)),
        );
        if (stop.signal.aborted || project.generation !== generation) return;
        for (const [id, serverId] of activeIds) {
          if (previous.has(id) && previous.get(id) !== serverId) {
            this.onStatus?.(serverId);
          }
        }
        if (reconnectIds) {
          await Promise.all(
            registrations
              .filter((registration) => {
                const id = mcpServerKeyId(registration.key);
                return (
                  registeredIds.has(id) && reconnectIds.has(activeIds.get(id)!)
                );
              })
              .map((registration) =>
                manager.reconnect(registration.key, false),
              ),
          );
        }
      })
      .catch((error: unknown) => {
        runLogger.warn(
          '[daemon-mcp] project MCP synchronization failed',
          error,
        );
      });
  }

  private async describe(
    view: ProjectView,
    entry: ProjectEntry,
    manager: McpManager,
    gate: McpServerGate,
  ) {
    const { key, config } = entry.registration;
    const enabled = config.disabled !== true;
    const denied = entry.shadowedBy ? undefined : denyReason(view, entry, gate);
    const client =
      enabled && !entry.shadowedBy && denied === undefined
        ? manager.getClient(key, entry.registration)
        : undefined;
    const status = entry.shadowedBy
      ? MCPServerStatus.DISCONNECTED
      : !enabled
        ? MCPServerStatus.DISABLED
        : denied !== undefined
          ? MCPServerStatus.BLOCKED
          : (client?.getStatus() ?? MCPServerStatus.DISCONNECTED);
    const server: McpServerSummary = {
      serverId: entryId(view, entry),
      configKey: key.name,
      source: entry.source,
      projectDirectory: view.directory,
      ...(entry.source === 'plugin'
        ? { pluginId: config.plugin!.id, pluginName: config.plugin!.name }
        : { configPath: entry.configPath }),
      ...(entry.shadowedBy
        ? { shadowed: true, shadowedBy: entry.shadowedBy }
        : {}),
      writable: entry.source !== 'plugin' && view.writable[entry.source],
      transport: transportOf(config),
      authMethod:
        this.context.authMethodOf?.(config) ?? defaultMcpAuthMethod(config),
      config: structuredClone(entry.raw),
      enabled,
      status,
      ...(denied !== undefined && enabled
        ? { error: denied }
        : connectError(client, status)),
      ...discoveredCounts(client, status),
      hasCredentials:
        !entry.shadowedBy &&
        (await this.context.hasCredentials(key.name, config)),
    };
    return { server, client };
  }

  private readFiles(directory: string) {
    const service = this.getSettingsService();
    const storage = new Storage(directory);
    const configPath = storage.getWorkspaceSettingsPath();
    const localPath = storage.getWorkspaceLocalSettingsPath();
    const mcpPath = getProjectMcpJsonPath(directory);
    const userSettings = service.peekUserSettingsSource();
    const userSettingsPath = userSettings?.path ?? Storage.getGlobalSettingsPath();
    const userPath = realpathOrSelf(userSettingsPath);
    const resolvedUserPath = join(
      realpathOrSelf(dirname(userPath)),
      basename(userPath),
    );
    if (
      [configPath, localPath, mcpPath].some(
        (file) =>
          join(realpathOrSelf(dirname(file)), basename(file)) ===
          resolvedUserPath,
      )
    ) {
      throw invalidDirectory();
    }
    const sources = service.getProjectSettingsSources(configPath, localPath);
    sources.project.invalidate();
    sources.local.invalidate();
    userSettings?.invalidate();
    // The SDK host has already confirmed workspace trust. Reading never injects .env,
    // triggers migration writes, or leaks session-injected .env vars across projects.
    const settings = requireReadable(
      service.resolve({
        projectPath: directory,
        headless: true,
        loadEnvironment: false,
        runOnResolved: false,
        environment: getBaseProcessEnvironment(),
      }),
    );
    if (!settings.project.path) throw invalidDirectory();
    if (settings.project.loadRejected || settings.local.loadRejected) {
      throw new DaemonMcpError(
        'SETTINGS_UNREADABLE',
        'Project settings could not be read.',
      );
    }
    clearProjectMcpJsonCache(directory);
    const paths = {
      project: configPath,
      'project-file': mcpPath,
      local: localPath,
    };
    const safeTarget = (file: string) =>
      canWriteScopedSettingsFile(
        file,
        getProjectMcpWriteOptions(directory, file, userSettingsPath),
      );
    const raw = {
      project: rawServers(settings.project.originalSettings.mcpServers),
      'project-file': loadProjectMcpJson(directory),
      local: rawServers(settings.local.originalSettings.mcpServers),
    };
    const writable = {
      project:
        !settings.project.readOnly &&
        settings.project.path === configPath &&
        safeTarget(configPath),
      'project-file': safeTarget(mcpPath),
      local:
        !settings.local.readOnly &&
        settings.local.path === localPath &&
        safeTarget(localPath),
    };
    return { paths, raw, writable, settings };
  }

  private read(directory: string, manager: McpManager) {
    const { paths, raw, writable, settings } = this.readFiles(directory);
    const { entries: declarations, servers, invalid } = resolveProjectMcpServers(
      settings,
      raw['project-file'],
      {}, // Prewarm uses only the host environment.
      manager,
      raw,
    );
    // Overriding a name changes its config, not its position in the session map.
    const positions = new Map(Object.keys(servers).map((name, index) => [name, index]));
    const entries = declarations.map(({ name, source, config, raw, shadowedBy }) => ({
      order: positions.get(name)!,
      source,
      configPath: paths[source],
      raw,
      shadowedBy,
      registration: createMcpRegistration(name, config, { cwd: directory }),
      rejected: getProjectMcpServerStatus(name, settings.merged.mcp) === 'rejected',
    }));
    const invalidEntries: McpInvalidEntry[] = invalid.map(({ name, source, raw, issues }) => ({
      configKey: name,
      projectDirectory: directory,
      message: `Invalid MCP server configuration in ${paths[source]}.`,
      ...(isRecord(raw) ? { config: structuredClone(raw) } : {}),
      issues,
    }));
    return {
      settings,
      directory,
      paths,
      raw,
      writable,
      configPath: paths.project,
      configVersion: mcpConfigVersion(raw),
      entries,
      invalidEntries,
      allowList: settings.merged.mcp?.allowed ?? [],
      excludeList: settings.merged.mcp?.excluded ?? [],
    };
  }

  private async readProject(directory: string, manager: McpManager): Promise<ProjectView> {
    const { settings, ...view } = this.read(directory, manager);
    const entries: ProjectEntry[] = [...view.entries];
    if (Object.values(settings.merged.enabledPlugins ?? {}).includes(true)) {
      const registrations = await collectPluginMcpRegistrations(settings, {
        projectDirectory: directory,
        factory: this.pluginManagerFactory,
      });
      this.assertActive();
      for (const registration of registrations) {
        const name = registration.key.name;
        if (name.startsWith('enterprise_')) continue;
        entries.push({
          source: 'plugin',
          order: entries.length,
          raw: {},
          registration: {
            ...registration,
            config: { ...registration.config, [MCP_PROCESS_ENV]: getBaseProcessEnvironment },
          },
          rejected: getProjectMcpServerStatus(name, settings.merged.mcp) === 'rejected',
        });
      }
    }
    for (const [id, indexed] of this.serverIndex) {
      if (indexed.projectDirectory === directory) this.serverIndex.delete(id);
    }
    for (const entry of entries) this.indexEntry(directory, entry);
    return { ...view, entries };
  }

  private indexEntry(directory: string, entry: ProjectEntry): void {
    this.serverIndex.set(entryId({ directory }, entry), {
      projectDirectory: directory,
      configKey: entry.registration.key.name,
      ...(entry.source === 'plugin' && { plugin: entry }),
    });
  }
}

function entryId(
  view: Pick<ProjectView, 'directory'>,
  entry: ProjectEntry,
): string {
  const { key, config } = entry.registration;
  const name = entry.source === 'plugin'
    ? pluginMcpServerId(config.plugin!.id, key.name)
    : key.name;
  return projectMcpServerId(entry.source, view.directory, name);
}

function entryMap(
  view: ProjectView | undefined,
): Map<string, ProjectEntry> {
  return new Map(view?.entries.map((entry) => [entryId(view, entry), entry]));
}

function entryChanged(before: ProjectEntry, after: ProjectEntry): boolean {
  return (
    before.shadowedBy !== after.shadowedBy ||
    before.rejected !== after.rejected ||
    mcpServerKeyId(before.registration.key) !==
      mcpServerKeyId(after.registration.key) ||
    canonicalJson(before.raw) !== canonicalJson(after.raw)
  );
}

function eligibleEntries(
  view: ProjectView,
  gate: McpServerGate,
): ReadonlyMap<string, ProjectEntry> {
  return new Map(
    view.entries
      .filter(
        (entry) =>
          !entry.shadowedBy &&
          entry.registration.config.disabled !== true &&
          denyReason(view, entry, gate) === undefined,
      )
      .sort((a, b) => a.order - b.order)
      .map((entry) => [mcpServerKeyId(entry.registration.key), entry]),
  );
}

function denyReason(
  view: ProjectView,
  entry: ProjectEntry,
  gate: McpServerGate,
): string | undefined {
  if (entry.rejected) return 'This project MCP server was explicitly rejected.';
  const decision = gate.evaluate({
    serverName: entry.registration.key.name,
    config: entry.registration.config,
    allowList: view.allowList,
    excludeList: view.excludeList,
  });
  return decision.allowed ? undefined : gateDenyMessage(decision);
}

function rawServers(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function invalidDirectory(): DaemonMcpError {
  return new DaemonMcpError(
    'INVALID_DIRECTORY',
    'An existing absolute project directory outside the user settings scope is required.',
  );
}

function projectDirectory(input: string): string {
  if (!isAbsolute(input)) throw invalidDirectory();
  try {
    const path = realpathSync(input);
    if (path !== realpathOrSelf(homedir()) && statSync(path).isDirectory())
      return path;
  } catch {
    // Invalid and unreadable paths have the same wire error.
  }
  throw invalidDirectory();
}
