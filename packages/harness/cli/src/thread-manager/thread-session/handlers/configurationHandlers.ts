/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 配置类能力：`get_settings` / `apply_flag_settings` / `reload_plugins` /
 * `reload_skills` / `set_proxy` / `set_language`。
 *
 * 只产产品语义：入参已由宿主解析，结果用返回值交回，失败抛 `ThreadCapabilityError`，不读帧、不装帧。
 */

import {
  diskPermissionRulesFromLoadedSettings,
  getErrorMessage,
  normalizeProxyUrl,
  PermissionModeUnavailableError,
  refreshActivePlugins,
  resolveStartupPermissionMode,
  runLogger,
  type PermissionMode,
} from '@qwen-code/core';
import {
  getModelPreference,
  getPreferredReasoningEffort,
} from '../../../utils/modelPreference.js';
import { setSdkPlanMode } from '../../../utils/planModeControlProtocol.js';
import { loadFlagSettings } from '../../../config/settings.js';
import { requireSettingsDefinition } from '../../../config/settings-validation.js';
import {
  buildSdkCommandSnapshot,
  buildSdkSkillSnapshot,
  buildSkillManagementSnapshot,
  readStableSkillCatalog,
  withSkillCatalogDeadline,
} from '../../../sdkCommandCatalog.js';
import { normalizeProtocolError } from '../../support/protocolError.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type {
  ThreadAppliedFlagSettings,
  ThreadReloadSkillsResult,
  ThreadSkillsDialog,
  ThreadProxyResult,
  ThreadLanguageResult,
  ThreadSettingsReloadOnBusy,
  ThreadSettingsReloadResult,
  ThreadSettingsReloadScope,
} from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

const flagSettingsRevisions = new WeakMap<ThreadSessionInternals, number>();
const settingsReloadChains = new WeakMap<ThreadSessionInternals, Promise<void>>();
// A failed replacement can leave the new input alongside the old active state.
const pendingProviderReloads = new WeakSet<ThreadSessionInternals>();
const lastConvergedApprovalModes = new WeakMap<
  ThreadSessionInternals,
  PermissionMode | 'plan'
>();

const SETTINGS_RELOAD_SCOPE_ORDER: readonly ThreadSettingsReloadScope[] = [
  'permissions',
  'approvalMode',
  'tools',
  'providers',
  'hooks',
  'skills',
];

const TURN_SAFE_SETTINGS_RELOAD_SCOPES = new Set<ThreadSettingsReloadScope>([
  'permissions',
  'tools',
  'hooks',
  'skills',
]);

const DISK_PERMISSION_RULE_SOURCES = [
  'userSettings',
  'projectSettings',
  'localSettings',
] as const;

/**
 * `get_settings`：回传各来源设置、合并结果与已生效的 effort / ultracode。
 *
 * 快照读本会话的 LoadedSettings 与 Config（ultracode / effort 均为会话态），不触进程级状态；
 * `sources` / `effective` / `applied` 是 wire 键名，宿主按原样透出，不做键名改写。
 */
export async function getSettings(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  const model = config.getModel();
  const identity = config.getModelRequestIdentity();
  const listed = await config.getModelProviderManager().getModel(model);
  if (
    session.isTerminated() ||
    session.signal.aborted ||
    session.requireConfig() !== config ||
    model !== config.getModel() ||
    identity !== config.getModelRequestIdentity()
  )
    throw new ThreadCapabilityError('会话目标已变化，设置查询已取消。');
  const snapshot = session.getCurrentSettings().getSnapshot();
  return {
    sources: {
      user: snapshot.user.settings,
      // workspace 是 wire 键名，映射自 project 层。
      workspace: snapshot.project.settings,
      local: snapshot.local.settings,
      flag: snapshot.flag.settings,
    },
    effective: {
      ...snapshot.merged,
      ultracode: config.getUltracode(),
    },
    applied: {
      effort: getPreferredReasoningEffort(config, listed) ?? null,
      ultracode: config.isUltracodeActive(listed),
    },
  };
}

// 只替换本会话的 flag 层。

