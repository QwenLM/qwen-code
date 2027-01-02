/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useMemo,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { type PartListUnion } from '@google/genai';
import process from 'node:process';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type { ArenaDialogType } from './useArenaCommand.js';
import { usePeerMessaging } from '../../peerMessaging/PeerMessagingContext.js';
import {
  type Logger,
  type Config,
  createDebugLogger,
  logSlashCommand,
  makeSlashCommandEvent,
  SlashCommandStatus,
  ToolConfirmationOutcome,
  IdeClient,
  type SessionListItem,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  MCPServerStatus,
  recordSkillInvocation,
} from '@qwen-code/qwen-code-core';
import { useSessionStats } from '../contexts/SessionContext.js';
import type {
  Message,
  HistoryItemWithoutId,
  HistoryItemBtw,
  SlashCommandProcessorResult,
  HistoryItem,
  ConfirmationRequest,
  ShellConfirmationRequest,
} from '../types.js';
import { MessageType } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  CommandKind,
  skillInvocation,
  slashInvocationSentToModel,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import type { RecentSlashCommand } from './useSlashCompletion.js';
import { CommandService } from '../../services/CommandService.js';
import { rewindCommand } from '../commands/rewindCommand.js';
import {
  getInteractiveModSession,
  isModRecoveryCommand,
} from '../../services/interactive-mod-session.js';
import { BuiltinCommandLoader } from '../../services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from '../../services/BundledSkillLoader.js';
import { FileCommandLoader } from '../../services/FileCommandLoader.js';
import { SavedWorkflowLoader } from '../../services/saved-workflow-loader.js';
import { McpPromptLoader } from '../../services/McpPromptLoader.js';
import {
  recordAutoSkillCommandUsage,
  SkillCommandLoader,
} from '../../services/SkillCommandLoader.js';
import {
  parseSlashCommand,
  parseStackedSlashCommands,
  MAX_STACKED_SKILLS,
} from '../commands/commands.js';
import { AppEvent } from '../../utils/events.js';
import { t } from '../../i18n/index.js';
import { refreshExtensionContentRuntime } from '../../config/extension-runtime-reload.js';
import {
  EXTENSION_RELOAD_FAILED_REASON,
  ExtensionRefreshState,
} from '../../config/extension-refresh-state.js';
import {
  isSlashLedPlainText,
  isBtwCommand,
  isPrivateBuiltinSlashCommand,
  SLASH_COMMANDS_SKIP_RECORDING,
} from '../utils/commandUtils.js';
import { clearScreen } from '../../utils/stdioHelpers.js';
import {
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from '../utils/textUtils.js';
import { isPickerOnlyModelInvocation } from '../commands/modelCommand.js';
import { quitCommand } from '../commands/quitCommand.js';
import { usePresentedCommands } from './use-presented-commands.js';
import {
  type ExtensionUpdateAction,
  type ExtensionUpdateStatus,
} from '../state/extensions.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from '../../utils/userPromptExpansionHook.js';

type SerializableHistoryItem = Record<string, unknown>;
const debugLogger = createDebugLogger('SLASH_COMMAND_PROCESSOR');

function hasUserPromptExpansionHooks(config: Config | null): config is Config {
  return (
    !!config &&
    !config.getDisableAllHooks?.() &&
    (config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  );
}

function serializeHistoryItemForRecording(
  item: HistoryItemWithoutId,
): SerializableHistoryItem {
  const clone: SerializableHistoryItem = { ...item };
  if ('timestamp' in clone && clone['timestamp'] instanceof Date) {
    clone['timestamp'] = clone['timestamp'].toISOString();
  }
  return clone;
}

const SLASH_COMMAND_ROOTS_HIDE_INVOCATION = new Set([
  'auth',
  'artifacts',
  'diff',
  'editor',
  'help',
  'settings',
  'status',
  'stats',
  'theme',
]);
const BARE_SLASH_COMMANDS_HIDE_INVOCATION = new Set([
  'effort',
  'model',
  'output-style',
  'statusline',
]);
const MAX_EXTENSION_CONTENT_REFRESH_PASSES = 5;
const QUIT_COMMAND_NAMES = [quitCommand.name, ...(quitCommand.altNames ?? [])];

function shouldHideSlashCommandInvocation(
  command: SlashCommand | undefined,
  canonicalPath: string[],
  args: string,
): boolean {
  if (command?.kind !== CommandKind.BUILT_IN) {
    return false;
  }

  // Bare-root match only: subcommands that produce output (e.g. `/status
  // paths`) keep their invocation like any other work-performing command.
  if (
    canonicalPath.length === 1 &&
    SLASH_COMMAND_ROOTS_HIDE_INVOCATION.has(canonicalPath[0] ?? '')
  ) {
    // NO_COLOR prevents the theme dialog from opening, so /theme prints
    // feedback instead and keeps its invocation like any work-performing
    // command.
    if (canonicalPath[0] === 'theme' && process.env['NO_COLOR']) {
      return false;
    }
    return true;
  }

  const path = canonicalPath.join(' ');
  if (BARE_SLASH_COMMANDS_HIDE_INVOCATION.has(path)) {
    if (path === 'model') {
      return isPickerOnlyModelInvocation(args);
    }
    return args.trim() === '';
  }

  return false;
}

function getSkillCommandName(command: SlashCommand): string {
  return command.skillDetail?.name ?? command.name;
}

export interface SlashCommandProcessorActions {
  openAuthDialog: () => void;
  openArenaDialog?: (type: Exclude<ArenaDialogType, null>) => void;
  openThemeDialog: () => void;
  openEditorDialog: () => void;
  openMemoryDialog: () => void;
  openSettingsDialog: () => void;
  openStatusLineDialog: () => void;
  openModelDialog: (options?: {
    fastModelMode?: boolean;
    advisorModelMode?: boolean;
    voiceModelMode?: boolean;
    visionModelMode?: boolean;
    compactionModelMode?: boolean;
    imageModelMode?: boolean;
    videoModelMode?: boolean;
    persistScope?: 'workspace' | 'user';
  }) => void;
  openTrustDialog: () => void;
  openPermissionsDialog: () => void;
  openApprovalModeDialog: () => void;
  openEffortDialog: () => void;
  openOutputStyleDialog: () => void;
  openResumeDialog: (matchedSessions?: SessionListItem[]) => void;
  handleResume: (sessionId: string) => Promise<void>;
  handleBranch: (name?: string) => Promise<void>;
  openDeleteDialog: () => void;
  quit: (messages: HistoryItem[]) => void;
  setDebugMessage: (message: string) => void;
  dispatchExtensionStateUpdate: (action: ExtensionUpdateAction) => void;
  addConfirmUpdateExtensionRequest: (request: ConfirmationRequest) => void;
  openSubagentCreateDialog: () => void;
  openAgentsManagerDialog: () => void;
  openSkillsManagerDialog: () => void;
  openExtensionsManagerDialog: () => void;
  openMcpDialog: () => void;
  openHooksDialog: () => void;
  openStatsDialog: () => void;
  openRewindSelector: (origin?: 'slash-command') => void;
  openArtifactsDialog: () => void;
  openDiffDialog: () => void;
  openHelpDialog: () => void;
  clearPendingState: () => void;
}

/**
 * Hook to define and process slash commands (e.g., /help, /clear).
 */
export const useSlashCommandProcessor = (
  config: Config | null,
  settings: LoadedSettings,
  history: HistoryItem[],
  addItem: UseHistoryManagerReturn['addItem'],
  clearItems: UseHistoryManagerReturn['clearItems'],
  loadHistory: UseHistoryManagerReturn['loadHistory'],
  refreshStatic: () => void,
  toggleVimEnabled: () => Promise<boolean>,
  setIsProcessing: (isProcessing: boolean) => void,
  isIdleRef: MutableRefObject<boolean>,
  setMemoryFileCount: (count: number) => void,
  actions: SlashCommandProcessorActions,
  extensionsUpdateState: Map<string, ExtensionUpdateStatus>,
  isConfigInitialized: boolean,
  logger: Logger | null,
  updateItem: UseHistoryManagerReturn['updateItem'],
  setSessionName?: (name: string | null) => void,
  extensionRefreshState?: ExtensionRefreshState,
) => {
  const fallbackExtensionRefreshStateRef = useRef<ExtensionRefreshState | null>(
    null,
  );
  if (!fallbackExtensionRefreshStateRef.current) {
    fallbackExtensionRefreshStateRef.current = new ExtensionRefreshState();
  }
  const activeExtensionRefreshState =
    extensionRefreshState ?? fallbackExtensionRefreshStateRef.current;

  // Null unless cross-session messaging is enabled and bound; `/peers`
  // reads that as "the feature is off" rather than as an error.
  const peerMessaging = usePeerMessaging();

  // Ref avoids adding `history` to the commandContext useMemo deps,
  // which would cause a full context rebuild on every history append.
  const historyRef = useRef(history);
  useLayoutEffect(() => {
    historyRef.current = history;
  }, [history]);

  const { stats: sessionStats, startNewSession } = useSessionStats();
  const [commands, setCommands] = useState<readonly SlashCommand[]>([]);
  const availableCommands = usePresentedCommands(commands, config);
  const [recentCommands, setRecentCommands] = useState<
    ReadonlyMap<string, RecentSlashCommand>
  >(new Map());
  const [reloadTrigger, setReloadTrigger] = useState(0);
  const commandReloadResolversRef = useRef<
    Array<{ trigger: number; resolve: () => void }>
  >([]);
  const extensionContentRefreshTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const extensionContentRefreshRunningRef = useRef(false);
  const extensionContentRefreshPendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolveCommandReloads = useCallback((completedTrigger: number) => {
    if (commandReloadResolversRef.current.length === 0) {
      return;
    }

    const remaining: Array<{ trigger: number; resolve: () => void }> = [];
    for (const request of commandReloadResolversRef.current) {
      if (request.trigger <= completedTrigger) {
        request.resolve();
      } else {
        remaining.push(request);
      }
    }
    commandReloadResolversRef.current = remaining;
  }, []);

  const reloadCommands = useCallback((): Promise<void> => {
    if (!config) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      setReloadTrigger((v) => {
        const nextTrigger = v + 1;
        commandReloadResolversRef.current.push({
          trigger: nextTrigger,
          resolve,
        });
        return nextTrigger;
      });
    });
  }, [config]);

  const clearPendingExtensionContentRefresh = useCallback(() => {
    if (!extensionContentRefreshTimerRef.current) {
      return;
    }
    clearTimeout(extensionContentRefreshTimerRef.current);
    extensionContentRefreshTimerRef.current = null;
  }, []);

  const showExtensionContentRefreshError = useCallback(
    (error: unknown) => {
      if (!mountedRef.current) {
        return;
      }
      addItem(
        {
          type: MessageType.ERROR,
          text:
            error instanceof Error
              ? t(
                  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.',
                  { message: error.message },
                )
              : t(
                  'Failed to refresh extension content. Run /reload-plugins to apply updates.',
                ),
        },
        Date.now(),
      );
    },
    [addItem],
  );

  const runExtensionContentRefresh = useCallback(async () => {
    if (!config) {
      return;
    }
    if (extensionContentRefreshRunningRef.current) {
      extensionContentRefreshPendingRef.current = true;
      return;
    }
    extensionContentRefreshRunningRef.current = true;
    let refreshPasses = 0;
    try {
      do {
        if (refreshPasses >= MAX_EXTENSION_CONTENT_REFRESH_PASSES) {
          extensionContentRefreshPendingRef.current = false;
          showExtensionContentRefreshError(
            new Error('too many extension content changes are still pending'),
          );
          return;
        }
        refreshPasses++;
        extensionContentRefreshPendingRef.current = false;
        if (activeExtensionRefreshState.isReloadInProgress()) {
          return;
        }
        if (activeExtensionRefreshState.needsExtensionRefresh()) {
          return;
        }
        await refreshExtensionContentRuntime({
          config,
          reloadCommands,
        });
      } while (extensionContentRefreshPendingRef.current);
    } catch (error: unknown) {
      extensionContentRefreshPendingRef.current = false;
      showExtensionContentRefreshError(error);
    } finally {
      extensionContentRefreshRunningRef.current = false;
    }
  }, [
    activeExtensionRefreshState,
    config,
    reloadCommands,
    showExtensionContentRefreshError,
  ]);
  const [shellConfirmationRequest, setShellConfirmationRequest] =
    useState<null | {
      commands: string[];
      onConfirm: (
        outcome: ToolConfirmationOutcome,
        approvedCommands?: string[],
      ) => void;
    }>(null);
  const [confirmationRequest, setConfirmationRequest] =
    useState<ConfirmationRequest | null>(null);

  const [sessionShellAllowlist, setSessionShellAllowlist] = useState(
    new Set<string>(),
  );
  const [pendingItem, setPendingItem] = useState<HistoryItemWithoutId | null>(
    null,
  );

  const [btwItem, setBtwItem] = useState<HistoryItemBtw | null>(null);
  const btwAbortControllerRef = useRef<AbortController | null>(null);

  const cancelBtw = useCallback(() => {
    btwAbortControllerRef.current?.abort();
    btwAbortControllerRef.current = null;
    setBtwItem(null);
  }, []);

  const activeCommandRef = useRef<{
    controller: AbortController;
    canCancel: boolean;
    committing: boolean;
  } | null>(null);
  const [commandCancellationBlocked, setCommandCancellationBlocked] =
    useState(false);

  const isCommandCancellationBlocked = useCallback(
    () => activeCommandRef.current?.canCancel === false,
    [],
  );
  const isCommandCommitting = useCallback(
    () => activeCommandRef.current?.committing === true,
    [],
  );

  const cancelSlashCommand = useCallback(() => {
    const active = activeCommandRef.current;
    if (!active?.canCancel || active.controller.signal.aborted) {
      return false;
    }
    active.controller.abort();
    addItem(
      {
        type: MessageType.INFO,
        text: 'Command cancelled.',
      },
      Date.now(),
    );
    setIsProcessing(false);
    return true;
  }, [addItem, setIsProcessing]);

  const pendingHistoryItems = useMemo(() => {
    const items: HistoryItemWithoutId[] = [];
    if (pendingItem != null) {
      items.push(pendingItem);
    }
    return items;
  }, [pendingItem]);

  const addMessage = useCallback(
    (message: Message) => {
      // Convert Message to HistoryItemWithoutId
      let historyItemContent: HistoryItemWithoutId;
      if (message.type === MessageType.ABOUT) {
        historyItemContent = {
          type: 'about',
          systemInfo: message.systemInfo,
        };
      } else if (message.type === MessageType.HELP) {
        historyItemContent = {
          type: 'help',
          timestamp: message.timestamp,
        };
      } else if (message.type === MessageType.STATS) {
        historyItemContent = {
          type: 'stats',
          duration: message.duration,
        };
      } else if (message.type === MessageType.MODEL_STATS) {
        historyItemContent = {
          type: 'model_stats',
        };
      } else if (message.type === MessageType.TOOL_STATS) {
        historyItemContent = {
          type: 'tool_stats',
        };
      } else if (message.type === MessageType.SKILL_STATS) {
        historyItemContent = {
          type: 'skill_stats',
        };
      } else if (message.type === MessageType.QUIT) {
        historyItemContent = {
          type: 'quit',
          duration: message.duration,
        };
      } else if (message.type === MessageType.COMPRESSION) {
        historyItemContent = {
          type: 'compression',
          compression: message.compression,
        };
      } else if (message.type === MessageType.SUMMARY) {
        historyItemContent = {
          type: 'summary',
          summary: message.summary,
        };
      } else if (message.type === MessageType.INSIGHT_PROGRESS) {
        historyItemContent = {
          type: 'insight_progress',
          progress: message.progress,
        };
      } else {
        historyItemContent = {
          type: message.type,
          text: message.content,
        };
      }
      addItem(historyItemContent, message.timestamp.getTime());
    },
    [addItem],
  );
  const commandContext = useMemo(
    (): CommandContext => ({
      services: {
        config,
        settings,
        logger,
        extensionRefreshState: activeExtensionRefreshState,
        peerMessaging,
      },
      ui: {
        get history() {
          return historyRef.current;
        },
        addItem,
        clear: (sessionId) => {
          cancelBtw();
          actions.clearPendingState();
          clearItems(sessionId);
          clearScreen();
          refreshStatic();
          setSessionName?.(null);
        },
        clearPendingState: actions.clearPendingState,
        loadHistory: (history) => loadHistory(history),
        refreshStatic,
        setDebugMessage: actions.setDebugMessage,
        pendingItem,
        setPendingItem,
        btwItem,
        setBtwItem,
        cancelBtw,
        btwAbortControllerRef,
        isIdleRef,
        toggleVimEnabled,
        setMemoryFileCount,
        reloadCommands,
        setSessionName: setSessionName ?? (() => {}),
        extensionsUpdateState,
        dispatchExtensionStateUpdate: actions.dispatchExtensionStateUpdate,
        addConfirmUpdateExtensionRequest:
          actions.addConfirmUpdateExtensionRequest,
      },
      session: {
        stats: sessionStats,
        sessionShellAllowlist,
        startNewSession,
      },
      executionMode: 'interactive' as const,
    }),
    [
      config,
      settings,
      logger,
      loadHistory,
      addItem,
      clearItems,
      refreshStatic,
      sessionStats,
      startNewSession,
      actions,
      pendingItem,
      setPendingItem,
      btwItem,
      setBtwItem,
      cancelBtw,
      toggleVimEnabled,
      sessionShellAllowlist,
      setMemoryFileCount,
      reloadCommands,
      setSessionName,
      extensionsUpdateState,
      isIdleRef,
      activeExtensionRefreshState,
      peerMessaging,
    ],
  );

  useEffect(() => {
    if (!config) {
      return;
    }

    const sandboxed = Boolean(config.getShellExecutionSandbox?.());
    const listener = () => {
      reloadCommands();
    };

    (async () => {
      const ideClient = await IdeClient.getInstance({ sandboxed });
      ideClient.addStatusChangeListener(listener);
    })();

    return () => {
      (async () => {
        const ideClient = await IdeClient.getInstance({ sandboxed });
        ideClient.removeStatusChangeListener(listener);
      })();
    };
  }, [config, reloadCommands]);

  // MCP discovery is progressive: it runs in the background after the UI is
  // already interactive, so a server's prompts (prompts/list) are not in the
  // registry when the command loaders first run. Without this, an MCP prompt
  // never surfaces as a `/<prompt>` command until some unrelated reload (IDE
  // status / skill change) happens to fire — the `/mcp` dialog shows the
  // prompt count while the slash menu stays empty. Rebuild the command tree
  // when a server finishes connecting; debounce so a burst of servers
  // connecting at startup triggers a single rebuild.
  useEffect(() => {
    if (!config) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const listener = (
      _serverName: string,
      status: MCPServerStatus | undefined,
    ) => {
      if (status !== MCPServerStatus.CONNECTED) {
        return;
      }
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        reloadCommands();
      }, 250);
    };
    addMCPStatusChangeListener(listener);
    return () => {
      removeMCPStatusChangeListener(listener);
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [config, reloadCommands]);

  // SkillManager rebuilds its own cache when skills change on disk. The
  // slash-command list is a separate consumer: SkillCommandLoader reads
  // `listSkills()` once during CommandService.create(), so without this
  // bridge a newly added SKILL.md never produces a `/<skill-name>` entry
  // until restart. Bumping reloadTrigger re-runs the loader effect below
  // and CommandService picks up the fresh skill list.
  useEffect(() => {
    if (!isConfigInitialized) {
      return;
    }
    const skillManager = config?.getSkillManager();
    if (!skillManager) {
      return;
    }
    return skillManager.addChangeListener(() => {
      // The `/skills` dialog calls `reloadCommands()` itself BEFORE it
      // calls `notifyConfigChanged()`, so a listener-driven second reload
      // would be a wasted CommandService rebuild on every save. Honor the
      // one-shot suppression signal — disk-driven changes (no
      // dialog-orchestrated reload) leave the flag false and reload
      // normally.
      if (skillManager.consumeSlashReloadSuppression()) {
        return;
      }
      reloadCommands();
    });
  }, [config, isConfigInitialized, reloadCommands]);

  useEffect(() => {
    const listener = (reason?: unknown) => {
      clearPendingExtensionContentRefresh();
      addItem(
        {
          type: MessageType.INFO,
          text:
            reason === EXTENSION_RELOAD_FAILED_REASON
              ? t(
                  'Extension reload did not complete. Run /reload-plugins to try again.',
                )
              : t(
                  'Extensions changed on disk. Run /reload-plugins to apply updates.',
                ),
        },
        Date.now(),
      );
    };
    activeExtensionRefreshState.on(AppEvent.ExtensionRefreshNeeded, listener);
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionRefreshNeeded,
        listener,
      );
    };
  }, [
    activeExtensionRefreshState,
    addItem,
    clearPendingExtensionContentRefresh,
  ]);

  useEffect(() => {
    activeExtensionRefreshState.on(
      AppEvent.ExtensionsReloadStarted,
      clearPendingExtensionContentRefresh,
    );
    activeExtensionRefreshState.on(
      AppEvent.ExtensionsReloaded,
      clearPendingExtensionContentRefresh,
    );
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionsReloadStarted,
        clearPendingExtensionContentRefresh,
      );
      activeExtensionRefreshState.off(
        AppEvent.ExtensionsReloaded,
        clearPendingExtensionContentRefresh,
      );
    };
  }, [activeExtensionRefreshState, clearPendingExtensionContentRefresh]);

  useEffect(() => {
    if (!config) {
      return;
    }
    const listener = () => {
      clearPendingExtensionContentRefresh();
      extensionContentRefreshTimerRef.current = setTimeout(() => {
        extensionContentRefreshTimerRef.current = null;
        void runExtensionContentRefresh();
      }, 250);
    };
    activeExtensionRefreshState.on(AppEvent.ExtensionContentChanged, listener);
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionContentChanged,
        listener,
      );
      clearPendingExtensionContentRefresh();
      extensionContentRefreshPendingRef.current = false;
    };
  }, [
    clearPendingExtensionContentRefresh,
    config,
    activeExtensionRefreshState,
    runExtensionContentRefresh,
  ]);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const mods = getInteractiveModSession(config);
        const loaders = [
          new McpPromptLoader(config),
          new BuiltinCommandLoader(config),
          new BundledSkillLoader(config),
          new SkillCommandLoader(config),
          new SavedWorkflowLoader(config),
          new FileCommandLoader(config),
          ...(mods ? [mods] : []),
        ];
        const disabled = config?.getDisabledSlashCommands() ?? [];
        const commandService = await CommandService.create(
          loaders,
          controller.signal,
          disabled.length > 0 ? new Set(disabled) : undefined,
        );
        // Avoid overwriting newer results from a subsequent effect run
        if (controller.signal.aborted) {
          return;
        }
        // Register model-invocable commands provider so the startup snapshot
        // and per-turn drain include bundled skills, file commands, and MCP
        // prompts in the <available_skills> listing.
        if (config) {
          config.setModelInvocableCommandsProvider(() =>
            commandService.getModelInvocableCommands().map((cmd) => ({
              name: cmd.name,
              description: cmd.modelDescription ?? cmd.description,
            })),
          );
          // Register executor so SkillTool can actually invoke model-invocable
          // commands (e.g. MCP prompts) that are not file-based skills.
          config.setModelInvocableCommandsExecutor(
            async (name: string, args: string = '') => {
              const commands = commandService.getModelInvocableCommands();
              const cmd = commands.find((c) => c.name === name);
              if (!cmd?.action) return null;
              // Build a minimal context; submit_prompt actions only need
              // invocation + services.config, not UI state.
              const minimalContext = {
                executionMode: 'non_interactive' as const,
                invocation: {
                  raw: args ? `/${name} ${args}` : `/${name}`,
                  name,
                  args,
                },
                services: { config, settings, logger: null },
              } as unknown as Parameters<typeof cmd.action>[0];
              const result = await cmd.action(minimalContext, args);
              if (!result || result.type !== 'submit_prompt') return null;
              const output = hasUserPromptExpansionHooks(config)
                ? await config
                    .getHookSystem()
                    ?.fireUserPromptExpansionEvent(
                      name,
                      args,
                      serializeUserPromptExpansionPrompt(result.content),
                      controller.signal,
                    )
                : undefined;
              if (controller.signal.aborted) {
                return { error: 'Skill execution cancelled by user.' };
              }
              if (output) {
                const blockingError = output.getBlockingError();
                if (blockingError.blocked || output.shouldStopExecution()) {
                  return {
                    error: formatUserPromptExpansionBlockedMessage(
                      blockingError.reason || output.getEffectiveReason(),
                    ),
                  };
                }
              }
              const content = appendUserPromptExpansionAdditionalContext(
                result.content,
                output?.getAdditionalContext(),
              );
              if (typeof content === 'string') return content;
              if (Array.isArray(content)) {
                return content
                  .map((p) =>
                    typeof p === 'string'
                      ? p
                      : ((p as { text?: string }).text ?? ''),
                  )
                  .join('');
              }
              return null;
            },
          );
        }
        setCommands(commandService.getCommandsForMode('interactive'));
      } catch (error) {
        debugLogger.error('Failed to load slash commands:', error);
      } finally {
        if (!controller.signal.aborted) {
          resolveCommandReloads(reloadTrigger);
        }
      }
    };

    load();

    return () => {
      controller.abort();
    };
  }, [
    config,
    reloadTrigger,
    isConfigInitialized,
    settings,
    resolveCommandReloads,
  ]);

  const handleSlashCommand = useCallback(
    async (
      rawQuery: PartListUnion,
      oneTimeShellAllowlist?: Set<string>,
      overwriteConfirmed?: boolean,
      existingInvocationItemId?: number,
      // Identity shared by the invocation item and submitted prompt.
      invocationPromptId?: string,
      isCurrentSubmission?: () => boolean,
      submissionSignal?: AbortSignal,
    ): Promise<SlashCommandProcessorResult | false> => {
      if (typeof rawQuery !== 'string') {
        return false;
      }

      const trimmed = rawQuery.trim();
      if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
        return false;
      }
      if (trimmed.startsWith('/') && isSlashLedPlainText(trimmed)) {
        return false;
      }

      if (isCommandCommitting() || submissionSignal?.aborted) {
        return { type: 'handled' };
      }

      let {
        commandToExecute,
        args,
        canonicalPath: resolvedCommandPath,
      } = parseSlashCommand(trimmed, availableCommands);

      if (!commandToExecute) {
        const fallback = parseSlashCommand(trimmed, [quitCommand]);
        if (
          fallback.commandToExecute &&
          !(config?.getDisabledSlashCommands() ?? []).some((name) =>
            QUIT_COMMAND_NAMES.includes(name.trim().toLowerCase()),
          )
        ) {
          commandToExecute = fallback.commandToExecute;
          args = fallback.args;
          resolvedCommandPath = fallback.canonicalPath;
        }
      }

      // A built-in quit can exit a non-cancellable action without taking
      // ownership away from it while exit cleanup is in progress.
      const cancellationBlocked = isCommandCancellationBlocked();
      if (
        cancellationBlocked &&
        (commandToExecute?.kind !== CommandKind.BUILT_IN ||
          commandToExecute.name !== quitCommand.name)
      ) {
        return { type: 'handled' };
      }

      const recordedItems: HistoryItemWithoutId[] = [];
      const recordItem = (item: HistoryItemWithoutId) => {
        recordedItems.push(item);
      };
      const addItemWithRecording: UseHistoryManagerReturn['addItem'] = (
        item,
        timestamp,
      ) => {
        recordItem(item);
        return addItem(item, timestamp);
      };

      // Create a new AbortController for this command execution
      const abortController = new AbortController();
      const activeCommand = {
        controller: abortController,
        canCancel: true,
        committing: false,
      };
      if (!cancellationBlocked) {
        activeCommandRef.current = activeCommand;
        setIsProcessing(true);
      }
      const blockCancellation = () => {
        activeCommand.canCancel = false;
        if (activeCommandRef.current === activeCommand) {
          setCommandCancellationBlocked(true);
        }
      };
      // A shortcut can replace the active command while a typed command is
      // running. Its submission still needs to abort the original action.
      const cancelFromSubmission = () => {
        if (!activeCommand.canCancel) return;
        abortController.abort(submissionSignal?.reason);
        if (activeCommandRef.current === activeCommand) {
          setIsProcessing(false);
        }
      };
      let commandPendingItem: HistoryItemWithoutId | null = null;

      const userMessageTimestamp = Date.now();
      let invocationItemId = existingInvocationItemId;
      let invocationSentToModel = false;
      let invocation: ReturnType<typeof skillInvocation>;
      let hideInvocation =
        isBtwCommand(trimmed) ||
        shouldHideSlashCommandInvocation(
          commandToExecute,
          resolvedCommandPath,
          args,
        );
      if (!hideInvocation && invocationItemId === undefined) {
        invocationItemId = addItemWithRecording(
          { type: MessageType.USER, text: trimmed, sentToModel: false },
          userMessageTimestamp,
        );
      }

      const revealHiddenInvocation = () => {
        if (
          resolvedCommandPath.join(' ') !== 'model' ||
          !hideInvocation ||
          invocationItemId !== undefined
        ) {
          return;
        }
        hideInvocation = false;
        invocationItemId = addItemWithRecording(
          { type: MessageType.USER, text: trimmed, sentToModel: false },
          userMessageTimestamp,
        );
      };

      let hasError = false;
      let delegatedToRecursiveInvocation = false;

      const subcommand =
        resolvedCommandPath.length > 1
          ? resolvedCommandPath.slice(1).join(' ')
          : undefined;
      const isSkillCommand = commandToExecute?.kind === CommandKind.SKILL;
      let skillInvocationRecorded = false;
      const recordSkillCommandInvocation = (success: boolean) => {
        if (
          !config ||
          !commandToExecute ||
          !isSkillCommand ||
          skillInvocationRecorded
        ) {
          return;
        }
        recordSkillInvocation(config, {
          skillName: getSkillCommandName(commandToExecute),
          success,
        });
        skillInvocationRecorded = true;
      };

      try {
        submissionSignal?.addEventListener('abort', cancelFromSubmission, {
          once: true,
        });
        // Some built-ins invoke models directly, before normal prompt dispatch.
        const mods = getInteractiveModSession(config);
        if (mods && !isModRecoveryCommand(commandToExecute)) {
          await mods.ready;
        }
        if (abortController.signal.aborted) return { type: 'handled' };
        // Handle stacked skill invocations (e.g. /feat-dev /e2e-testing implement X)
        const stackedResult = parseStackedSlashCommands(
          trimmed,
          availableCommands,
        );
        if (stackedResult.skills.length >= 2) {
          const combinedContent: PartListUnion[] = [];
          let firstModelOverride: string | undefined;
          const onCompleteCallbacks: Array<() => Promise<void>> = [];
          let refreshContextFilesOnWrite = false;

          for (const skill of stackedResult.skills) {
            if (!skill.action) continue;
            const skillContext: CommandContext = {
              invocation: {
                raw: `/${skill.name}`,
                name: skill.name,
                args: '',
              },
              services: { config, settings, logger: null },
            } as unknown as CommandContext;

            const skillResult = await skill.action(skillContext, '');
            if (skillResult?.type === 'submit_prompt') {
              invocation = {
                displayText: trimmed,
                skillActivation: { trigger: 'manual' },
              };
              combinedContent.push(skillResult.content);
              firstModelOverride ??= skillResult.modelOverride;
              refreshContextFilesOnWrite ||= Boolean(
                skillResult.refreshContextFilesOnWrite,
              );
              if (skillResult.onComplete) {
                onCompleteCallbacks.push(skillResult.onComplete);
              }
            } else if (
              skillResult?.type === 'message' &&
              skillResult.messageType === 'error'
            ) {
              addMessage({
                type: MessageType.ERROR,
                content: `Skill "/${skill.name}" error: ${skillResult.content}`,
                timestamp: new Date(),
              });
            }

            if (config) {
              const succeeded = skillResult?.type === 'submit_prompt';
              recordSkillInvocation(config, {
                skillName: getSkillCommandName(skill),
                success: succeeded,
              });
              if (succeeded) {
                void recordAutoSkillCommandUsage(config, skill);
              }
            }
          }

          // Append user's remaining text after skill tokens
          if (stackedResult.remainingText) {
            combinedContent.push([{ text: stackedResult.remainingText }]);
          }

          if (stackedResult.exceededMax) {
            addMessage({
              type: MessageType.WARNING,
              content: `Only the first ${MAX_STACKED_SKILLS} skills were loaded. Additional /skill tokens were treated as prompt text.`,
              timestamp: new Date(),
            });
          }

          // Mark as sent to model so chat recording and telemetry work correctly
          invocationSentToModel = true;
          if (invocationItemId !== undefined) {
            updateItem(invocationItemId, {
              sentToModel: true,
              ...(invocation && {
                skillActivation: invocation.skillActivation,
              }),
              ...(invocationPromptId ? { promptId: invocationPromptId } : {}),
            });
          }

          // Combine all content into a single submit_prompt
          const mergedContent: PartListUnion = combinedContent.flat();
          return {
            type: 'submit_prompt',
            ...(invocation && { skillInvocation: invocation }),
            content: mergedContent,
            ...(firstModelOverride
              ? { modelOverride: firstModelOverride }
              : {}),
            ...(refreshContextFilesOnWrite
              ? { refreshContextFilesOnWrite: true }
              : {}),
            ...(onCompleteCallbacks.length
              ? {
                  onComplete: async () => {
                    for (const cb of onCompleteCallbacks) await cb();
                  },
                }
              : {}),
          };
        }

        if (commandToExecute) {
          if (!commandToExecute.hidden) {
            setRecentCommands((previous) => {
              const next = new Map(previous);
              const existing = next.get(commandToExecute.name);
              next.set(commandToExecute.name, {
                name: commandToExecute.name,
                usedAt: Date.now(),
                count: (existing?.count ?? 0) + 1,
              });
              return next;
            });
          }
          if (commandToExecute.action) {
            const requestConfirmation = (
              prompt: React.ReactNode,
              allowHistoryScroll = false,
            ) =>
              new Promise<boolean>((resolve) => {
                const signal = abortController.signal;
                if (signal.aborted) {
                  resolve(false);
                  return;
                }
                const onAbort = () => request.onConfirm(false);
                const request: ConfirmationRequest = {
                  prompt,
                  allowHistoryScroll,
                  onConfirm: (confirmed) => {
                    signal.removeEventListener('abort', onAbort);
                    setConfirmationRequest((current) =>
                      current === request ? null : current,
                    );
                    resolve(confirmed);
                  },
                };
                signal.addEventListener('abort', onAbort, { once: true });
                setConfirmationRequest(request);
              });
            const fullCommandContext: CommandContext = {
              ...commandContext,
              ui: {
                ...commandContext.ui,
                get history() {
                  return commandContext.ui.history;
                },
                addItem: addItemWithRecording,
                setPendingItem(item) {
                  if (abortController.signal.aborted) return;
                  commandPendingItem = item;
                  setPendingItem(item);
                },
                // A typed command's own submission marks the session busy
                // before its action runs, so the app-wide ref would refuse
                // idle-only commands (/branch, /cd, /fork, ...) every time.
                // A built-in dispatched by a submission that started idle
                // reads idle while that submission stays current.
                isIdleRef:
                  commandToExecute.kind === CommandKind.BUILT_IN &&
                  isCurrentSubmission
                    ? {
                        get current() {
                          return (
                            activeCommandRef.current === activeCommand &&
                            isCurrentSubmission()
                          );
                        },
                      }
                    : commandContext.ui.isIdleRef,
              },
              invocation: {
                raw: trimmed,
                name: commandToExecute.name,
                args,
                historyItemId: invocationItemId,
              },
              overwriteConfirmed,
              abortSignal: abortController.signal,
              confirmAction: (title) => requestConfirmation(title, true),
              beginCommit() {
                if (
                  activeCommandRef.current !== activeCommand ||
                  abortController.signal.aborted ||
                  !fullCommandContext.ui.isIdleRef.current
                ) {
                  return false;
                }
                activeCommand.committing = true;
                blockCancellation();
                return true;
              },
            };

            // If a one-time list is provided for a "Proceed" action, temporarily
            // augment the session allowlist for this single execution.
            if (oneTimeShellAllowlist && oneTimeShellAllowlist.size > 0) {
              fullCommandContext.session = {
                ...fullCommandContext.session,
                sessionShellAllowlist: new Set([
                  ...fullCommandContext.session.sessionShellAllowlist,
                  ...oneTimeShellAllowlist,
                ]),
              };
            }
            // Race the command action against the abort signal so that
            // ESC cancellation immediately unblocks the await chain.
            // Without this, commands like /compress whose underlying
            // operation (tryCompressChat) doesn't accept an AbortSignal
            // would keep submitQuery stuck until the operation completes.
            const abortPromise = new Promise<undefined>((resolve) => {
              abortController.signal.addEventListener(
                'abort',
                () => resolve(undefined),
                { once: true },
              );
            });
            if (commandToExecute.canCancel === false) blockCancellation();
            const result = abortController.signal.aborted
              ? undefined
              : await Promise.race([
                  commandToExecute.action(fullCommandContext, args),
                  abortPromise,
                ]);

            // If the command was cancelled via ESC while executing, skip result processing
            if (abortController.signal.aborted) {
              return { type: 'handled' };
            }

            if (result) {
              switch (result.type) {
                case 'tool':
                  return {
                    type: 'schedule_tool',
                    toolName: result.toolName,
                    toolArgs: result.toolArgs,
                    ...(result.restoreResponseBinding
                      ? {
                          restoreResponseBinding: result.restoreResponseBinding,
                        }
                      : {}),
                  };
                case 'message':
                  // Picker-shaped commands can still reject their arguments
                  // before opening a dialog. Keep those failures paired with
                  // the invocation in both live and reconstructed history.
                  revealHiddenInvocation();
                  if (result.messageType === 'info') {
                    addItemWithRecording(
                      { type: MessageType.INFO, text: result.content },
                      Date.now(),
                    );
                  } else if (result.messageType === 'warning') {
                    addItemWithRecording(
                      { type: MessageType.WARNING, text: result.content },
                      Date.now(),
                    );
                  } else {
                    addItemWithRecording(
                      { type: MessageType.ERROR, text: result.content },
                      Date.now(),
                    );
                  }
                  return { type: 'handled' };
                case 'goal_control': {
                  // A causeless result (a `status` read, or a `clear` when no
                  // Goal is active) emits no runtime broadcast, so it must render
                  // its own card even mid-turn. Mutations broadcast a GoalState
                  // event the active stream renders, so they defer to it while a
                  // turn is running.
                  const rendersHere =
                    result.cause === undefined ||
                    commandContext.ui.isIdleRef.current;
                  if (rendersHere) {
                    const snapshot = result.response.snapshot;
                    if (snapshot.goal || result.cause === 'clear') {
                      addItem(
                        {
                          type: MessageType.GOAL_STATE,
                          snapshot,
                          ...(result.cause ? { cause: result.cause } : {}),
                        },
                        Date.now(),
                      );
                    } else {
                      addMessage({
                        type: MessageType.INFO,
                        content: 'No Goal set.',
                        timestamp: new Date(),
                      });
                    }
                  }
                  return { type: 'handled' };
                }
                case 'dialog':
                  switch (result.dialog) {
                    case 'arena_start':
                      actions.openArenaDialog?.('start');
                      return { type: 'handled' };
                    case 'arena_select':
                      actions.openArenaDialog?.('select');
                      return { type: 'handled' };
                    case 'arena_stop':
                      actions.openArenaDialog?.('stop');
                      return { type: 'handled' };
                    case 'arena_status':
                      actions.openArenaDialog?.('status');
                      return { type: 'handled' };
                    case 'auth':
                      actions.openAuthDialog();
                      return { type: 'handled' };
                    case 'theme':
                      actions.openThemeDialog();
                      return { type: 'handled' };
                    case 'editor':
                      actions.openEditorDialog();
                      return { type: 'handled' };
                    case 'settings':
                      actions.openSettingsDialog();
                      return { type: 'handled' };
                    case 'statusline':
                      actions.openStatusLineDialog();
                      return { type: 'handled' };
                    case 'memory':
                      actions.openMemoryDialog();
                      return { type: 'handled' };
                    case 'model':
                      actions.openModelDialog({
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'fast-model':
                      actions.openModelDialog({
                        fastModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'advisor-model':
                      actions.openModelDialog({ advisorModelMode: true });
                      return { type: 'handled' };
                    case 'voice-model':
                      actions.openModelDialog({
                        voiceModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'vision-model':
                      actions.openModelDialog({
                        visionModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'compaction-model':
                      actions.openModelDialog({
                        compactionModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'video-model':
                    case 'image-model':
                      actions.openModelDialog({
                        ...(result.dialog === 'video-model'
                          ? { videoModelMode: true }
                          : { imageModelMode: true }),
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'trust':
                      actions.openTrustDialog();
                      return { type: 'handled' };
                    case 'permissions':
                      actions.openPermissionsDialog();
                      return { type: 'handled' };
                    case 'subagent_create':
                      actions.openSubagentCreateDialog();
                      return { type: 'handled' };
                    case 'subagent_list':
                      actions.openAgentsManagerDialog();
                      return { type: 'handled' };
                    case 'skills_manage':
                      actions.openSkillsManagerDialog();
                      return { type: 'handled' };
                    case 'mcp':
                      actions.openMcpDialog();
                      return { type: 'handled' };
                    case 'hooks':
                      actions.openHooksDialog();
                      return { type: 'handled' };
                    case 'stats':
                      actions.openStatsDialog();
                      return { type: 'handled' };
                    case 'approval-mode':
                      actions.openApprovalModeDialog();
                      return { type: 'handled' };
                    case 'effort':
                      actions.openEffortDialog();
                      return { type: 'handled' };
                    case 'output-style':
                      actions.openOutputStyleDialog();
                      return { type: 'handled' };
                    case 'resume':
                      if (result.sessionId) {
                        if (fullCommandContext.beginCommit?.() !== false) {
                          await actions.handleResume(result.sessionId);
                        }
                      } else {
                        actions.openResumeDialog(result.matchedSessions);
                      }
                      return { type: 'handled' };
                    case 'branch':
                      if (fullCommandContext.beginCommit?.() === false) {
                        return { type: 'handled' };
                      }
                      // Must be awaited: `/branch` swaps core + UI session
                      // state asynchronously, and a non-awaited call lets
                      // this dispatcher return `handled` while the swap is
                      // still in flight. A fast follow-up prompt could then
                      // interleave with the swap and be recorded against
                      // the wrong session.
                      await actions.handleBranch(result.name);
                      return { type: 'handled' };
                    case 'delete':
                      actions.openDeleteDialog();
                      return { type: 'handled' };
                    case 'extensions_manage':
                      actions.openExtensionsManagerDialog();
                      return { type: 'handled' };
                    case 'rewind':
                      actions.openRewindSelector(
                        commandToExecute.kind === CommandKind.BUILT_IN &&
                          commandToExecute.action === rewindCommand.action
                          ? 'slash-command'
                          : undefined,
                      );
                      return { type: 'handled' };
                    case 'artifacts':
                      actions.openArtifactsDialog();
                      return { type: 'handled' };
                    case 'diff':
                      actions.openDiffDialog();
                      return { type: 'handled' };
                    case 'help':
                      actions.openHelpDialog();
                      return { type: 'handled' };
                    default: {
                      const unhandled: never = result.dialog;
                      throw new Error(
                        `Unhandled slash command result: ${unhandled}`,
                      );
                    }
                  }
                case 'load_history': {
                  config?.getLlmClient()?.setHistory(result.clientHistory);
                  fullCommandContext.ui.clear();
                  result.history.forEach((item, index) => {
                    fullCommandContext.ui.addItem(item, index);
                  });
                  return { type: 'handled' };
                }

                case 'quit':
                  actions.quit(result.messages);
                  return { type: 'handled' };

                case 'submit_prompt': {
                  const commandInput = fullCommandContext.invocation;
                  let content = result.content;
                  const output = hasUserPromptExpansionHooks(config)
                    ? await config
                        .getHookSystem()
                        ?.fireUserPromptExpansionEvent(
                          commandInput?.name ?? '',
                          commandInput?.args ?? '',
                          serializeUserPromptExpansionPrompt(content),
                          abortController.signal,
                        )
                    : undefined;
                  if (abortController.signal.aborted) {
                    hasError = true;
                    return { type: 'handled' };
                  }
                  if (output) {
                    const blockingError = output.getBlockingError();
                    if (blockingError.blocked || output.shouldStopExecution()) {
                      hasError = true;
                      recordSkillCommandInvocation(false);
                      addMessage({
                        type: MessageType.ERROR,
                        content: formatUserPromptExpansionBlockedMessage(
                          blockingError.reason || output.getEffectiveReason(),
                        ),
                        timestamp: new Date(),
                      });
                      return { type: 'handled' };
                    }
                    content = appendUserPromptExpansionAdditionalContext(
                      content,
                      output.getAdditionalContext(),
                    );
                  }
                  invocation = skillInvocation(commandToExecute, trimmed);
                  invocationSentToModel = true;
                  if (invocationItemId !== undefined) {
                    debugLogger.debug(
                      `Marked slash command invocation as model-sent: /${resolvedCommandPath.join(
                        ' ',
                      )}`,
                    );
                    // React applies this update asynchronously. No same-turn
                    // logic reads the UI history classification; rewind/resume
                    // consumers observe it after state has rendered.
                    updateItem(invocationItemId, {
                      sentToModel: true,
                      ...(invocation && {
                        skillActivation: invocation.skillActivation,
                      }),
                      ...(invocationPromptId
                        ? { promptId: invocationPromptId }
                        : {}),
                    });
                  }
                  recordSkillCommandInvocation(true);
                  void recordAutoSkillCommandUsage(config, commandToExecute);
                  return {
                    type: 'submit_prompt',
                    ...(invocation && { skillInvocation: invocation }),
                    content,
                    onComplete: result.onComplete,
                    modelOverride: result.modelOverride,
                    refreshContextFilesOnWrite:
                      result.refreshContextFilesOnWrite,
                  };
                }
                case 'confirm_shell_commands': {
                  const { outcome, approvedCommands } = await new Promise<{
                    outcome: ToolConfirmationOutcome;
                    approvedCommands?: string[];
                  }>((resolve) => {
                    const request: ShellConfirmationRequest = {
                      commands: result.commandsToConfirm,
                      onConfirm: (
                        resolvedOutcome,
                        resolvedApprovedCommands,
                      ) => {
                        setShellConfirmationRequest((current) =>
                          current === request ? null : current,
                        );
                        resolve({
                          outcome: resolvedOutcome,
                          approvedCommands: resolvedApprovedCommands,
                        });
                      },
                    };
                    setShellConfirmationRequest(request);
                    void abortPromise.then(() =>
                      request.onConfirm(ToolConfirmationOutcome.Cancel),
                    );
                  });

                  if (
                    abortController.signal.aborted ||
                    outcome === ToolConfirmationOutcome.Cancel ||
                    !approvedCommands ||
                    approvedCommands.length === 0
                  ) {
                    return { type: 'handled' };
                  }

                  if (outcome === ToolConfirmationOutcome.ProceedAlways) {
                    setSessionShellAllowlist(
                      (prev) => new Set([...prev, ...approvedCommands]),
                    );
                  }

                  delegatedToRecursiveInvocation = true;
                  return await handleSlashCommand(
                    result.originalInvocation.raw,
                    // Pass the approved commands as a one-time grant for this execution.
                    new Set(approvedCommands),
                    undefined,
                    invocationItemId,
                    invocationPromptId,
                    isCurrentSubmission,
                    submissionSignal,
                  );
                }
                case 'confirm_action': {
                  const confirmed = await requestConfirmation(result.prompt);

                  if (abortController.signal.aborted) {
                    return { type: 'handled' };
                  }
                  if (!confirmed) {
                    addItemWithRecording(
                      {
                        type: MessageType.INFO,
                        text: 'Operation cancelled.',
                      },
                      Date.now(),
                    );
                    return { type: 'handled' };
                  }

                  delegatedToRecursiveInvocation = true;
                  return await handleSlashCommand(
                    result.originalInvocation.raw,
                    undefined,
                    true,
                    invocationItemId,
                    invocationPromptId,
                    isCurrentSubmission,
                    submissionSignal,
                  );
                }
                case 'stream_messages': {
                  // stream_messages is only used in ACP/Zed integration mode
                  // and should not be returned in interactive UI mode
                  throw new Error(
                    'stream_messages result type is not supported in interactive mode',
                  );
                }
                default: {
                  const unhandled: never = result;
                  throw new Error(
                    `Unhandled slash command result: ${unhandled}`,
                  );
                }
              }
            }

            return { type: 'handled' };
          } else if (commandToExecute.subCommands) {
            const helpText = `Command '/${commandToExecute.name}' requires a subcommand. Available:\n${commandToExecute.subCommands
              .map((sc) => `  - ${sc.name}: ${sc.description || ''}`)
              .join('\n')}`;
            addMessage({
              type: MessageType.INFO,
              content: helpText,
              timestamp: new Date(),
            });
            return { type: 'handled' };
          }
        }

        addMessage({
          type: MessageType.ERROR,
          content: `Unknown command: ${trimmed}`,
          timestamp: new Date(),
        });

        return { type: 'handled' };
      } catch (e: unknown) {
        if (abortController.signal.aborted) {
          return { type: 'handled' };
        }
        hasError = true;
        recordSkillCommandInvocation(false);
        if (config) {
          const event = makeSlashCommandEvent({
            command: resolvedCommandPath[0],
            subcommand,
            status: SlashCommandStatus.ERROR,
          });
          logSlashCommand(config, event);
        }
        addItemWithRecording(
          {
            type: MessageType.ERROR,
            text: sanitizeTerminalText(
              stripUnsafeCharacters(e instanceof Error ? e.message : String(e)),
            ),
          },
          Date.now(),
        );
        return { type: 'handled' };
      } finally {
        submissionSignal?.removeEventListener('abort', cancelFromSubmission);
        if (abortController.signal.aborted && commandPendingItem) {
          setPendingItem((item) => (item === commandPendingItem ? null : item));
        }
        if (config?.getChatRecordingService) {
          const chatRecorder = config.getChatRecordingService();
          const primaryCommand =
            resolvedCommandPath[0] ||
            trimmed.replace(/^[/?]/, '').split(/\s+/u)[0] ||
            trimmed;
          const privateBuiltin =
            commandToExecute?.kind === CommandKind.BUILT_IN &&
            isPrivateBuiltinSlashCommand(trimmed, primaryCommand);
          const shouldRecord =
            !delegatedToRecursiveInvocation &&
            !privateBuiltin &&
            !SLASH_COMMANDS_SKIP_RECORDING.has(primaryCommand);
          try {
            if (shouldRecord) {
              // A skill can still be interrupted before the user turn is recorded.
              chatRecorder?.recordSlashCommand(
                {
                  phase: 'invocation',
                  rawCommand: trimmed,
                  sentToModel: slashInvocationSentToModel(
                    invocationSentToModel,
                    invocation,
                    invocationPromptId,
                  ),
                  hiddenInvocation: hideInvocation,
                },
                ...(invocation && invocationPromptId
                  ? [invocationPromptId]
                  : []),
              );
              const outputItems = recordedItems
                .filter((item) => item.type !== 'user')
                .map(serializeHistoryItemForRecording);
              chatRecorder?.recordSlashCommand({
                phase: 'result',
                rawCommand: trimmed,
                outputHistoryItems: outputItems,
              });
            }
          } catch (recordError) {
            debugLogger.error(
              '[slashCommand] Failed to record slash command:',
              recordError,
            );
          }
        }
        if (
          config &&
          resolvedCommandPath[0] &&
          !hasError &&
          !delegatedToRecursiveInvocation
        ) {
          const event = makeSlashCommandEvent({
            command: resolvedCommandPath[0],
            subcommand,
            status: SlashCommandStatus.SUCCESS,
          });
          logSlashCommand(config, event);
        }
        if (activeCommandRef.current === activeCommand) {
          activeCommandRef.current = null;
          setCommandCancellationBlocked(false);
          setIsProcessing(false);
        }
      }
    },
    [
      config,
      settings,
      addItem,
      actions,
      availableCommands,
      commandContext,
      addMessage,
      setShellConfirmationRequest,
      setSessionShellAllowlist,
      setIsProcessing,
      setConfirmationRequest,
      updateItem,
      isCommandCancellationBlocked,
      isCommandCommitting,
    ],
  );

  return {
    handleSlashCommand,
    slashCommands: availableCommands,
    recentSlashCommands: recentCommands,
    pendingHistoryItems,
    btwItem,
    setBtwItem,
    cancelBtw,
    cancelSlashCommand,
    isCommandCancellationBlocked,
    isCommandCommitting,
    commandCancellationBlocked,
    commandContext,
    shellConfirmationRequest,
    confirmationRequest,
    // Exposed so dialogs (e.g. SkillsManagerDialog) can trigger a
    // CommandService rebuild without going through `commandContext.ui`,
    // which is plumbed only to slash-command actions, not arbitrary UI.
    reloadCommands,
  };
};
