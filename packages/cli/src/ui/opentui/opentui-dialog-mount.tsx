/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dialog mounting for the OpenTUI backend (Batch 5 slice 2).
 *
 * Maps one {@link OpenTuiDialogRequest} (produced by the slash dispatcher via
 * `routeDialogToOpenTui`) to the matching Batch-4 dialog component, wiring its
 * data (through `dialog-data.ts` builders) and its callbacks (through the
 * injected host / shell seams). The app-shell renders this as
 * `<OpenTuiDialogMount key={request.dialog} …/>` so dialog-local state
 * (permissions list, mcp inventory, extension rows, model error) resets on
 * every dialog change — every React hook here therefore runs unconditionally
 * and gates on `request.dialog` internally.
 *
 * Not ink `AppContainer`'s `dialogOpen` switch verbatim: several dialogs here
 * resolve through `onSelect` rather than a shared `onClose`, so the close/apply
 * handling is per-case.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type {
  ApprovalMode,
  Config,
  SessionListItem,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings, SettingScope } from '../../config/settings.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { reloadPluginsRuntime } from '../../config/extension-runtime-reload.js';
import type { StatusLinePresetConfig } from '../statusLinePresets.js';
import { useSubscriptionSignedIn } from '../hooks/use-subscription-command-visibility.js';
import { refreshSubscriptionCatalog } from '../../utils/refresh-subscription-catalog.js';
import type { SlashCommand } from '../commands/types.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import { toOriginalKey } from './key-map.js';
import { t } from '../../i18n/index.js';
import {
  MessageType,
  type HistoryItemError,
  type HistoryItemInfo,
} from '../types.js';
import { HelpOverlay } from './help-overlay.js';
import {
  buildHelpCommandsLines,
  buildHelpCustomCommandLines,
  computeHelpBodyRows,
  helpCommandWindowRows,
  helpScrollMax,
  HELP_TABS,
  type HelpTab,
} from './help-content.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import {
  applyThemeSelection,
  applyMcpServerAction,
  applyModelSelection,
  addPermissionRule,
  addWorkspaceDirectory,
  buildExtensionRows,
  buildMcpServers,
  buildModelEntries,
  buildPermissionsData,
  computeModelDialogInitialKey,
  deletePermissionRule,
  enrichMcpOAuthState,
  getMcpServerResources,
  getMcpServerTools,
  removeWorkspaceDirectory,
  applyExtensionFavorite,
  applyExtensionScopeChange,
  applyExtensionToggle,
  applyExtensionUninstall,
  applyExtensionUpdate,
  applyExtensionUpdateCheck,
} from './dialog-data.js';
import { OpenTuiArtifactsDialog } from './ArtifactsDialog.js';
import { OpenTuiThemeDialog } from './dialogs-theme.js';
import { OpenTuiSettingsDialog } from './dialogs-settings.js';
import { OpenTuiModelDialog } from './dialogs-model.js';
import {
  OpenTuiExtensionsDialog,
  type ExtensionDetailAction,
  type ExtensionsStatusMessage,
  type ExtensionsTab,
  type ExtensionRow,
  type OpenTuiExtensionsDialogProps,
} from './dialogs-extensions.js';
import {
  OpenTuiMcpDialog,
  type McpServerAction,
  type McpServerInfo,
} from './dialogs-mcp.js';
import { OpenTuiPermissionsDialog } from './dialogs-permissions.js';
import { OpenTuiAuthDialog } from './dialogs-auth.js';
import { OpenTuiArenaDialog } from './dialogs-arena.js';
import { OpenTuiMemoryDialog } from './dialogs-memory-status.js';
import { OpenTuiStatusLineDialog } from './dialogs-statusline.js';
import {
  OpenTuiApprovalModeDialog,
  OpenTuiEffortDialog,
  OpenTuiOutputStyleDialog,
} from './dialogs-modes.js';
import {
  OpenTuiStatsDialog,
  OpenTuiSkillsDialog,
} from './dialogs-stats-skills.js';
import {
  OpenTuiDeleteDialog,
  OpenTuiDiffDialog,
  OpenTuiEditorDialog,
  OpenTuiResumeDialog,
  OpenTuiSubagentCreateDialog,
  OpenTuiSubagentListDialog,
  OpenTuiTrustDialog,
} from './dialogs-misc.js';
import { OpentuiRewindSelector, type RestoreOption } from './session-rewind.js';
import type { RewindTurn } from './session-rewind-model.js';
import { OpenTuiHooksDialog } from './dialogs-hooks.js';
import type { HooksListingRow } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { HooksConfigSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  collectManagedHooks,
  computeHookKey,
  findManagedHookForRuntimeRow,
} from '../../config/hook-management.js';
import { toggleHookFromDialog } from '../components/hooks/hook-toggle.js';