/**
 * `apply_flag_settings`：用请求覆盖本会话的 flag 层设置；`ultracode` 属会话态，单独处理，不写回 flag 源。
 *
 * 错误文本即契约、均不带 code：settings 缺失或非对象抛 `'missing or invalid settings'`，
 * ultracode 非法抛 `'ultracode must be true, false, or null'`，其余取 `err.message`。
 */
export async function applyFlagSettings(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  settings: Record<string, unknown>,
): Promise<ThreadAppliedFlagSettings> {
  if (!settings || typeof settings !== 'object') {
    throw new ThreadCapabilityError('missing or invalid settings');
  }
  const config = session.requireConfig();
  const model = config.getModel();
  const identity = config.getModelRequestIdentity();
  const revision = (flagSettingsRevisions.get(session) ?? 0) + 1;
  flagSettingsRevisions.set(session, revision);
  const stillCurrent = () =>
    !session.isTerminated() &&
    !session.signal.aborted &&
    session.requireConfig() === config &&
    revision === flagSettingsRevisions.get(session) &&
    model === config.getModel() &&
    identity === config.getModelRequestIdentity();
  try {
    const hasUltracode = Object.prototype.hasOwnProperty.call(
      settings,
      'ultracode',
    );
    const ultracode = settings['ultracode'];
    if (
      hasUltracode &&
      ultracode !== true &&
      ultracode !== false &&
      ultracode !== null
    ) {
      throw new Error('ultracode must be true, false, or null');
    }

    // ultracode 是会话态：只处理超频请求，不改写 flag 源。
    const remainingSettings = Object.fromEntries(
      Object.entries(settings).filter(([key]) => key !== 'ultracode'),
    );
    if (Object.keys(remainingSettings).length > 0) {
      const loadedSettings = session.getCurrentSettings();
      const { validation } = requireSettingsDefinition(
        loadedSettings.getSettingsService() ?? config.getSettingsService(),
      );
      const refreshed = loadFlagSettings(remainingSettings, validation);
      loadedSettings.setFlagSettings(refreshed.flag, refreshed.errors);
      const reloadResults = await Promise.allSettled([
        config.reloadHooks('settings-event'),
        config.reloadSkills('settings-event'),
      ]);
      const reloadLabels = ['hooks', 'skills'];
      for (const [index, result] of reloadResults.entries()) {
        if (result.status === 'rejected') {
          runLogger.error(
            `[thread-session] Failed to reload ${reloadLabels[index]} after flag settings update: ${
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason)
            }`,
          );
        }
      }
      const skillsReload = reloadResults[1];
      if (skillsReload.status === 'rejected') {
        throw skillsReload.reason;
      }
    }

    const listed = await config.getModelProviderManager().getModel(model);
    if (!stillCurrent())
      throw new ThreadCapabilityError('会话目标已变化，设置更新已取消。');
    if (hasUltracode) {
      const previousPreference = JSON.stringify(
        getModelPreference(config, listed),
      );
      const applyUltracodeEffort = () => {
        if (!listed) return;
        config.getModelProviderManager().setModelConfig(listed, {
          reasoning: { effort: 'xhigh' },
        });
      };
      if (ultracode === true) {
        applyUltracodeEffort();
        config.setUltracode(true);
      } else if (ultracode === false) {
        config.setUltracode(false);
      } else {
        config.clearUltracodeOverride();
        if (config.getUltracode()) {
          applyUltracodeEffort();
        }
      }
      if (
        JSON.stringify(getModelPreference(config, listed)) !==
        previousPreference
      ) {
        // runner 是可替换绑定，必须经 getter 读当前值（handlerContract 纪律）。
        session
          .peekQueryRunner()
          ?.refreshRuntimeContext({ resetModelRouting: true });
      }
    }

    return {
      applied: {
        effort: getPreferredReasoningEffort(config, listed) ?? null,
        ultracode: config.isUltracodeActive(listed),
      },
    };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'apply_flag_settings failed',
    );
  }
}

/**
 * `reload_plugins`：重载本会话插件，回传命令、agent、插件与 MCP 快照。
 *
 * `mcpServers` 恒为空数组，保留该键是为了不回退 SDK 侧的形状契约。reload 只替换本会话
 * Config 的插件快照，其它会话保持各自快照直到自己 reload；进程级插件缓存与排除表仍是模块单例，
 * 一次 reload 会作用到全进程。错误抛 `<err.message 或 'reload_plugins failed'>`，不带 code。
 */
