/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import {
  DialogSizeProvider,
  useDialogSize,
} from '../../contexts/DialogSizeContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useBatchSafeCursor } from '../../opentui/batch-cursor.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { SettingScope } from '../../../config/settings.js';
import type {
  HookDefinition,
  HookConfig,
  SessionHookEntry,
} from '@qwen-code/qwen-code-core';
import {
  HooksConfigSource,
  HOOKS_CONFIG_FIELDS,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type {
  HooksManagementDialogProps,
  HookEventDisplayInfo,
  HookConfigDisplayInfo,
} from './types.js';
import { HOOKS_MANAGEMENT_STEPS } from './types.js';
import { addConfigToMatcherGroup, getAllConfigs } from './matcherGrouping.js';
import { HooksListStep } from './HooksListStep.js';
import { HookDetailStep } from './HookDetailStep.js';
import { HookMatcherDetailStep } from './HookMatcherDetailStep.js';
import { HookConfigDetailStep } from './HookConfigDetailStep.js';
import { HooksDisabledStep } from './HooksDisabledStep.js';
import {
  DISPLAY_HOOK_EVENTS,
  getTranslatedSourceDisplayMap,
  createEmptyHookEventInfo,
  supportsMatchers,
} from './constants.js';
import { t } from '../../../i18n/index.js';
import {
  computeHookKey,
  disabledEntryUnion,
  originalEventDefinitions,
  toDisplayableHookConfig,
} from '../../../config/hook-management.js';
import { inspectHookHealth } from '../../../config/hook-health.js';
import { toggleHookFromDialog } from './hook-toggle.js';

const debugLogger = createDebugLogger('HOOKS_DIALOG');

function isValidHookConfig(config: unknown): config is HookConfig {
  if (typeof config !== 'object' || config === null || !('type' in config)) {
    return false;
  }
  const obj = config as Record<string, unknown>;
  if (obj['type'] === 'command') {
    return 'command' in obj && typeof obj['command'] === 'string';
  }
  if (obj['type'] === 'http') {
    return 'url' in obj && typeof obj['url'] === 'string';
  }
  if (obj['type'] === 'function') {
    return 'callback' in obj && typeof obj['callback'] === 'function';
  }
  if (obj['type'] === 'prompt') {
    return 'prompt' in obj && typeof obj['prompt'] === 'string';
  }
  return false;
}

function isValidHookDefinition(def: unknown): def is HookDefinition {
  if (typeof def !== 'object' || def === null) {
    return false;
  }
  const obj = def as Record<string, unknown>;
  if (!('hooks' in obj) || !Array.isArray(obj['hooks'])) {
    return false;
  }
  for (const hook of obj['hooks']) {
    if (!isValidHookConfig(hook)) {
      return false;
    }
  }
  if ('matcher' in obj && typeof obj['matcher'] !== 'string') {
    return false;
  }
  if ('sequential' in obj && typeof obj['sequential'] !== 'boolean') {
    return false;
  }
  return true;
}

function isValidHooksRecord(hooks: unknown): hooks is Record<string, unknown> {
  if (typeof hooks !== 'object' || hooks === null) {
    return false;
  }
  const record = hooks as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (HOOKS_CONFIG_FIELDS.includes(key)) {
      continue;
    }
    if (!Array.isArray(value)) {
      return false;
    }
  }
  return true;
}

function getValidHookDefinitions(
  hooksRecord: Record<string, unknown>,
  eventName: string,
): Array<{ def: HookDefinition; index: number }> {
  const value = hooksRecord[eventName];
  if (!Array.isArray(value)) {
    return [];
  }
  const result: Array<{ def: HookDefinition; index: number }> = [];
  value.forEach((def, index) => {
    if (isValidHookDefinition(def)) {
      result.push({ def, index });
    } else {
      debugLogger.warn(
        `Skipping invalid hook definition for ${eventName}:`,
        def,
      );
    }
  });
  return result;
}

