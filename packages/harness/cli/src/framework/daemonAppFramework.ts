/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { processMcpSelection } from '../config/mcpSelection.js';
import { AsyncInitializer } from './asyncInitializer.js';
import { AppFramework, type FrameworkInitInput } from './appFramework.js';
import { ResourceService, type SettingsService } from '@qwen-code/resource';
import {
  EnvConfigService,
  DefaultI18nService,
  installI18nService,
  initializeI18nService,
  resetI18nService,
  getI18nService as installedI18nService,
  type I18nService,
  ModelTransportManager,
  CustomProviderManager,
  Storage,
  installConfigService,
  initializeConfigService,
  stopConfigService,
  getConfigService as installedConfigService,
  raceWithAbortSignal,
  PermissionManager,
  type ConfigParameters,
  type ConfigService,
  type ModelProvider,
  type ModelTransport,
  type McpManager,
  type McpServerRegistration,
  type QueryEventRuntime,
  createQueryEventBus,
  ProxyInstance,
} from '@qwen-code/core';
import { getSettingsResolveOptions } from '../config/settings.js';
import { AppPluginRegistry } from '../app-plugins/registry.js';
import type { AppPlugin } from '../app-plugins/types.js';
import { QwenInstallationPlugin } from '../installation/plugin.js';
import { AuthPlugin } from '../auth/authPlugin.js';
import {
  createDefaultFrameworkMcpManager,
  createMcpManagerSettings,
  collectDaemonUserMcpRegistrations,
  collectUserMcpRegistrations,
} from '../mcp/framework.js';
import {
  createPublicTransports,
  createPublicProviders,
  disposeInOrder,
  initializeResources,
  initializePlugins,
  initializeMcp,
} from './resourceInitialization.js';
import { ThreadManager } from '../thread-manager/threadManager.js';
import { SdkServer, type SdkServerParams } from '../sdk/sdkServer.js';

export class DaemonAppFramework extends AppFramework {
  readonly mode = 'daemon' as const;
  resources?: AsyncInitializer<ResourceService>;
  configService?: AsyncInitializer<ConfigService>;
  i18nService?: AsyncInitializer<I18nService>;
  mcpManager?: AsyncInitializer<McpManager>;
  modelTransportManager?: AsyncInitializer<ModelTransportManager>;
  customProviderManager?: AsyncInitializer<CustomProviderManager>;
  proxyInstance?: AsyncInitializer<ProxyInstance>;
  appPlugins?: AsyncInitializer<AppPluginRegistry>;
  permissionManager?: AsyncInitializer<PermissionManager>;
  queryEventRuntime?: AsyncInitializer<QueryEventRuntime>;
  threadManager?: AsyncInitializer<ThreadManager>;
  private initialization?: Promise<void>;
  private disposal?: Promise<void>;
  protected disposed = false;
  constructor(
    readonly signal: AbortSignal,
    readonly settingsService: SettingsService,
    readonly input: FrameworkInitInput,
  ) {
    super();
  }