export async function reloadPlugins(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  options: { readonly pluginIds?: readonly string[] } = {},
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  const pluginIds =
    options.pluginIds !== undefined && options.pluginIds.length > 0
      ? options.pluginIds
      : undefined;
  if (pluginIds !== undefined) {
    const known = new Set(
      config.getEnabledPlugins().map((p) => `${p.name}@${p.source}`),
    );
    const unknown = pluginIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new ThreadCapabilityError(`Unknown plugin "${unknown[0]}"`);
    }
  }
  try {
    const { enabled, errors } = await refreshActivePlugins({
      config,
      reason: 'reload-command',
      emitToFeed: false,
      pluginIds,
    });
    // A targeted plugin refresh already restarted those MCPs; re-reading the
    // managed set would retry unrelated servers the caller did not ask for.
    if (pluginIds === undefined) {
      await config.reloadManagedMcpServers();
    }
    const pluginReloadErrorCount = errors.length;

    const commands = await buildSdkCommandSnapshot(config);

    const agentRegistry = config.getAgentRegistry?.();
    const agents =
      agentRegistry?.getAllAgentNames().map((name: string) => {
        // 与 initialize 回包一致：描述取生效定义，而不是可能被拒的发现定义。
        const definition = agentRegistry.getDefinition(name);
        return {
          name,
          description: definition?.description ?? '',
        };
      }) ?? [];

    const plugins = enabled.map((p) => ({
      name: p.name,
      path: p.path,
      source: p.source,
    }));

    const mcpServers: Array<Record<string, unknown>> = [];

    return {
      commands,
      agents,
      plugins,
      mcpServers,
      error_count: pluginReloadErrorCount,
    };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'reload_plugins failed',
    );
  }
}

/**
 * `reload_skills`：重新发现 skill 并回传快照。
 *
 * 失败经 `normalizeProtocolError` 归一后抛 `ThreadCapabilityError(error, code)`：错误可能带
 * `<code>: 正文` 形式，调用方按 code 分支，故 code 不可省略。
 */
export async function reloadSkills(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext,
): Promise<ThreadReloadSkillsResult> {
  const config = session.requireConfig();
  try {
    return await withSkillCatalogDeadline(ctx.signal, async (signal) => {
      await config.reloadSkills();
      return readStableSkillCatalog(signal, async () => {
        await config.waitForSkillState();
        signal.throwIfAborted();
        const revision = config.getSkillStateRevision();
        await session.flushCommandCatalog(signal);
        signal.throwIfAborted();
        await config.waitForSkillState();
        if (config.getSkillStateRevision() !== revision) return undefined;
        return { skills: buildSdkSkillSnapshot(config) };
      });
    });
  } catch (err) {
    const normalized = normalizeProtocolError(err);
    throw new ThreadCapabilityError(normalized.error, normalized.code);
  }
}

export async function getSkillsDialog(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext,
): Promise<ThreadSkillsDialog> {
  try {
    return {
      skills: await buildSkillManagementSnapshot(
        session.requireConfig(),
        ctx.signal,
      ),
    };
  } catch (err) {
    const normalized = normalizeProtocolError(err);
    throw new ThreadCapabilityError(normalized.error, normalized.code);
  }
}

// 代理是进程级事实：`prepareProxy` 切换整个进程的网络出口，同进程内任一会话 set_proxy
// 都会影响所有会话；`config.setProxy` 只改本会话 Config。

/**
 * `set_proxy` / `set_http_proxy`：两个 wire method 共用实现；先交宿主写进程级代理，再写本会话 Config。
 *
 * 入参归一化由宿主完成（`proxy` → `httpProxy` → `http_proxy` 优先取第一个存在的键，null 视为 clear）；
 * 本函数只做 trim 与 `normalizeProxyUrl` 校验：缺失抛 `'missing proxy'`，其余错误取 `err.message`，均不带 code。
 */