export function HooksManagementDialog({
  onClose,
}: HooksManagementDialogProps): React.JSX.Element {
  const config = useConfig();
  const settings = useSettings();
  const { columns: width, rows, isDialog } = useDialogSize();
  const boxWidth = width - 4;

  const disableAllHooks = config?.getDisableAllHooks() ?? false;

  const [navigationStack, setNavigationStack] = useState<string[]>([
    disableAllHooks
      ? HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED
      : HOOKS_MANAGEMENT_STEPS.HOOKS_LIST,
  ]);
  const [selectedHookIndex, setSelectedHookIndex] = useState<number>(-1);
  const [selectedMatcherIndex, setSelectedMatcherIndex] = useState<number>(-1);
  const [selectedConfigIndex, setSelectedConfigIndex] = useState<number>(-1);
  const [listSelectedIndex, setListSelectedIndex] = useState<number>(0);
  const {
    cursor: detailSelectedIndex,
    cursorRef: detailSelectedIndexRef,
    setCursor: setDetailSelectedCursor,
  } = useBatchSafeCursor();
  const {
    cursor: matcherSelectedIndex,
    cursorRef: matcherSelectedIndexRef,
    setCursor: setMatcherSelectedCursor,
  } = useBatchSafeCursor();
  const [hooks, setHooks] = useState<HookEventDisplayInfo[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [toggleNotice, setToggleNotice] = useState<{
    hookKey: string;
    text: string;
  } | null>(null);
  const [toggleRequestVersion, setToggleRequestVersion] = useState(0);
  const pendingTogglesRef = useRef<HookConfigDisplayInfo[]>([]);
  const toggleInFlightRef = useRef(false);
  const toggleViewGenerationRef = useRef(0);
  const renderedToggleViewGeneration = toggleViewGenerationRef.current;

  const currentStep =
    navigationStack[navigationStack.length - 1] ||
    HOOKS_MANAGEMENT_STEPS.HOOKS_LIST;

  const selectedHook = useMemo(() => {
    if (selectedHookIndex >= 0 && selectedHookIndex < hooks.length) {
      return hooks[selectedHookIndex];
    }
    return null;
  }, [hooks, selectedHookIndex]);

  const selectedMatcher = useMemo(() => {
    if (
      selectedHook &&
      selectedMatcherIndex >= 0 &&
      selectedMatcherIndex < selectedHook.matcherGroups.length
    ) {
      return selectedHook.matcherGroups[selectedMatcherIndex];
    }
    return null;
  }, [selectedHook, selectedMatcherIndex]);

  useKeypress(
    (key) => {
      if (isLoading || loadError) {
        if (key.name === 'escape') {
          onClose();
        }
        return;
      }

      if (
        (key.name === 'd' || key.name === 'space') &&
        !key.ctrl &&
        !key.meta &&
        toggleTarget !== null
      ) {
        void handleToggleSelected();
        return;
      }

      switch (currentStep) {
        case HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED:
          if (key.name === 'escape') {
            onClose();
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOKS_LIST:
          if (keyMatchers[Command.SELECTION_UP](key)) {
            setListSelectedIndex((prev) => Math.max(0, prev - 1));
          } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
            setListSelectedIndex((prev) =>
              Math.min(hooks.length - 1, prev + 1),
            );
          } else if (key.name === 'return') {
            if (hooks.length > 0 && listSelectedIndex >= 0) {
              toggleViewGenerationRef.current++;
              setSelectedHookIndex(listSelectedIndex);
              setSelectedMatcherIndex(-1);
              setSelectedConfigIndex(-1);
              setDetailSelectedCursor(0);
              setMatcherSelectedCursor(0);
              setNavigationStack((prev) => [
                ...prev,
                HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL,
              ]);
            }
          } else if (key.name === 'escape') {
            onClose();
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          } else if (selectedHook) {
            const matcherMode = supportsMatchers(selectedHook.event);
            if (matcherMode) {
              if (selectedHook.matcherGroups.length === 0) {
                break;
              }
              if (keyMatchers[Command.SELECTION_UP](key)) {
                setDetailSelectedCursor(
                  Math.max(0, detailSelectedIndexRef.current - 1),
                );
              } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
                setDetailSelectedCursor(
                  Math.min(
                    selectedHook.matcherGroups.length - 1,
                    detailSelectedIndexRef.current + 1,
                  ),
                );
              } else if (key.name === 'return') {
                toggleViewGenerationRef.current++;
                setSelectedMatcherIndex(detailSelectedIndexRef.current);
                setMatcherSelectedCursor(0);
                setSelectedConfigIndex(-1);
                setNavigationStack((prev) => [
                  ...prev,
                  HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL,
                ]);
              }
            } else {
              const flatConfigs = getAllConfigs(selectedHook);
              if (flatConfigs.length === 0) {
                break;
              }
              if (keyMatchers[Command.SELECTION_UP](key)) {
                setDetailSelectedCursor(
                  Math.max(0, detailSelectedIndexRef.current - 1),
                );
              } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
                setDetailSelectedCursor(
                  Math.min(
                    flatConfigs.length - 1,
                    detailSelectedIndexRef.current + 1,
                  ),
                );
              } else if (key.name === 'return') {
                toggleViewGenerationRef.current++;
                setSelectedMatcherIndex(-1);
                setSelectedConfigIndex(detailSelectedIndexRef.current);
                setNavigationStack((prev) => [
                  ...prev,
                  HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL,
                ]);
              }
            }
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          } else if (selectedMatcher && selectedMatcher.configs.length > 0) {
            if (keyMatchers[Command.SELECTION_UP](key)) {
              setMatcherSelectedCursor(
                Math.max(0, matcherSelectedIndexRef.current - 1),
              );
            } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
              setMatcherSelectedCursor(
                Math.min(
                  selectedMatcher.configs.length - 1,
                  matcherSelectedIndexRef.current + 1,
                ),
              );
            } else if (key.name === 'return') {
              toggleViewGenerationRef.current++;
              setSelectedConfigIndex(matcherSelectedIndexRef.current);
              setNavigationStack((prev) => [
                ...prev,
                HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL,
              ]);
            }
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          }
          break;

        default:
          break;
      }
    },
    { isActive: true },
  );

  const fetchHooksData = useCallback((): HookEventDisplayInfo[] => {
    if (!config) return [];

    const userSettings = settings.forScope(SettingScope.User).settings;
    const workspaceSettings = settings.forScope(
      SettingScope.Workspace,
    ).settings;

    const sourceDisplayMap = getTranslatedSourceDisplayMap();
    const globalDisabled = disabledEntryUnion(settings, HooksConfigSource.User);
    const projectDisabled = disabledEntryUnion(
      settings,
      HooksConfigSource.Project,
    );
    const userOriginalSettings = settings.forScope(SettingScope.User)
      ?.originalSettings as Record<string, unknown> | undefined;
    const workspaceOriginalSettings = settings.forScope(SettingScope.Workspace)
      ?.originalSettings as Record<string, unknown> | undefined;

    const result: HookEventDisplayInfo[] = [];

    const originalHookAt = (
      originalDefinitions: readonly unknown[],
      defIndex: number,
      hookIndex: number,
    ): Record<string, unknown> | undefined => {
      const originalDefinition = originalDefinitions[defIndex];
      if (
        typeof originalDefinition !== 'object' ||
        originalDefinition === null ||
        Array.isArray(originalDefinition)
      ) {
        return undefined;
      }
      const rawHooks = (originalDefinition as Record<string, unknown>)['hooks'];
      if (!Array.isArray(rawHooks)) return undefined;
      const candidate: unknown = rawHooks[hookIndex];
      return typeof candidate === 'object' &&
        candidate !== null &&
        !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : undefined;
    };

    for (const eventName of DISPLAY_HOOK_EVENTS) {
      const hookInfo = createEmptyHookEventInfo(eventName);
      const groupByMatcher = supportsMatchers(eventName);

      // Key, health and persisted switch for one row, shared by every source
      // below so a hook reads the same wherever it is defined.
      const identity = (
        matcher: string | undefined,
        hookConfig: HookConfig,
        source: HooksConfigSource,
        rawHook?: Record<string, unknown>,
        trustGated?: boolean,
      ): Pick<
        HookConfigDisplayInfo,
        'hookKey' | 'health' | 'disabledByList' | 'disabledByConfig' | 'config'
      > => {
        const normalized = toDisplayableHookConfig(hookConfig);
        const hookKey = computeHookKey(hookConfig, eventName, matcher, rawHook);
        const disabledEntries =
          source === HooksConfigSource.Project || trustGated === true
            ? projectDisabled
            : globalDisabled;
        const disabledByConfig =
          'enabled' in hookConfig &&
          (hookConfig as { enabled?: unknown }).enabled === false;
        return {
          config: normalized,
          hookKey,
          health: inspectHookHealth(hookConfig),
          disabledByList:
            disabledEntries.has(hookKey) ||
            (normalized.name !== undefined &&
              normalized.name !== '' &&
              disabledEntries.has(normalized.name)),
          ...(disabledByConfig ? { disabledByConfig: true } : {}),
        };
      };

      const userSettingsRecord = userSettings as Record<string, unknown>;
      const userHooksRaw = userSettingsRecord?.['hooks'];
      if (isValidHooksRecord(userHooksRaw)) {
        const userOriginalDefs = originalEventDefinitions(
          userOriginalSettings,
          eventName,
        );
        const userDefs = getValidHookDefinitions(userHooksRaw, eventName);
        for (const { def, index: defIndex } of userDefs) {
          def.hooks.forEach((hookConfig, hookIndex) => {
            addConfigToMatcherGroup(
              hookInfo,
              def.matcher,
              def.sequential,
              {
                source: HooksConfigSource.User,
                sourceDisplay: sourceDisplayMap[HooksConfigSource.User],
                enabled: true,
                ...identity(
                  def.matcher,
                  hookConfig,
                  HooksConfigSource.User,
                  originalHookAt(userOriginalDefs, defIndex, hookIndex),
                ),
              },
              groupByMatcher,
            );
          });
        }
      }

      const workspaceSettingsRecord = workspaceSettings as Record<
        string,
        unknown
      >;
      const workspaceHooksRaw = workspaceSettingsRecord?.['hooks'];
      if (isValidHooksRecord(workspaceHooksRaw)) {
        const workspaceOriginalDefs = originalEventDefinitions(
          workspaceOriginalSettings,
          eventName,
        );
        const workspaceDefs = getValidHookDefinitions(
          workspaceHooksRaw,
          eventName,
        );
        for (const { def, index: defIndex } of workspaceDefs) {
          def.hooks.forEach((hookConfig, hookIndex) => {
            addConfigToMatcherGroup(
              hookInfo,
              def.matcher,
              def.sequential,
              {
                source: HooksConfigSource.Project,
                sourceDisplay: sourceDisplayMap[HooksConfigSource.Project],
                // Match the execution accessor: pending/rejected withholds;
                // otherwise the block runs exactly when getProjectHooks()
                // serves it (approved, or explicitly trusted, or headless).
                enabled:
                  !config.isProjectHooksPendingApproval() &&
                  config.getProjectHooks() !== undefined,
                rejected: config.isProjectHooksRejected(),
                ...identity(
                  def.matcher,
                  hookConfig,
                  HooksConfigSource.Project,
                  originalHookAt(workspaceOriginalDefs, defIndex, hookIndex),
                ),
              },
              groupByMatcher,
            );
          });
        }
      }

      const extensions = config.getExtensions() || [];
      for (const extension of extensions) {
        if (extension.isActive && extension.hooks?.[eventName]) {
          const extensionHooks = extension.hooks[eventName];
          if (Array.isArray(extensionHooks)) {
            for (const def of extensionHooks) {
              if (isValidHookDefinition(def)) {
                for (const hookConfig of def.hooks) {
                  addConfigToMatcherGroup(
                    hookInfo,
                    def.matcher,
                    def.sequential,
                    {
                      source: HooksConfigSource.Extensions,
                      sourceDisplay: extension.displayName ?? extension.name,
                      sourcePath: extension.path,
                      enabled: true,
                      ...identity(
                        def.matcher,
                        hookConfig,
                        HooksConfigSource.Extensions,
                      ),
                    },
                    groupByMatcher,
                  );
                }
              }
            }
          }
        }
      }

      const hookSystem = config.getHookSystem();
      if (hookSystem) {
        const sessionId = config.getSessionId();
        if (sessionId) {
          const sessionHooksManager = hookSystem.getSessionHooksManager();
          const allSessionHooks =
            sessionHooksManager.getAllSessionHooks(sessionId);

          const eventSessionHooks = allSessionHooks.filter(
            (hook: SessionHookEntry) => hook.eventName === eventName,
          );

          for (const sessionHook of eventSessionHooks) {
            addConfigToMatcherGroup(
              hookInfo,
              sessionHook.matcher,
              sessionHook.sequential,
              {
                source: HooksConfigSource.Session,
                sourceDisplay: t('Session (temporary)'),
                enabled: true,
                ...identity(
                  sessionHook.matcher,
                  sessionHook.config as HookConfig,
                  HooksConfigSource.Session,
                  undefined,
                  sessionHook.trustGated === true,
                ),
              },
              groupByMatcher,
            );
          }
        }
      }

      result.push(hookInfo);
    }

    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshToken is an invalidation trigger: a toggle wrote the settings in place, so the rows must be re-read without a new settings identity
  }, [config, settings, refreshToken]);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);
    try {
      debugLogger.debug('Fetching hooks data for dialog');
      const hooksData = fetchHooksData();
      debugLogger.debug('Hooks data fetched:', hooksData.length, 'events');
      if (!cancelled) {
        setHooks(hooksData);
      }
    } catch (error) {
      if (!cancelled) {
        debugLogger.error('Error loading hooks:', error);
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load hooks',
        );
      }
    } finally {
      if (!cancelled) {
        setIsLoading(false);
      }
    }
    return () => {
      cancelled = true;
    };
  }, [fetchHooksData]);

  const handleNavigateBack = useCallback(() => {
    toggleViewGenerationRef.current++;
    setNavigationStack((prev) => {
      if (prev.length <= 1) {
        onClose();
        return prev;
      }
      return prev.slice(0, -1);
    });
  }, [onClose]);

  const selectedConfig = useMemo(() => {
    if (!selectedHook) return null;
    if (!supportsMatchers(selectedHook.event)) {
      const flatConfigs = getAllConfigs(selectedHook);
      if (
        selectedConfigIndex >= 0 &&
        selectedConfigIndex < flatConfigs.length
      ) {
        return flatConfigs[selectedConfigIndex];
      }
      return null;
    }
    if (
      selectedMatcher &&
      selectedConfigIndex >= 0 &&
      selectedConfigIndex < selectedMatcher.configs.length
    ) {
      return selectedMatcher.configs[selectedConfigIndex];
    }
    return null;
  }, [selectedHook, selectedMatcher, selectedConfigIndex]);

  /** The single hook the current step has selected, when it has one. */
  const toggleTarget = useMemo((): HookConfigDisplayInfo | null => {
    if (!selectedHook) return null;
    if (currentStep === HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL) {
      return selectedConfig;
    }
    if (currentStep === HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL) {
      return selectedMatcher?.configs[matcherSelectedIndex] ?? null;
    }
    if (
      currentStep === HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL &&
      !supportsMatchers(selectedHook.event)
    ) {
      return getAllConfigs(selectedHook)[detailSelectedIndex] ?? null;
    }
    return null;
  }, [
    currentStep,
    selectedHook,
    selectedMatcher,
    selectedConfig,
    matcherSelectedIndex,
    detailSelectedIndex,
  ]);

  const handleToggleSelected = useCallback(() => {
    if (renderedToggleViewGeneration !== toggleViewGenerationRef.current) {
      return;
    }
    const target =
      currentStep === HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL
        ? (selectedMatcher?.configs[matcherSelectedIndexRef.current] ?? null)
        : currentStep === HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL &&
            selectedHook &&
            !supportsMatchers(selectedHook.event)
          ? (getAllConfigs(selectedHook)[detailSelectedIndexRef.current] ??
            null)
          : toggleTarget;
    if (!target?.hookKey) return;
    pendingTogglesRef.current.push(target);
    setToggleRequestVersion((prev) => prev + 1);
  }, [
    toggleTarget,
    currentStep,
    selectedHook,
    selectedMatcher,
    detailSelectedIndexRef,
    matcherSelectedIndexRef,
    renderedToggleViewGeneration,
  ]);

  // Capture each intent's selection, then apply queued writes one at a time.
  // A notice belongs to the selection that produced it: leaving the hook
  // clears it, so returning later does not resurrect a stale outcome.
  useEffect(() => {
    setToggleNotice(null);
  }, [toggleTarget?.hookKey]);

  useEffect(() => {
    if (toggleInFlightRef.current) return;
    const target = pendingTogglesRef.current.shift();
    if (!target?.hookKey) return;
    toggleInFlightRef.current = true;
    const hookKey = target.hookKey;
    void (async () => {
      try {
        const notice = await toggleHookFromDialog(config, settings, {
          key: hookKey,
          ...(target.config.name !== undefined
            ? { name: target.config.name }
            : {}),
          source: target.source,
          session: target.source === HooksConfigSource.Session,
          ...(target.disabledByConfig ? { configDisabled: true } : {}),
        });
        setRefreshToken((prev) => prev + 1);
        setToggleNotice({ hookKey, text: notice });
      } catch (error) {
        setToggleNotice({
          hookKey,
          text: t('Failed to toggle hook: {{error}}', {
            error: error instanceof Error ? error.message : String(error),
          }),
        });
      } finally {
        toggleInFlightRef.current = false;
        if (pendingTogglesRef.current.length > 0) {
          setToggleRequestVersion((prev) => prev + 1);
        }
      }
    })();
  }, [toggleRequestVersion, settings, config]);

  const configuredHooksCount = useMemo(
    () =>
      hooks.reduce(
        (sum, hook) =>
          sum + hook.matcherGroups.reduce((s, g) => s + g.configs.length, 0),
        0,
      ),
    [hooks],
  );

  const renderContent = () => {
    if (currentStep === HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED) {
      return <HooksDisabledStep configuredHooksCount={configuredHooksCount} />;
    }

    if (isLoading) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text color={theme.text.secondary}>{t('Loading hooks...')}</Text>
        </Box>
      );
    }

    if (loadError) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text color={theme.status.error}>{t('Error loading hooks:')}</Text>
          <Text color={theme.text.secondary}>{loadError}</Text>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('Press Escape to close')}
            </Text>
          </Box>
        </Box>
      );
    }

    switch (currentStep) {
      case HOOKS_MANAGEMENT_STEPS.HOOKS_LIST:
        return (
          <HooksListStep
            hooks={hooks}
            selectedIndex={listSelectedIndex}
            hooksReloadable={Boolean(config?.getHookSystem())}
          />
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL:
        if (selectedHook) {
          return (
            <HookDetailStep
              hook={selectedHook}
              selectedIndex={detailSelectedIndex}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>{t('No hook selected')}</Text>
          </Box>
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL:
        if (selectedHook && selectedMatcher) {
          return (
            <HookMatcherDetailStep
              hookEvent={selectedHook}
              matcherGroup={selectedMatcher}
              selectedIndex={matcherSelectedIndex}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>{t('No matcher selected')}</Text>
          </Box>
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL:
        if (selectedHook && selectedConfig) {
          return (
            <HookConfigDetailStep
              hookEvent={selectedHook}
              hookConfig={selectedConfig}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>
              {t('No hook config selected')}
            </Text>
          </Box>
        );

      default:
        return null;
    }
  };

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      width={boxWidth}
      paddingX={1}
      paddingY={1}
    >
      <DialogSizeProvider
        value={
          isDialog
            ? {
                columns: Math.max(1, boxWidth - 4),
                rows: Math.max(1, rows - 4),
              }
            : null
        }
      >
        {renderContent()}
        {toggleNotice && toggleTarget?.hookKey === toggleNotice.hookKey ? (
          <Box marginTop={1} paddingX={1}>
            <Text color={theme.text.secondary}>{toggleNotice.text}</Text>
          </Box>
        ) : null}
      </DialogSizeProvider>
    </Box>
  );
}