  init(): Promise<void> {
    this.assertStarting();
    this.initialization ??= super.initializeRuntime(
      this.signal,
      this.input,
      () => this.initialize(),
    );
    void this.initialization.catch(() => {});
    return this.initialization;
  }
  private async initialize(): Promise<void> {
    this.assertStarting();
    await this.prepareResources();
    this.assertStarting();
    await this.prepareI18nService();
    this.assertStarting();
    this.startPlugins();
    this.permissionManager ??= new AsyncInitializer({
      create: () => new PermissionManager(this.settingsService),
      init: (manager) => manager.initialize(),
      dispose: (manager) => manager.dispose(),
    });
    const permissionManager = await this.permissionManager.whenReady();
    this.queryEventRuntime ??= new AsyncInitializer({
      create: () => createQueryEventBus(),
      dispose: (runtime) => runtime.dispose(),
    });
    void this.appPlugins
      ?.whenReady()
      .then(() => {
        for (const [
          toolName,
          checker,
        ] of this.appPlugins!.get().getToolCheckers()) {
          permissionManager.registerChecker(toolName, checker);
        }
      })
      .catch(() => {});
    this.startConfigService();
    this.startMcp();
    this.threadManager ??= new AsyncInitializer({
      // 只取已创建（未初始化）的插件/MCP 句柄构造 Manager，供握手先 provideHost；
      // 插件与 MCP 的完整初始化推迟到 init，会话打开时再等 whenReady。
      create: async () => {
        await this.appPlugins!.whenCreated();
        const mcpManager = await this.mcpManager!.whenCreated();
        await this.queryEventRuntime!.whenReady();
        this.assertStarting();
        // Publish the object for provideHost before awaiting runtime readiness.
        return new ThreadManager({
          resourceService: this.resources!.get(),
          pluginManagerFactory: this.pluginManagerFactory,
          getManagedResourcesProvider: () => this.getManagedResourcesProvider(),
          settingsService: this.settingsService,
          modelProviderFactory: this.getModelProviderFactory(),
          permissionManager,
          modelTransportManager: this.modelTransportManager!.get(),
          customProviderManager: this.customProviderManager!.get(),
          mcpManager,
          mcpSelection: processMcpSelection(this.input.argv),
          queryEventRuntime: this.queryEventRuntime!.get(),
        });
      },
      init: async (manager, signal) => {
        await this.appPlugins!.whenReady();
        await this.mcpManager!.whenReady();
        this.assertStarting();
        await this.initializeThreadManager(
          manager,
          AbortSignal.any([this.signal, signal]),
        );
      },
      dispose: (manager) => manager.shutdown(),
    });
    await this.threadManager.whenCreated();
  }
  protected async prepareResources(): Promise<void> {
    this.settingsService.getUserSettingsSource(Storage.getGlobalSettingsPath());
    this.proxyInstance ??= new AsyncInitializer<ProxyInstance>({
      create: () =>
        new ProxyInstance({ settingsService: this.settingsService }),
      dispose: async () => {},
    });
    this.resources ??= new AsyncInitializer({
      create: () =>
        initializeResources(
          this.createResourceService(),
          this.input.settings,
          this.signal,
          !this.input.argv.bare,
        ),
      dispose: (resource) => resource.dispose(),
    });
    await this.resources.whenReady();
    await this.proxyInstance.whenReady();
    this.assertStarting();
    this.modelTransportManager ??= new AsyncInitializer({
      create: () => new ModelTransportManager(this.createModelTransports()),
      dispose: async () => {},
    });
    await this.modelTransportManager.whenReady();
    this.assertStarting();
    this.customProviderManager ??= new AsyncInitializer({
      create: () =>
        new CustomProviderManager(
          this.settingsService,
          this.proxyInstance!.get(),
        ),
      dispose: async () => {},
    });
    await this.customProviderManager.whenReady();
    // The source must be available to Client/login before identity-dependent start.
    this.configService ??= new AsyncInitializer({
      create: () => this.createConfigService(),
      dispose: (source) =>
        installedConfigService() === source
          ? stopConfigService()
          : source.stop(),
    });
    await this.configService.whenReady();
  }
  // Product services may depend on resources prepared by the derived Framework.
  protected async prepareI18nService(): Promise<void> {
    this.i18nService ??= new AsyncInitializer({
      create: () => this.createI18nService(),
      dispose: (service) => {
        if (installedI18nService() === service) resetI18nService();
        else service.dispose();
      },
    });
    await this.i18nService.whenReady();
  }
  protected createResourceService(): ResourceService {
    return new ResourceService();
  }
  protected createI18nService(): I18nService {
    return new DefaultI18nService();
  }
  protected startI18nService(): void {
    installI18nService(this.i18nService!.get());
    initializeI18nService();
  }
  protected createConfigService(): ConfigService | Promise<ConfigService> {
    return new EnvConfigService();
  }
  protected createModelTransports(): readonly ModelTransport[] {
    return createPublicTransports();
  }
  /**
   * 会话级 provider 贡献钩子：每次调用都新建一组实例，归调用方会话的 manager
   * 启停。公共层贡献 user scope settings 解析的 CustomModelProvider；产品子类
   * 覆写时追加自己的 provider。
   */
  protected createModelProviders(_modelScene?: string): readonly ModelProvider[] {
    return createPublicProviders(
      this.settingsService,
      this.modelTransportManager!.get(),
      this.input.settings.merged.security?.auth?.selectedType,
      this.input.settings.merged.security?.auth?.qoderRegion,
      this.proxyInstance!.get(),
    );
  }
  /** 会话装配点的取用面：只交出工厂，实例在会话 Config 构造时才建。 */
  getModelProviderFactory(): NonNullable<
    ConfigParameters['modelProviderFactory']
  > {
    return (selection) => this.createModelProviders(selection?.modelScene);
  }
  protected createAppPlugins(): readonly AppPlugin[] {
    return [new QwenInstallationPlugin(), new AuthPlugin()];
  }
  protected isLocalSession(): boolean {
    return false;
  }
  protected startPlugins(): void {
    this.appPlugins ??= new AsyncInitializer({
      // 创建只构造注册表；真正的插件初始化放到 init。握手只依赖创建完成，
      // 不等待其他 built-in 插件初始化。
      create: () =>
        new AppPluginRegistry(this.createAppPlugins(), {
          signal: this.signal,
          mode: 'daemon',
          localSession: this.isLocalSession(),
          getLaunchSetting: (section) =>
            (
              this.input.settings.flag.originalSettings as
                | Record<string, unknown>
                | undefined
            )?.[section],
          isSettingSourceAllowed: (source) =>
            this.input.argv.settingSources?.includes(source) ?? true,
          runtime: {
            prepare: (path) => this.prepareCommandWorkspace(path),
            getSetting: async (path, section) =>
              (
                this.settingsService.resolve(getSettingsResolveOptions(path))
                  .merged as unknown as Record<string, unknown>
              )[section],
          },
        }),
      init: (registry) => initializePlugins(registry, this.signal).then(() => undefined),
      dispose: (registry) => registry.dispose(),
    });
  }
  protected async prepareCommandWorkspace(_path: string): Promise<void> {
    this.assertStarting();
  }
  protected startConfigService(): void {
    this.startI18nService();
    installConfigService(this.configService!.get());
    void this.whenConfigReady().catch(() => {});
  }
  whenConfigReady(): Promise<void> {
    return raceWithAbortSignal(
      Promise.all([initializeConfigService()]).then(() => undefined),
      this.signal,
    );
  }
  protected createMcpManager(): McpManager {
    const settings = createMcpManagerSettings(this.input.settings);
    return createDefaultFrameworkMcpManager(
      this.resources!.get(),
      settings.clientVersion,
      this.input.argv.debug === true,
      settings.sanitizationConfig,
    );
  }
  // Commands such as remote-control request MCP only when they actually use it.
  startMcp(): AsyncInitializer<McpManager> {
    this.assertStarting();
    return (this.mcpManager ??= new AsyncInitializer({
      // 构造 MCP Manager 不依赖插件初始化；连接/加载用户 MCP 放到 init。
      // 握手只等创建，Config 在会话 initialize 时 await manager.ready()。
      create: () => {
        this.assertStarting();
        return this.createMcpManager();
      },
      init: async (manager) => {
        this.startupUserMcpServers =
          await this.collectStartupUserMcpRegistrations();
        await initializeMcp(manager, {
          userServers: this.startupUserMcpServers,
          signal: this.signal,
        });
      },
      dispose: (manager) => manager.dispose(),
    }));
  }
  /**
   * What the pool was given as user-level servers at startup; empty until MCP
   * starts. A daemon-level reload diffs its first sync against it.
   */
  startupUserMcpServers: readonly McpServerRegistration[] = [];