export async function setProxy(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext,
  proxy: string | undefined,
): Promise<ThreadProxyResult> {
  if (proxy === undefined) {
    throw new ThreadCapabilityError('missing proxy');
  }
  let normalized: string | undefined;
  const trimmed = proxy.trim();
  if (trimmed) {
    try {
      normalized = normalizeProxyUrl(trimmed);
    } catch (err) {
      throw new ThreadCapabilityError(
        err instanceof Error ? err.message : 'invalid proxy',
      );
    }
  }
  const config = session.requireConfig();
  try {
    await ctx.host.requests.prepareProxy?.({
      config,
      ...(normalized === undefined ? {} : { proxy: normalized }),
    });
    config.setProxy(normalized);
    return { proxy: normalized ?? null };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_proxy failed',
    );
  }
}

/**
 * `set_language`: changes this session's reply language; null or a missing
 * value clears it. In-memory only; settings are not written.
 */
export async function setLanguage(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  language: string | null | undefined,
): Promise<ThreadLanguageResult> {
  return applyLanguage(session, language);
}

/**
 * The reply language reaches the model as a reminder attachment, not through
 * the system prompt, so nothing cached needs invalidating. Attachments are
 * collected before every model request, so the change applies from the next
 * request, including the next one within a turn that is in progress. Side
 * questions and prompt suggestions are built from history and keep the old
 * language until that request has added the new reminder.
 */
export function applyLanguage(
  session: ThreadSessionInternals,
  language: string | null | undefined,
): ThreadLanguageResult {
  if (language != null && typeof language !== 'string') {
    throw new ThreadCapabilityError('invalid language');
  }
  const config = session.requireConfig();
  config.setLanguage(language ?? undefined);
  return { language: config.getLanguage() ?? null };
}

/**
 * Reloads selected settings scopes from disk onto this live session.
 *
 * Reads the session's own `LoadedSettings` after `reload({ rejectInvalid: true })`
 * rather than mutating `Config.getSetting` / `getSettings` startup snapshots, so
 * `requiresRestart` keys stay pinned to their launch values. Explicit reloads
 * bypass the file watcher's `ConfigChange` hook.
 *
 * Concurrent calls on the same session are serialized. For every scope, setters
 * are skipped when the effective value is unchanged so no-op reloads preserve
 * the prompt prefix cache.
 */
export function reloadSettingsFromDisk(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext | undefined,
  scopes: readonly ThreadSettingsReloadScope[],
  onBusy: ThreadSettingsReloadOnBusy = 'skip',
): Promise<ThreadSettingsReloadResult> {
  const prev = settingsReloadChains.get(session) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(() => runReloadSettingsFromDisk(session, ctx, scopes, onBusy));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  settingsReloadChains.set(session, tail);
  void tail.finally(() => {
    if (settingsReloadChains.get(session) === tail) {
      settingsReloadChains.delete(session);
    }
  });
  return run;
}

async function runReloadSettingsFromDisk(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext | undefined,
  scopes: readonly ThreadSettingsReloadScope[],
  onBusy: ThreadSettingsReloadOnBusy,
): Promise<ThreadSettingsReloadResult> {
  const requestedSet = new Set(scopes);
  const requested = SETTINGS_RELOAD_SCOPE_ORDER.filter((scope) =>
    requestedSet.has(scope),
  );
  if (requested.length === 0) {
    return { ok: true, applied: [], skipped: [] };
  }

  if (
    session.isTerminated() ||
    session.signal.aborted ||
    ctx?.signal.aborted
  ) {
    return {
      ok: false,
      error: 'Session terminated',
      failedScopes: [...requested],
    };
  }

  const config = session.requireConfig();
  const loadedSettings = session.getCurrentSettings();
  try {
    loadedSettings.reload({ rejectInvalid: true });
  } catch (err) {
    return {
      ok: false,
      error: getErrorMessage(err),
      failedScopes: [...requested],
    };
  }

  const interrupt = onBusy === 'interrupt';
  const idleOnly = requested.filter(
    (scope) => !TURN_SAFE_SETTINGS_RELOAD_SCOPES.has(scope),
  );
  if (interrupt || idleOnly.length > 0) {
    const result = await session.runSettingsWhenIdle(
      () => apply(requested, []),
      interrupt,
    );
    if (result) return result;
    if (interrupt) {
      return {
        ok: false,
        error: 'Session is not idle',
        failedScopes: requested,
      };
    }
  }
  return apply(
    requested.filter((scope) => TURN_SAFE_SETTINGS_RELOAD_SCOPES.has(scope)),
    idleOnly,
  );

  async function apply(
    toRun: ThreadSettingsReloadScope[],
    skipped: ThreadSettingsReloadScope[],
  ): Promise<ThreadSettingsReloadResult> {
    const applied: ThreadSettingsReloadScope[] = [];
    const failedScopes: ThreadSettingsReloadScope[] = [];
    const errors: string[] = [];

    for (const scope of toRun) {
      if (
        session.isTerminated() ||
        session.signal.aborted ||
        ctx?.signal.aborted
      ) {
        failedScopes.push(scope);
        errors.push(`${scope}: Session terminated`);
        continue;
      }
      try {
        await applyReloadScope(session, ctx, config, loadedSettings, scope);
        applied.push(scope);
      } catch (err) {
        failedScopes.push(scope);
        errors.push(`${scope}: ${getErrorMessage(err)}`);
      }
    }

    if (failedScopes.length > 0) {
      return {
        ok: false,
        error: errors.join('; '),
        failedScopes,
      };
    }
    return { ok: true, applied, skipped };
  }
}

