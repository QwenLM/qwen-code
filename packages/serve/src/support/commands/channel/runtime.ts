import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type {
  SessionRouter,
  ChannelAgentBridge,
  ChannelBase,
  ChannelBaseOptions,
  ChannelPlugin,
  BackgroundResponseContext,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  ToolCallEvent,
} from '@qwen-code/channel-base';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import {
  loadSettings,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { getServeHost } from '../../../host.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { getPlugin, registerPlugin } from './channel-registry.js';
import { parseChannelConfig } from './config-utils.js';

export type ParsedChannelConfig = Awaited<
  ReturnType<typeof parseChannelConfig>
>;

export interface ParsedChannel {
  name: string;
  config: ParsedChannelConfig;
  /**
   * The pre-parse channel entry. parseChannelConfig injects policy defaults
   * (privatePolicy/senderPolicy/groupPolicy) into `config`, so a provider that
   * must tell an operator's explicit choice from an injected default reads the
   * raw entry here.
   */
  rawConfig?: Record<string, unknown>;
}

export { resolveChannelLocale } from '../../utils/channel-locale.js';

export function sessionsPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'channels', 'sessions.json');
}

function daemonChannelStatePath(
  workspaceCwd: string,
  fileName: string,
): string {
  return path.join(
    Storage.getGlobalQwenDir(),
    'channels',
    'daemon',
    hashDaemonWorkspace(workspaceCwd),
    fileName,
  );
}

export function daemonSessionRoutesPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'routes.json');
}

export function daemonObservedContactsPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'observed-contacts.json');
}

export function daemonChannelLoopPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'cron.json');
}

export function daemonChannelStateDir(
  workspaceCwd: string,
  channelName: string,
): string {
  const label =
    channelName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'channel';
  const hash = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return daemonChannelStatePath(
    workspaceCwd,
    path.join('instances', `${label}-${hash}`),
  );
}

export function channelLoopPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'channels', 'cron.json');
}

export function loadChannelsConfig(
  cwd: string = process.cwd(),
  settings: LoadedSettings = loadSettings(cwd),
): Record<string, unknown> {
  const channels = (
    settings.merged as unknown as { channels?: Record<string, unknown> }
  ).channels;
  return channels || {};
}

export function resolveExtensionChannelEntrySpecifier(
  extensionPath: string,
  entry: string,
): string {
  return pathToFileURL(path.join(extensionPath, entry)).href;
}

/**
 * Load channel plugins from active extensions.
 * Extensions declare channels in their qwen-extension.json manifest.
 */