  /**
   * What the pool keeps warm for the daemon: user settings servers plus the
   * MCP of user-level plugins. When plugins cannot be loaded, the user
   * settings servers alone.
   */
  private async collectStartupUserMcpRegistrations(): Promise<
    McpServerRegistration[]
  > {
    // Prewarm runs before the shared ThreadManager is initialized. The
    // daemon's launch directory must not supply a project's .env here.
    const userSettings = this.settingsService.resolve({
      ...getSettingsResolveOptions(process.cwd(), ['user']),
      loadEnvironment: false,
    });
    return (
      (await collectDaemonUserMcpRegistrations(userSettings, {
        selection: this.input.argv,
        factory: this.pluginManagerFactory,
        // Identity arrives with the SDK handshake; product plugins join on
        // the organization-change reload instead of touching auth here.
        skipAdditionalPlugins: true,
      })) ?? collectUserMcpRegistrations(userSettings, this.input.argv)
    );
  }

  protected async initializeThreadManager(
    manager: ThreadManager,
    signal: AbortSignal,
  ): Promise<void> {
    await manager.initializeRuntime({
      builtinPlugins: this.appPlugins!.get(),
      signal,
    });
  }
  createSdkServer(params: SdkServerParams): SdkServer | Promise<SdkServer> {
    return new SdkServer(params);
  }
  protected assertStarting(): void {
    if (this.disposed) throw new Error('Framework is disposed');
    this.signal.throwIfAborted();
  }
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposal ??= Promise.resolve().then(async () => {
      await this.initialization?.catch(() => {});
      await disposeInOrder([
        () => this.disposeResources(),
        () => this.disposeRuntimePreparation(),
      ]);
    });
    void this.disposal.catch(() => {});
    return this.disposal;
  }
  protected disposeResources(): Promise<void> {
    return disposeInOrder([
      () => this.threadManager?.dispose(),
      () => this.mcpManager?.dispose(),
      () => this.appPlugins?.dispose(),
      () => this.permissionManager?.dispose(),
      () => this.i18nService?.dispose(),
      () => this.configService?.dispose(),
      () => this.customProviderManager?.dispose(),
      () => this.modelTransportManager?.dispose(),
      () => this.resources?.dispose(),
      () => this.proxyInstance?.dispose(),
      () => this.queryEventRuntime?.dispose(),
    ]);
  }
}