async function applyReloadScope(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext | undefined,
  config: ReturnType<ThreadSessionInternals['requireConfig']>,
  loadedSettings: ReturnType<ThreadSessionInternals['getCurrentSettings']>,
  scope: ThreadSettingsReloadScope,
): Promise<void> {
  const merged = loadedSettings.merged;

  switch (scope) {
    case 'permissions': {
      const permission = config.permission;
      if (!permission) return;
      const beforeExclude = snapshotExcludeTools(config.getExcludeTools?.());
      const mcpServerAlwaysAllow: Record<string, string[]> = {};
      for (const [serverName, serverConfig] of Object.entries(
        config.getDiskMcpServers?.() ?? {},
      )) {
        if (serverConfig.alwaysAllow && serverConfig.alwaysAllow.length > 0) {
          mcpServerAlwaysAllow[serverName] = serverConfig.alwaysAllow;
        }
      }
      const incoming = diskPermissionRulesFromLoadedSettings(
        loadedSettings,
        mcpServerAlwaysAllow,
      );
      const changed = permission.replaceRuleSources(
        DISK_PERMISSION_RULE_SOURCES,
        incoming,
      );
      if (
        changed &&
        !stringSetsEqual(
          beforeExclude,
          snapshotExcludeTools(config.getExcludeTools?.()),
        )
      ) {
        config.getToolRegistry?.()?.invalidateSchemaCache?.();
        session
          .peekQueryRunner()
          ?.refreshRuntimeContext({ invalidateRequestSnapshot: true });
      }
      return;
    }

    case 'approvalMode': {
      const lastConverged = getOrInitConvergedApprovalMode(session, config);
      const target = resolveDiskApprovalMode(merged);
      if (target === lastConverged) {
        return;
      }
      const nextMode = target === 'plan' ? 'default' : target;
      const trusted = config.isTrustedFolder?.() ?? true;
      const restriction = config.getPermissionModeRestriction?.(nextMode);
      if (restriction !== undefined || (!trusted && target !== 'default')) {
        return;
      }
      if (
        target === 'plan' &&
        (!config.isPlanEnabled() || config.shouldHideInteractiveTools())
      ) {
        throw new Error('Plan mode is disabled.');
      }
      if (nextMode !== config.getPermissionMode()) {
        try {
          config.setPermissionMode(nextMode, { trigger: 'config' });
        } catch (err) {
          if (err instanceof PermissionModeUnavailableError) {
            return;
          }
          throw err;
        }
      }
      if (target === 'plan' || config.isPlanMode?.()) {
        setSdkPlanMode(config, target === 'plan');
      }
      lastConvergedApprovalModes.set(session, target);
      return;
    }

    case 'tools': {
      const nextExclude = normalizeExcludeToolList(merged.tools?.exclude);
      const prevConfigured = normalizeExcludeToolList(
        config.getConfiguredExcludeTools?.(),
      );
      if (stringSetsEqual(new Set(prevConfigured), new Set(nextExclude))) {
        return;
      }
      const beforeExclude = snapshotExcludeTools(config.getExcludeTools?.());
      config.setExcludeTools(nextExclude.length > 0 ? nextExclude : undefined);
      if (
        !stringSetsEqual(
          beforeExclude,
          snapshotExcludeTools(config.getExcludeTools?.()),
        )
      ) {
        session
          .peekQueryRunner()
          ?.refreshRuntimeContext({ invalidateRequestSnapshot: true });
      }
      return;
    }

    case 'providers': {
      const nextProviders = normalizeProviderRecord(merged.providers);
      const prevProviders = normalizeProviderRecord(
        config.getCustomProviderSettings?.(),
      );
      const expected = nextProviders ? 'active' : 'not_configured';
      if (
        !pendingProviderReloads.has(session) &&
        config.getCustomProvidersState().status === expected &&
        canonicalJson(prevProviders) === canonicalJson(nextProviders)
      ) {
        return;
      }
      if (config.getCustomProviderAccessMode?.() === 'disabled') {
        return;
      }
      if (
        nextProviders &&
        Object.keys(nextProviders).length > 0 &&
        !config.canUseCustomProviders?.()
      ) {
        await config.ensureCustomProvidersAccess?.();
        if (
          session.isTerminated() ||
          session.signal.aborted ||
          ctx?.signal.aborted
        ) {
          throw new Error('Session terminated');
        }
      }
      pendingProviderReloads.add(session);
      const state = await config.replaceCustomProviderSettings(nextProviders);
      if (state.status !== expected) {
        throw new Error(`Provider reload failed: ${state.status}`);
      }
      pendingProviderReloads.delete(session);
      session
        .peekQueryRunner()
        ?.refreshRuntimeContext({ resetModelRouting: true });
      return;
    }

    case 'hooks': {
      await config.reloadHooks('settings-event');
      return;
    }

    case 'skills': {
      await config.reloadSkills('settings-event');
      return;
    }

    default: {
      const exhaustive: never = scope;
      throw new Error(`Unsupported reload scope: ${String(exhaustive)}`);
    }
  }
}