export interface OpenTuiDialogMountProps {
  request: OpenTuiDialogRequest;
  extensionRefreshState?: ExtensionRefreshState;
  host: OpenTuiAppHost;
  config: Config;
  settings: LoadedSettings;
  /** Interactive command registry — drives the help overlay. */
  commands: readonly SlashCommand[];
  onClose: () => void;
  notify: (text: string) => void;
  /** Writes text into the composer (arena "fill input", slash re-inject). */
  fillInput?: (text: string) => void;
  /** Applies a setting chosen in the settings dialog (shell-owned). */
  onSelectSetting?: (name: string, scope: SettingScope) => void;
  onRestartRequest?: () => void;
  /** Notifies the shell that the approval mode changed (spinner/prompt sync). */
  onApprovalModeChanged?: (mode: ApprovalMode) => void;
  onStatusLinePreviewChange?: (
    config: StatusLinePresetConfig | undefined,
  ) => void;
  rewindTurns?: readonly RewindTurn[];
  onRewind?: (turn: RewindTurn, option: RestoreOption) => Promise<void>;
  /** Row budget of the popup region, handed to every dialog leg — the legs
   * that window a body (model, theme, approval mode, settings, effort,
   * output style, the permission rule and directory lists, the hooks and
   * extension lists, the MCP tool and resource lists, the arena pickers, the
   * session picker's, the diff and subagent scrollboxes) size themselves
   * from it, and the rest ignore it — and to the help overlay's body rows.
   * Required so a caller cannot budget the overlay from the raw terminal
   * height — five rows more than the region holds — by forgetting it. */
  availableTerminalHeight: number;
}