export async function loadChannelsFromExtensions(
  workspaceDir: string = process.cwd(),
): Promise<number> {
  // The extension manager comes from the host. A host that provides none, or a
  // failed module load there, is a broken build, not a missing extension. Kept
  // out of the catch below so it propagates to the caller and fails startup
  // loudly instead of reporting a successful start with zero extension
  // channels.
  const loadExtensionManagerFactory =
    getServeHost().loadExtensionManagerFactory;
  if (!loadExtensionManagerFactory) {
    throw new Error('The serve host does not provide extensions.');
  }
  const getExtensionManager = await loadExtensionManagerFactory();
  let loaded = 0;
  try {
    const extensionManager = await getExtensionManager(workspaceDir);
    const extensions = extensionManager
      .getLoadedExtensions()
      .filter((e) => e.isActive && e.channels);

    for (const ext of extensions) {
      for (const [channelType, channelDef] of Object.entries(ext.channels!)) {
        if (await getPlugin(channelType)) {
          writeStderrLine(
            `[Extensions] Skipping channel "${channelType}" from "${ext.name}": type already registered`,
          );
          continue;
        }

        const entrySpecifier = resolveExtensionChannelEntrySpecifier(
          ext.path,
          channelDef.entry,
        );
        try {
          const module = (await import(entrySpecifier)) as {
            plugin?: ChannelPlugin;
          };
          const plugin = module.plugin;

          if (!plugin || typeof plugin.createChannel !== 'function') {
            writeStderrLine(
              `[Extensions] "${ext.name}": channel entry point does not export a valid plugin object`,
            );
            continue;
          }

          if (plugin.channelType !== channelType) {
            writeStderrLine(
              `[Extensions] "${ext.name}": channelType mismatch — manifest says "${channelType}", plugin says "${plugin.channelType}"`,
            );
            continue;
          }

          registerPlugin(plugin);
          loaded++;
          writeStdoutLine(
            `[Extensions] Loaded channel "${channelType}" from "${ext.name}"`,
          );
        } catch (err) {
          writeStderrLine(
            `[Extensions] Failed to load channel "${channelType}" from "${ext.name}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } catch (err) {
    writeStderrLine(
      `[Extensions] Failed to load extensions: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return loaded;
}

export async function createChannel(
  name: string,
  config: ParsedChannelConfig,
  bridge: ChannelAgentBridge,
  options?: ChannelBaseOptions,
): Promise<ChannelBase> {
  const channelPlugin = await getPlugin(config.type);
  if (!channelPlugin) {
    throw new Error(`Unknown channel type: "${config.type}".`);
  }
  return channelPlugin.createChannel(name, config, bridge, options);
}

export function selectFirstModel(
  parsed: ParsedChannel[],
  bridgeLabel: string,
): string | undefined {
  const models = [
    ...new Set(
      parsed
        .map((channel) => channel.config.model)
        .filter((model): model is string => Boolean(model)),
    ),
  ];
  if (models.length > 1) {
    writeStderrLine(
      `[Channel] Warning: Multiple models configured (${models.join(', ')}). ` +
        `${bridgeLabel} will use "${models[0]}".`,
    );
  }
  return models[0];
}

export function registerToolCallDispatch(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('toolCall', (event: ToolCallEvent) => {
    const target = router.getTarget(event.sessionId);
    if (target) {
      const channel = channels.get(target.channelName);
      if (channel) {
        channel.dispatchToolCall(event);
      }
    }
  });
}

export function registerBackgroundResponseRelay(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on(
    'backgroundResponse',
    (sessionId: string, text: string, context?: BackgroundResponseContext) => {
      const target = router.getTarget(sessionId);
      if (!target) {
        writeStderrLine(
          `[Channel] No route for background response from session ${sanitizeLogText(sessionId, 128)}`,
        );
        return;
      }
      const channel = channels.get(target.channelName);
      if (!channel) {
        writeStderrLine(
          `[Channel] No channel "${sanitizeLogText(target.channelName, 64)}" for background response from session ${sanitizeLogText(sessionId, 128)}`,
        );
        return;
      }
      void channel
        .dispatchBackgroundResponse(sessionId, text, context)
        .catch((err: unknown) => {
          writeStderrLine(
            `[Channel] Background response relay failed for session ${sanitizeLogText(sessionId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
          );
        });
    },
  );
}

function cancelPermissionRequest(
  bridge: ChannelAgentBridge,
  requestId: string,
): void {
  if (!bridge.respondToPermission) {
    return;
  }
  void bridge
    .respondToPermission(requestId, { outcome: { outcome: 'cancelled' } })
    .catch((err: unknown) => {
      writeStderrLine(
        `[Channel] Permission cancellation failed for ${sanitizeLogText(requestId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
      );
    });
}

export function registerPermissionRelay(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('permissionRequest', (event: PermissionRequestEvent) => {
    const target = router.getTarget(event.sessionId);
    if (!target) {
      writeStderrLine(
        `[Channel] No route for session ${sanitizeLogText(event.sessionId, 128)}; cancelling permission ${sanitizeLogText(event.requestId, 128)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
      return;
    }
    const channel = channels.get(target.channelName);
    if (!channel) {
      writeStderrLine(
        `[Channel] No channel "${sanitizeLogText(target.channelName, 64)}" for session ${sanitizeLogText(event.sessionId, 128)}; cancelling permission ${sanitizeLogText(event.requestId, 128)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
      return;
    }
    channel.dispatchPermissionRequest(event).catch((err: unknown) => {
      writeStderrLine(
        `[Channel] Permission relay failed for ${sanitizeLogText(event.requestId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
    });
  });

  bridge.on('permissionResolved', (event: PermissionResolvedEvent) => {
    for (const channel of channels.values()) {
      channel.dispatchPermissionResolved(event);
    }
  });
}

export function registerSessionCleanup(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('sessionDied', (event: { sessionId: string; reason?: string }) => {
    const safeId = sanitizeLogText(event.sessionId, 128);
    const safeReason = event.reason ? sanitizeLogText(event.reason, 512) : '';
    writeStderrLine(
      `[Channel] Session ${safeId} died${safeReason ? ` (${safeReason})` : ''}, updating routing state`,
    );
    const target = router.getTarget(event.sessionId);
    const channel = target ? channels.get(target.channelName) : undefined;
    if (channel) {
      channel.onSessionDied(event.sessionId);
    } else {
      router.handleSessionDied(event.sessionId);
    }
  });
}

export async function parseConfiguredChannels(
  channelsConfig: Record<string, unknown>,
  selectedNames: string[],
  opts: { defaultCwd?: string } = {},
): Promise<ParsedChannel[]> {
  const parsed: ParsedChannel[] = [];
  for (const name of selectedNames) {
    const rawConfig = channelsConfig[name];
    if (!rawConfig || typeof rawConfig !== 'object') {
      throw new Error(
        `Error in channel "${name}": channel is not configured. Add a "${name}" entry under "channels" in settings.json.`,
      );
    }
    try {
      parsed.push({
        name,
        config: await parseChannelConfig(
          name,
          rawConfig as Record<string, unknown>,
          opts.defaultCwd,
          { resolveEnvVars: 'available' },
        ),
        rawConfig: rawConfig as Record<string, unknown>,
      });
    } catch (err) {
      throw new Error(
        `Error in channel "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return parsed;
}