function getOrInitConvergedApprovalMode(
  session: ThreadSessionInternals,
  config: ReturnType<ThreadSessionInternals['requireConfig']>,
): PermissionMode | 'plan' {
  const existing = lastConvergedApprovalModes.get(session);
  if (existing !== undefined) {
    return existing;
  }
  const startupSettings = config.getSettings?.();
  const initial =
    startupSettings && typeof startupSettings === 'object'
      ? resolveDiskApprovalMode(startupSettings)
      : config.getPermissionMode();
  lastConvergedApprovalModes.set(session, initial);
  return initial;
}

function resolveDiskApprovalMode(settings: unknown): PermissionMode | 'plan' {
  const record =
    settings && typeof settings === 'object'
      ? (settings as {
          general?: { defaultPermissionMode?: unknown };
          security?: { disableYoloMode?: unknown };
        })
      : undefined;
  const raw =
    typeof record?.general?.defaultPermissionMode === 'string'
      ? record.general.defaultPermissionMode.trim()
      : undefined;
  const settingsMode = normalizeDiskPermissionModeInput(raw);
  if (settingsMode === 'plan') return 'plan';
  const disableYoloMode = record?.security?.disableYoloMode === true;
  return resolveStartupPermissionMode({
    settingsMode,
    trustedFolder: true,
    disableYoloMode,
  }).mode;
}

function normalizeDiskPermissionModeInput(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  switch (compact) {
    case 'plan':
      return 'plan';
    case 'default':
      return 'default';
    case 'acceptedits':
      return 'acceptEdits';
    case 'bypasspermissions':
    case 'yolo':
      return 'yolo';
    case 'dontask':
      return 'dontAsk';
    case 'auto':
      return 'auto';
    default:
      return raw;
  }
}

function normalizeExcludeToolList(
  tools: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return [...new Set(tools.filter((t): t is string => typeof t === 'string'))];
}

function snapshotExcludeTools(
  tools: Set<string> | undefined,
): Set<string> {
  return tools ? new Set(tools) : new Set();
}

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function normalizeProviderRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record).length > 0 ? record : undefined;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}