export function OpenTuiDialogMount(props: OpenTuiDialogMountProps) {
  const { request, host, config, settings, commands, onClose, notify } = props;
  const isHelp = request.dialog === 'help';
  const dimensions = useTerminalDimensions();

  /**
   * ink writes these dialog outcomes to the transcript, and for the commands
   * whose result phase closes while the dialog is still open it records the
   * same row, so nothing else would replay on resume. The shell's notify slot
   * is transient and closes with the dialog. A null `rawCommand` is a command
   * ink keeps out of the recording (`SLASH_COMMANDS_SKIP_RECORDING`).
   */
  const reportResult = (
    rawCommand: string | null,
    text: string,
    level: 'info' | 'error' = 'info',
    presentation?: HistoryItemInfo['presentation'],
  ) => {
    const item: HistoryItemInfo | HistoryItemError =
      level === 'error'
        ? { type: MessageType.ERROR, text }
        : {
            type: MessageType.INFO,
            text,
            ...(presentation ? { presentation } : {}),
          };
    host.addItem(item, Date.now());
    if (!rawCommand) return;
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand,
      outputHistoryItems: [{ ...item }],
    });
  };

  // --- permission rules (rebuild after add/delete) ------------------------
  const [permissions, setPermissions] = useState(() =>
    request.dialog === 'permissions' ? buildPermissionsData(config) : null,
  );
  const reloadPermissions = () => setPermissions(buildPermissionsData(config));

  // --- mcp inventory (async OAuth enrich on open) -------------------------
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  useEffect(() => {
    if (request.dialog !== 'mcp') return;
    let alive = true;
    const initial = buildMcpServers(config);
    setMcpServers(initial);
    void enrichMcpOAuthState(config, initial).then((enriched) => {
      if (alive) setMcpServers(enriched);
    });
    return () => {
      alive = false;
    };
  }, [request.dialog, config]);

  const runMcpAction = (server: McpServerInfo, action: McpServerAction) => {
    void applyMcpServerAction(config, settings, server, action).then(
      (result) => {
        if (result.message) notify(result.message);
        if (result.changed) {
          const next = buildMcpServers(config);
          setMcpServers(next);
          void enrichMcpOAuthState(config, next).then(setMcpServers);
        }
      },
    );
  };

  // --- extension management (rows / busy / status / discover filter) ------
  const [extRows, setExtRows] = useState<readonly ExtensionRow[]>(() =>
    request.dialog === 'extensions_manage' ? buildExtensionRows(config) : [],
  );
  const [extBusy, setExtBusy] = useState(false);
  const [extStatus, setExtStatus] = useState<ExtensionsStatusMessage | null>(
    null,
  );
  const [extDiscoverFilter, setExtDiscoverFilter] = useState<string | null>(
    null,
  );
  const reloadExtensions = useCallback(
    () => setExtRows(buildExtensionRows(config)),
    [config],
  );
  const reportExtension = (
    message: string,
    level: string,
    changed: boolean,
  ) => {
    setExtStatus({
      type: level as ExtensionsStatusMessage['type'],
      text: message,
    });
    if (changed) reloadExtensions();
  };

  const runExtensionAction = (
    name: string,
    action: ExtensionDetailAction | 'toggle',
    arg?: unknown,
  ) => {
    setExtBusy(true);
    const settle = (
      r: { message: string; changed: boolean; level: string } | void,
    ) => {
      setExtBusy(false);
      if (r) reportExtension(r.message, r.level, r.changed);
    };
    switch (action) {
      case 'toggle':
        void applyExtensionToggle(
          config,
          name,
          extRows.find((row) => row.key === name)?.enabled ?? false,
        ).then(settle);
        break;
      case 'favorite':
        settle(applyExtensionFavorite(config, name));
        break;
      case 'uninstall':
        void applyExtensionUninstall(config, name).then(settle);
        break;
      case 'change-scope':
        void applyExtensionScopeChange(
          config,
          name,
          arg as 'user' | 'project',
        ).then(settle);
        break;
      case 'update':
        return applyExtensionUpdate(config, name).then((result) => {
          settle(result);
          return result.changed ? ('up-to-date' as const) : undefined;
        });
      case 'mark-update':
        return applyExtensionUpdateCheck(config, name).then((result) => {
          setExtBusy(false);
          setExtStatus({
            type: result.state === 'error' ? 'error' : 'info',
            text: result.message,
          });
          return result.state;
        });
      default: {
        const exhaustive: never = action;
        void exhaustive;
      }
    }
    return undefined;
  };

  // --- model dialog error (kept open on failed selection) -----------------
  const [modelError, setModelError] = useState<string | null>(null);
  const subscriptionSignedIn = useSubscriptionSignedIn();
  const modelMode = request.dialog === 'model' ? request.mode : undefined;
  const [catalogLoading, setCatalogLoading] = useState(
    modelMode !== undefined && subscriptionSignedIn,
  );
  useEffect(() => {
    if (!modelMode || !subscriptionSignedIn) {
      setCatalogLoading(false);
      return;
    }
    const controller = new AbortController();
    setCatalogLoading(true);
    void refreshSubscriptionCatalog(
      config,
      modelMode !== 'primary' && modelMode !== 'advisor',
      controller.signal,
    )
      .then((warning) => {
        if (!controller.signal.aborted) setModelError(warning ?? null);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setCatalogLoading(false);
      });
    return () => controller.abort();
  }, [config, modelMode, subscriptionSignedIn]);
  // ink ModelDialog's three guards: `committed` keeps a successful pick from
  // also announcing the model that survived, and from starting a second switch,
  // while the latch plus in-flight flag keep a second Escape — or a second
  // Enter landing mid-apply — from doing either again. None resets: this mount
  // unmounts when the dialog closes.
  const modelSelectionCommittedRef = useRef(false);
  const modelCloseLatchRef = useRef(false);
  const modelSelectionInFlightRef = useRef(false);

  // --- help overlay interaction -------------------------------------------
  const [helpTab, setHelpTabState] = useState<HelpTab>('general');
  // A held Tab hands the whole burst to the handler from the last render, so
  // the cycle must read where the previous key of the burst landed.
  const helpTabRef = useRef(helpTab);
  helpTabRef.current = helpTab;
  const setHelpTab = (next: HelpTab) => {
    helpTabRef.current = next;
    setHelpTabState(next);
  };
  const [helpScroll, setHelpScroll] = useState(0);
  const [hooksNotice, setHooksNotice] = useState<string | null>(null);
  const [hooksVersion, setHooksVersion] = useState(0);
  const hooksToggleGenerationRef = useRef(0);
  const toggleHookInDialog = async (
    row: HooksListingRow,
    resolvedIdentity?: { key: string; name?: string; configDisabled?: boolean },
  ) => {
    const generation = ++hooksToggleGenerationRef.current;
    let key = resolvedIdentity?.key;
    let effectiveName = resolvedIdentity?.name;
    let configDisabled = resolvedIdentity?.configDisabled;
    if (key === undefined) {
      const managedHooks =
        typeof settings.forScope === 'function' &&
        typeof settings.getSystemHooks === 'function' &&
        typeof settings.getUserHooks === 'function'
          ? collectManagedHooks(settings).hooks
          : [];
      const matched = findManagedHookForRuntimeRow(managedHooks, row);
      key =
        matched?.key ?? computeHookKey(row.config, row.eventName, row.matcher);
      effectiveName = matched !== undefined ? matched.name : row.name;
      configDisabled =
        matched?.disabledByConfig === true ||
        ('enabled' in row.config &&
          (row.config as { enabled?: unknown }).enabled === false);
    }
    const notice = await toggleHookFromDialog(config, settings, {
      key,
      ...(effectiveName !== undefined ? { name: effectiveName } : {}),
      source: row.source,
      session: row.source === HooksConfigSource.Session,
      ...(configDisabled ? { configDisabled: true } : {}),
    });
    setHooksVersion((version) => version + 1);
    if (generation !== hooksToggleGenerationRef.current) return;
    setHooksNotice(notice);
  };
  const dialogWidth = dialogAreaWidth(dimensions.width);
  const helpBodyRows = computeHelpBodyRows(props.availableTerminalHeight);
  const helpWindowRows = helpCommandWindowRows(helpBodyRows);
  // Only the two command tabs have a scrollable window, and its bound is that
  // tab's line count. Clamping here rather than leaving it to the render keeps
  // a held ↓ from running the offset past the end, where ↑ would then appear
  // dead until it climbed back down to the last window that actually moved.
  const helpMaxScroll = useMemo(() => {
    if (helpTab === 'general') return 0;
    const lines =
      helpTab === 'custom-commands'
        ? buildHelpCustomCommandLines(commands, dialogWidth)
        : buildHelpCommandsLines(commands, dialogWidth);
    return helpScrollMax(lines, helpWindowRows);
  }, [helpTab, commands, dialogWidth, helpWindowRows]);

  useKeyboard((key) => {
    if (!isHelp) return;
    const { name, shift } = toOriginalKey(key);
    if (name === 'escape') {
      onClose();
      return;
    }
    const tabCount = HELP_TABS.length;
    const activeIndex = HELP_TABS.findIndex(
      (entry) => entry.tab === helpTabRef.current,
    );
    if (name === 'tab') {
      const step = shift ? -1 : 1;
      setHelpTab(HELP_TABS[(activeIndex + step + tabCount) % tabCount]!.tab);
      setHelpScroll(0);
      return;
    }
    if (helpTab === 'general') return;
    if (name === 'down') {
      setHelpScroll((prev) => Math.min(helpMaxScroll, prev + 1));
    } else if (name === 'up') {
      setHelpScroll((prev) => Math.max(0, prev - 1));
    } else if (name === 'pagedown') {
      setHelpScroll((prev) => Math.min(helpMaxScroll, prev + helpWindowRows));
    } else if (name === 'pageup') {
      setHelpScroll((prev) => Math.max(0, prev - helpWindowRows));
    }
  });

  // --- per-request rendering ----------------------------------------------

  switch (request.dialog) {
    case 'help': {
      return (
        <HelpOverlay
          commands={commands}
          tab={helpTab}
          scroll={helpScroll}
          bodyRows={helpBodyRows}
          width={dialogWidth}
        />
      );
    }

    case 'theme':
      return (
        <OpenTuiThemeDialog
          settings={settings}
          availableTerminalHeight={props.availableTerminalHeight}
          onHighlight={() => {}}
          onSelect={(themeName, scope) => {
            const result = applyThemeSelection(settings, themeName, scope);
            if (result.error) notify(result.error);
            else if (result.applied) notify(`Theme set to ${result.applied}.`);
            onClose();
          }}
        />
      );

    case 'settings':
      return (
        <OpenTuiSettingsDialog
          settings={settings}
          config={config}
          onRestartRequest={props.onRestartRequest}
          availableTerminalHeight={props.availableTerminalHeight}
          onSelect={(name, scope) => {
            if (name === undefined) {
              onClose();
              return;
            }
            if (props.onSelectSetting) {
              // The owner routes sub-dialog settings by replacing the
              // request — closing here would clobber the dialog it opens.
              props.onSelectSetting(name, scope);
              return;
            }
            notify(`'${name}' opens a dialog this shell does not mount.`);
            onClose();
          }}
        />
      );

    case 'statusline':
      return (
        <OpenTuiStatusLineDialog
          settings={settings}
          config={config}
          onPreviewChange={props.onStatusLinePreviewChange}
          addItem={host.addItem}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'memory':
      return (
        <OpenTuiMemoryDialog
          config={config}
          settings={settings}
          host={host}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'auth':
      return (
        <OpenTuiAuthDialog
          config={config}
          settings={settings}
          initialError={request.initialError}
          openedViaCommand={request.openedViaCommand}
          onClose={onClose}
          notify={(text, presentation) => {
            reportResult(
              request.openedViaCommand ? '/auth' : null,
              text,
              'info',
              presentation,
            );
          }}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'editor':
      return (
        <OpenTuiEditorDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text) => reportResult('/editor', text)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'trust':
      return (
        <OpenTuiTrustDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'permissions': {
      const data = permissions ?? buildPermissionsData(config);
      return (
        <OpenTuiPermissionsDialog
          rules={data.rules}
          directories={data.directories}
          initialDirectories={data.initialDirectories}
          availableTerminalHeight={props.availableTerminalHeight}
          onAddRule={(ruleText, type, scope) => {
            addPermissionRule(config, settings, ruleText, type, scope);
            reloadPermissions();
          }}
          onDeleteRule={(raw, type) => {
            deletePermissionRule(config, settings, raw, type);
            reloadPermissions();
          }}
          onAddDirectory={(dir) => {
            addWorkspaceDirectory(config, settings, dir);
            reloadPermissions();
          }}
          onRemoveDirectory={(dir) => {
            removeWorkspaceDirectory(config, settings, dir);
            reloadPermissions();
          }}
          onExit={onClose}
        />
      );
    }

    case 'approval-mode':
      return (
        <OpenTuiApprovalModeDialog
          config={config}
          settings={settings}
          onClose={onClose}
          onApprovalModeChanged={(mode) => {
            props.onApprovalModeChanged?.(mode);
            onClose();
          }}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'effort':
      return (
        <OpenTuiEffortDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult('/effort', text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'output-style':
      return (
        <OpenTuiOutputStyleDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult('/output-style', text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'delete':
      return (
        <OpenTuiDeleteDialog
          config={config}
          logger={host.logger}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult(null, text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'resume':
      return (
        <OpenTuiResumeDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
          matchedSessions={
            request.matchedSessions as SessionListItem[] | undefined
          }
          onSelect={(sessionId) => {
            void host.handleResume(sessionId).catch((error: unknown) => {
              // handleResumeSession reports the failures it handles as
              // transcript rows itself; this only catches a throw from outside
              // its try, where no row was written.
              reportResult(
                null,
                error instanceof Error ? error.message : String(error),
                'error',
              );
            });
            onClose();
          }}
        />
      );

    case 'extensions_manage': {
      const rowsByTab: Partial<Record<ExtensionsTab, readonly ExtensionRow[]>> =
        { installed: extRows };
      return (
        <OpenTuiExtensionCatalogMount
          config={config}
          request={request}
          host={host}
          extensionRefreshState={props.extensionRefreshState}
          onCatalogStatus={setExtStatus}
          onCatalogChanged={reloadExtensions}
          onClose={onClose}
          status={extStatus}
          busy={extBusy}
          availableTerminalHeight={props.availableTerminalHeight}
          discoverFilter={extDiscoverFilter}
          onDiscoverFilterChange={setExtDiscoverFilter}
          rowsByTab={rowsByTab}
          onRowAction={(row, action) =>
            runExtensionAction(row.key, action as ExtensionDetailAction)
          }
          onDetailAction={(row, action, arg) =>
            runExtensionAction(row.key, action, arg)
          }
        />
      );
    }

    case 'hooks':
      return (
        <OpenTuiHooksDialog
          config={config}
          settings={settings}
          availableTerminalHeight={props.availableTerminalHeight}
          refreshToken={hooksVersion}
          onToggleHook={toggleHookInDialog}
          notice={
            hooksNotice ??
            (config?.getHookSystem()
              ? [
                  t('Reopen this menu to reload hook definitions.'),
                  t(
                    'Hook controls and HTTP security settings require a restart.',
                  ),
                ].join('\n')
              : undefined)
          }
          onClose={onClose}
        />
      );

    case 'mcp':
      return (
        <OpenTuiMcpDialog
          availableTerminalHeight={props.availableTerminalHeight}
          servers={mcpServers}
          getServerTools={(server) => getMcpServerTools(config, server.name)}
          getServerResources={(server) =>
            getMcpServerResources(config, server.name)
          }
          onClose={onClose}
          onServerAction={runMcpAction}
        />
      );

    case 'rewind':
      return (
        <OpentuiRewindSelector
          availableTerminalHeight={props.availableTerminalHeight}
          turns={props.rewindTurns ?? []}
          fileCheckpointingEnabled={config.getFileCheckpointingEnabled()}
          getDiffStats={(promptId) =>
            config.getFileHistoryService().getDiffStats(promptId)
          }
          onRewind={async (turn, option) => {
            await props.onRewind?.(turn, option);
          }}
          onCancel={onClose}
        />
      );

    case 'artifacts':
      return (
        <OpenTuiArtifactsDialog
          config={config}
          onClose={onClose}
          height={props.availableTerminalHeight}
        />
      );

    case 'diff':
      return (
        <OpenTuiDiffDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'stats':
      return (
        <OpenTuiStatsDialog
          config={config}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'swarm_board':
      return (
        <OpenTuiUnsupportedNotice
          message="Swarm board view is available in the standard TUI and Web Shell; use /swarm status here."
          notify={notify}
          onClose={onClose}
        />
      );

    case 'arena':
      return (
        <OpenTuiArenaDialog
          config={config}
          mode={request.mode}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
          notify={
            request.mode === 'select' || request.mode === 'stop'
              ? (text, level) =>
                  reportResult(`/arena ${request.mode}`, text, level)
              : notify
          }
          // Enter in the model picker starts an arena session by writing the
          // command into the composer, which the entry layer owns. Without that
          // owner the selection would vanish behind a closed dialog, so say so.
          onFillInput={(text) => {
            if (props.fillInput) props.fillInput(text);
            else
              notify(
                'The composer is not wired, so the arena command is lost.',
              );
          }}
        />
      );

    case 'subagent_create':
      return (
        <OpenTuiSubagentCreateDialog
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'subagent_list':
      return (
        <OpenTuiSubagentListDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'skills_manage':
      return (
        <OpenTuiSkillsDialog
          config={config}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'model': {
      const entries = buildModelEntries(
        config,
        request.mode,
        subscriptionSignedIn,
      );
      const initialKey = computeModelDialogInitialKey({
        config,
        settings,
        entries,
        mode: request.mode,
      });
      const reportModel = (text: string) =>
        reportResult(request.mode === 'advisor' ? '/advisor' : '/model', text);
      return (
        <OpenTuiModelDialog
          entries={entries}
          mode={request.mode}
          persistScope={request.persistScope}
          initialKey={initialKey}
          errorMessage={modelError}
          loading={catalogLoading}
          availableTerminalHeight={props.availableTerminalHeight}
          onClose={() => {
            if (
              modelCloseLatchRef.current ||
              modelSelectionInFlightRef.current
            ) {
              return;
            }
            modelCloseLatchRef.current = true;
            // ink ModelDialog.closeWithoutSelection: escaping the primary
            // picker reports the model that survived. The auxiliary pickers
            // stay silent there too.
            if (
              request.mode === 'primary' &&
              !modelSelectionCommittedRef.current
            ) {
              reportModel(
                t('Kept model as {{model}}', {
                  model:
                    config.getActiveRuntimeModelSnapshot?.()?.modelId ||
                    config.getModel(),
                }),
              );
            }
            onClose();
          }}
          onSelect={(selectionKey) => {
            // ink ModelDialog.handleSelect: a pick already applying — or one
            // that landed — must not start another, or two switches race and
            // both report.
            if (
              catalogLoading ||
              modelSelectionInFlightRef.current ||
              modelSelectionCommittedRef.current
            ) {
              return;
            }
            modelSelectionInFlightRef.current = true;
            void applyModelSelection({
              config,
              settings,
              entries,
              mode: request.mode,
              selectionKey,
              persistScope: request.persistScope,
            })
              .then((outcome) => {
                if (outcome.ok) {
                  modelSelectionCommittedRef.current = true;
                  modelCloseLatchRef.current = true;
                  setModelError(null);
                  if (outcome.message) reportModel(outcome.message);
                  onClose();
                } else {
                  setModelError(outcome.error);
                }
              })
              .finally(() => {
                modelSelectionInFlightRef.current = false;
              });
          }}
        />
      );
    }

    default: {
      const unhandled: never = request;
      throw new Error(
        `Unhandled OpenTUI dialog request: ${JSON.stringify(unhandled)}`,
      );
    }
  }
}

function OpenTuiExtensionCatalogMount({
  config,
  request,
  host,
  extensionRefreshState,
  onCatalogStatus,
  onCatalogChanged,
  ...dialogProps
}: OpenTuiExtensionsDialogProps & {
  config: Config;
  request: OpenTuiDialogRequest;
  host: OpenTuiAppHost;
  extensionRefreshState?: ExtensionRefreshState;
  onCatalogStatus: (status: ExtensionsStatusMessage | null) => void;
  onCatalogChanged: () => void;
}) {
  const cwd = config.getTargetDir();
  const session = config.getSessionId();
  const manager = config.getExtensionManager();
  const owner = useMemo(
    () => ({ request, config, cwd, session, manager }),
    [request, config, cwd, session, manager],
  );
  const latest = useRef(owner);
  latest.current = owner;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = useCallback(
    () =>
      mounted.current &&
      latest.current === owner &&
      config.getTargetDir() === owner.cwd &&
      config.getSessionId() === owner.session &&
      config.getExtensionManager() === owner.manager,
    [owner, config],
  );
  const revision = useRef({ owner, value: 0 });
  if (revision.current.owner !== owner)
    revision.current = { owner, value: revision.current.value + 1 };
  const reload = useCallback(async () => {
    if (!isCurrent()) throw new Error(t('Extension installation cancelled.'));
    const revision = extensionRefreshState?.notifyExtensionsReloadStarted();
    try {
      await reloadPluginsRuntime({
        config,
        reloadCommands: async () => {
          if (!isCurrent())
            throw new Error(t('Extension installation cancelled.'));
          await host.reloadCommands();
        },
      });
      if (!isCurrent()) throw new Error(t('Extension installation cancelled.'));
      extensionRefreshState?.clearExtensionsChanged(revision);
    } catch (error) {
      extensionRefreshState?.markExtensionsReloadFailed(undefined, revision);
      throw error;
    }
  }, [config, host, extensionRefreshState, isCurrent]);
  return (
    <OpenTuiExtensionsDialog
      key={revision.current.value}
      {...dialogProps}
      catalog={{
        manager,
        cwd,
        isCurrent,
        reload,
        onStatus: onCatalogStatus,
        onChanged: onCatalogChanged,
      }}
    />
  );
}

function OpenTuiUnsupportedNotice({
  message,
  notify,
  onClose,
}: {
  message: string;
  notify: (text: string, level: 'info' | 'warning' | 'error') => void;
  onClose: () => void;
}) {
  useEffect(() => {
    notify(message, 'info');
    onClose();
  }, [message, notify, onClose]);
  return null;
}
