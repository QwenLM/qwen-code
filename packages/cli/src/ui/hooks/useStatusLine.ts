/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { exec, type ChildProcess } from 'child_process';
import wrapAnsi from 'wrap-ansi';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  getReasoningEffortsForConfig,
  getReasoningForDisplay,
} from '../../acp-integration/model-configuration.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { UIState } from '../contexts/UIStateContext.js';
import type { SessionMetrics } from '../contexts/SessionContext.js';
import {
  aggregateModelTokens,
  buildStatusLinePresetData,
  buildStatusLinePresetLines,
  DEFAULT_STATUS_LINE_PRESET_CONFIG,
  formatModelWithReasoning,
  normalizeStatusLinePresetConfig,
  normalizeStatusLineText,
  type StatusLinePresetConfig,
  type StatusLinePresetData,
  type StatusLinePresetItemId,
} from '../statusLinePresets.js';
import { theme } from '../semantic-colors.js';

/**
 * Structured JSON input passed to the status line command via stdin.
 * This allows status line commands to display context-aware information
 * (model, token usage, session, etc.) without running extra queries.
 */
export interface StatusLineCommandInput {
  session_id: string;
  version: string;
  model: {
    display_name: string;
  };
  context_window: {
    context_window_size: number;
    used_percentage: number;
    remaining_percentage: number;
    current_usage: number;
    total_input_tokens: number;
    total_output_tokens: number;
  };
  workspace: {
    current_dir: string;
  };
  git?: {
    branch: string;
  };
  /**
   * Present when the session is inside an active worktree (created by
   * `enter_worktree`). Field names mirror claude-code's StatusLine payload
   * so users can share statusline scripts across both CLIs.
   */
  worktree?: {
    name: string;
    path: string;
    branch: string;
    original_cwd: string;
    original_branch: string;
  };
  metrics: {
    models: Record<
      string,
      {
        api: {
          total_requests: number;
          total_errors: number;
          total_latency_ms: number;
        };
        tokens: {
          prompt: number;
          completion: number;
          total: number;
          cached: number;
          thoughts: number;
        };
      }
    >;
    files: {
      total_lines_added: number;
      total_lines_removed: number;
    };
  };
  vim?: {
    mode: string;
  };
}

interface StatusLineCommandConfig {
  type: 'command';
  command: string;
  // Re-run the command every N seconds so external data (git branch, quota,
  // clock) stays fresh even when no Agent state changes. Values < 1 are
  // rejected in getStatusLineConfig to avoid flooding the CLI with execs.
  refreshInterval?: number;
  // When true, ANSI color codes in the command output are preserved as-is.
  // The renderer will not apply dimColor or theme color overrides.
  respectUserColors?: boolean;
  // When true, the built-in context usage indicator in the footer right
  // section is hidden. Useful when the statusline already shows context info.
  hideContextIndicator?: boolean;
}

// Preset items that already render context usage. When one of them is active
// the footer indicator would show the same information twice (issue #8695).
const CONTEXT_PRESET_ITEM_IDS = new Set<StatusLinePresetItemId>([
  'context-used',
  'context-remaining',
]);

/**
 * Resolves the tri-state `hideContextIndicator` setting:
 * - explicit `true`/`false` always wins, so users can force either behavior;
 * - when unset, a preset status line that already shows context usage hides
 *   the footer indicator to avoid duplicating it;
 * - callers can keep the automatic indicator when their layout may clip it;
 * - when unset for a `command` status line, the indicator stays visible — the
 *   command output is opaque, so we never guess what it contains.
 */
export function resolveHideContextIndicator(
  config: StatusLineConfig | undefined,
  isContextOverLimit = false,
  keepAutomaticIndicator = false,
): boolean {
  if (typeof config?.hideContextIndicator === 'boolean') {
    return config.hideContextIndicator;
  }
  if (isContextOverLimit || keepAutomaticIndicator) {
    return false;
  }
  if (config?.type === 'preset') {
    return config.items.some((item) => CONTEXT_PRESET_ITEM_IDS.has(item));
  }
  return false;
}

type StatusLineConfig = StatusLineCommandConfig | StatusLinePresetConfig;

const debugLog = createDebugLogger('STATUS_LINE');
// Footer's bottom row (hint/mode indicator) occupies 1 line, so the status
// line gets at most 2 to keep the total footer height at 3 rows max.
export const MAX_STATUS_LINES = 2;
const PULL_REQUEST_LOOKUP_COMMAND = 'gh pr view --json number --jq .number';

function parsePullRequestNumber(stdout: string): string | undefined {
  const prNumber = stdout.trim();
  return /^\d+$/.test(prNumber) ? prNumber : undefined;
}

function getStatusLineConfig(
  settings: LoadedSettings,
): StatusLineConfig | undefined {
  const raw = settings.merged.ui?.statusLine;
  // `null` explicitly disables the status line; `undefined` (unset) falls
  // through to the built-in default preset below so new users get useful
  // context out-of-the-box (issue #5789).
  if (raw === null) {
    return undefined;
  }
  if (raw === undefined) {
    return DEFAULT_STATUS_LINE_PRESET_CONFIG;
  }
  if (
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'command' &&
    'command' in raw &&
    typeof raw.command === 'string' &&
    raw.command.trim().length > 0
  ) {
    const config: StatusLineConfig = {
      type: 'command',
      command: raw.command,
    };
    if (
      typeof raw.refreshInterval === 'number' &&
      Number.isFinite(raw.refreshInterval) &&
      raw.refreshInterval >= 1
    ) {
      config.refreshInterval = raw.refreshInterval;
    }
    if (typeof raw.respectUserColors === 'boolean') {
      config.respectUserColors = raw.respectUserColors;
    }
    if (typeof raw.hideContextIndicator === 'boolean') {
      config.hideContextIndicator = raw.hideContextIndicator;
    }
    return config;
  }
  return normalizeStatusLinePresetConfig(raw);
}

function buildMetricsPayload(
  m: SessionMetrics,
): StatusLineCommandInput['metrics'] {
  const models: StatusLineCommandInput['metrics']['models'] = {};
  for (const [id, mm] of Object.entries(m.models)) {
    models[id] = {
      api: {
        total_requests: mm.api.totalRequests,
        total_errors: mm.api.totalErrors,
        total_latency_ms: mm.api.totalLatencyMs,
      },
      tokens: {
        prompt: mm.tokens.prompt,
        completion: mm.tokens.candidates,
        total: mm.tokens.total,
        cached: mm.tokens.cached,
        thoughts: mm.tokens.thoughts,
      },
    };
  }
  return {
    models,
    files: {
      total_lines_added: m.files.totalLinesAdded,
      total_lines_removed: m.files.totalLinesRemoved,
    },
  };
}

/**
 * Hook that executes a user-configured shell command and returns its output
 * for display in the status line. The command receives structured JSON context
 * via stdin.
 *
 * Updates are debounced (300ms) and triggered by state changes (model switch,
 * new messages, vim mode toggle) rather than blind polling. When the config
 * sets `refreshInterval` (seconds, >= 1), the command is additionally re-run
 * on a timer so external data (git branch, quota, clock) stays fresh even
 * when no Agent state has changed.
 */
export type StatusLineState = Pick<
  UIState,
  | 'sessionStats'
  | 'currentModel'
  | 'branchName'
  | 'activeWorktree'
  | 'streamingState'
  | 'statusLineConfigOverride'
  | 'statusLinePreviewConfig'
  | 'statusLineSettingsVersion'
>;

export function useStatusLineState(
  {
    settings,
    config,
    state: uiState,
    terminalWidth,
    vimMode,
  }: {
    settings: LoadedSettings;
    config: Config;
    state: StatusLineState;
    terminalWidth: number;
    vimMode?: string;
  },
  keepAutomaticContextIndicator = false,
  availableWidth?: number,
): {
  lines: string[];
  useThemeColors: boolean;
  respectUserColors: boolean;
  hideContextIndicator: boolean;
  /** Command output is opaque and may refresh on a timer, unlike a preset. */
  commandSourced?: boolean;
  reasoningSegment?: { text: string; effort: ReasoningEffort };
} {
  const settingsStatusLineConfig = getStatusLineConfig(settings);
  const statusLineConfigOverride = uiState.statusLineConfigOverride;
  const statusLineConfig =
    uiState.statusLinePreviewConfig ??
    (statusLineConfigOverride &&
    settingsStatusLineConfig &&
    statusLineConfigOverride.type === settingsStatusLineConfig.type
      ? statusLineConfigOverride
      : settingsStatusLineConfig);
  const statusLineCommand =
    !config.getShellExecutionSandbox?.() && statusLineConfig?.type === 'command'
      ? statusLineConfig.command
      : undefined;
  const statusLinePreset =
    statusLineConfig?.type === 'preset' ? statusLineConfig : undefined;
  const statusLineSettingsVersion = uiState.statusLineSettingsVersion ?? 0;
  const hasStatusLinePreset = statusLinePreset !== undefined;
  const statusLinePresetUseThemeColors =
    statusLinePreset?.useThemeColors ?? false;
  const statusLinePresetItemsKey = statusLinePreset?.items.join('\0') ?? '';
  const refreshInterval =
    statusLineConfig?.type === 'command'
      ? statusLineConfig.refreshInterval
      : undefined;

  const [output, setOutput] = useState<string[]>([]);
  const [presetData, setPresetData] = useState<StatusLinePresetData>();
  const [pullRequestNumber, setPullRequestNumber] = useState<
    string | undefined
  >(undefined);

  // Keep latest values in refs so the stable doUpdate callback can read them
  // without being recreated on every render.
  const uiStateRef = useRef(uiState);
  uiStateRef.current = uiState;
  const configRef = useRef(config);
  configRef.current = config;
  const vimModeRef = useRef(vimMode);
  vimModeRef.current = vimMode;
  const statusLineCommandRef = useRef(statusLineCommand);
  statusLineCommandRef.current = statusLineCommand;
  const statusLinePresetRef = useRef(statusLinePreset);
  statusLinePresetRef.current = statusLinePreset;
  const pullRequestNumberRef = useRef<string | undefined>(pullRequestNumber);
  pullRequestNumberRef.current = pullRequestNumber;

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  // Track previous trigger values to detect actual changes.
  // Initialized with current values so the state-change effect
  // does not fire redundantly on mount.
  const { sessionId, lastPromptTokenCount } = uiState.sessionStats;
  const { currentModel, branchName, activeWorktree, streamingState } = uiState;
  // Track only the slug — equality on the whole object would re-fire on
  // every render because `activeWorktree` is rebuilt by AppContainer's
  // useMemo each time the sidecar reloads.
  const worktreeSlug = activeWorktree?.slug;
  const totalToolCalls = uiState.sessionStats.metrics.tools.totalCalls;
  const totalLinesAdded = uiState.sessionStats.metrics.files.totalLinesAdded;
  const totalLinesRemoved =
    uiState.sessionStats.metrics.files.totalLinesRemoved;
  const effectiveVim = vimMode;
  // Reasoning effort lives on the content-generator config, not uiState, so it
  // isn't a natural render trigger. Track it as a string key so the status line
  // recomputes immediately when `/effort` changes it mid-session.
  const generationConfig = config.getContentGeneratorConfig();
  const reasoningConfig =
    generationConfig && getReasoningForDisplay(config, generationConfig);
  const reasoningEffortKey =
    reasoningConfig === false ? 'off' : (reasoningConfig?.effort ?? '');
  // The tier run inside the preset's model-with-reasoning item. The OpenTUI
  // footer uses it to make only that substring clickable; a command status
  // line has no such item, so it never yields a target.
  const reasoningEfforts = statusLinePreset?.items.includes(
    'model-with-reasoning',
  )
    ? getReasoningEffortsForConfig(config)
    : [];
  // Derive the click target from the same debounced snapshot that renders the
  // line. Reading the live config here makes the segment describe a tier the
  // footer has not painted yet, so the two can disagree for one debounce.
  const paintedReasoning =
    presetData?.reasoning && typeof presetData.reasoning === 'object'
      ? presetData.reasoning
      : undefined;
  const reasoningSegment =
    paintedReasoning?.effort &&
    // The displayed tier must be one the picker can preselect. A toggle-only
    // model (empty ladder) or a stale tier outside a narrower ladder stays
    // inert instead of opening a picker that would persist row 0.
    reasoningEfforts.includes(paintedReasoning.effort)
      ? {
          text: normalizeStatusLineText(
            formatModelWithReasoning(
              presetData?.modelDisplayName ?? '',
              paintedReasoning,
            ),
          ),
          effort: paintedReasoning.effort,
        }
      : undefined;
  const prevStateRef = useRef<{
    sessionId: string;
    promptTokenCount: number;
    currentModel: string;
    effectiveVim: string | undefined;
    branchName: string | undefined;
    worktreeSlug: string | undefined;
    totalToolCalls: number;
    totalLinesAdded: number;
    totalLinesRemoved: number;
    streamingState: string;
    reasoningEffortKey: string;
  }>({
    sessionId,
    promptTokenCount: lastPromptTokenCount,
    currentModel,
    effectiveVim,
    branchName,
    worktreeSlug,
    totalToolCalls,
    totalLinesAdded,
    totalLinesRemoved,
    streamingState,
    reasoningEffortKey,
  });

  // Guard: when true, the mount effect has already called doUpdate so the
  // command-change effect should skip its first run to avoid a double exec.
  const hasMountedRef = useRef(false);

  // Track the active child process so we can kill it on new updates / unmount.
  const activeChildRef = useRef<ChildProcess | undefined>(undefined);
  const generationRef = useRef(0);
  const pullRequestLookupChildRef = useRef<ChildProcess | undefined>(undefined);
  const pullRequestLookupGenerationRef = useRef(0);
  const pullRequestLookupKeyRef = useRef<string | undefined>(undefined);

  const updatePullRequestNumber = useCallback(
    (nextPullRequestNumber: string | undefined) => {
      if (pullRequestNumberRef.current === nextPullRequestNumber) {
        return;
      }
      pullRequestNumberRef.current = nextPullRequestNumber;
      setPullRequestNumber(nextPullRequestNumber);
    },
    [],
  );

  const clearPullRequestLookup = useCallback(() => {
    pullRequestLookupChildRef.current?.kill();
    pullRequestLookupChildRef.current = undefined;
    pullRequestLookupGenerationRef.current++;
    pullRequestLookupKeyRef.current = undefined;
    updatePullRequestNumber(undefined);
  }, [updatePullRequestNumber]);

  const ensurePullRequestNumber = useCallback(
    (
      preset: StatusLinePresetConfig,
      currentDir: string,
      branch: string | undefined,
    ) => {
      if (
        configRef.current.getShellExecutionSandbox?.() ||
        !preset.items.includes('pull-request-number') ||
        !branch
      ) {
        clearPullRequestLookup();
        return;
      }

      const lookupKey = `${currentDir}\0${branch}`;
      if (pullRequestLookupKeyRef.current === lookupKey) {
        return;
      }

      pullRequestLookupChildRef.current?.kill();
      pullRequestLookupChildRef.current = undefined;
      updatePullRequestNumber(undefined);

      const generation = ++pullRequestLookupGenerationRef.current;
      let child: ChildProcess;
      try {
        child = exec(
          PULL_REQUEST_LOOKUP_COMMAND,
          { cwd: currentDir, timeout: 2000, maxBuffer: 1024 },
          (error, stdout) => {
            if (
              generation !== pullRequestLookupGenerationRef.current ||
              pullRequestLookupKeyRef.current !== lookupKey
            ) {
              return;
            }
            pullRequestLookupChildRef.current = undefined;
            if (error) {
              debugLog.warn('statusline: gh pr view failed:', error.message);
              pullRequestLookupKeyRef.current = undefined;
              updatePullRequestNumber(undefined);
              return;
            }
            updatePullRequestNumber(parsePullRequestNumber(stdout));
          },
        );
      } catch (err) {
        debugLog.warn('statusline: gh pr view failed:', (err as Error).message);
        pullRequestLookupKeyRef.current = undefined;
        updatePullRequestNumber(undefined);
        return;
      }

      pullRequestLookupChildRef.current = child;
      pullRequestLookupKeyRef.current = lookupKey;
    },
    [clearPullRequestLookup, updatePullRequestNumber],
  );

  const doUpdate = useCallback(() => {
    const preset = statusLinePresetRef.current;
    const cmd = statusLineCommandRef.current;
    if (!preset && !cmd) {
      clearPullRequestLookup();
      setOutput([]);
      return;
    }

    const ui = uiStateRef.current;
    const cfg = configRef.current;
    const stats = ui.sessionStats;
    const m = stats.metrics;
    const contentGeneratorConfig = cfg.getContentGeneratorConfig();
    const contextWindowSize = contentGeneratorConfig?.contextWindowSize || 0;
    const modelDisplayName = ui.currentModel
      ? cfg.getModelsConfig().getModelDisplayName(ui.currentModel)
      : cfg.getModelDisplayName();
    const { totalInputTokens, totalOutputTokens } = aggregateModelTokens(m);

    if (preset) {
      if (activeChildRef.current) {
        activeChildRef.current.kill();
        activeChildRef.current = undefined;
        generationRef.current++;
      }

      const currentDir = cfg.getTargetDir();
      ensurePullRequestNumber(preset, currentDir, ui.branchName);

      const data = buildStatusLinePresetData({
        sessionId: stats.sessionId,
        version: cfg.getCliVersion(),
        modelDisplayName,
        reasoning:
          contentGeneratorConfig &&
          getReasoningForDisplay(cfg, contentGeneratorConfig),
        currentDir,
        branch: ui.branchName,
        pullRequestNumber: pullRequestNumberRef.current,
        contextWindowSize,
        currentUsage: stats.lastPromptTokenCount,
        totalInputTokens,
        totalOutputTokens,
        totalLinesAdded: m.files.totalLinesAdded,
        totalLinesRemoved: m.files.totalLinesRemoved,
        streamingState: ui.streamingState,
      });
      setPresetData(data);
      return;
    }

    clearPullRequestLookup();

    const usedPercentage =
      contextWindowSize > 0
        ? Math.min(
            100,
            Math.max(
              0,
              Math.round(
                (stats.lastPromptTokenCount / contextWindowSize) * 1000,
              ) / 10,
            ),
          )
        : 0;

    const input: StatusLineCommandInput = {
      session_id: stats.sessionId,
      version: cfg.getCliVersion() || 'unknown',
      model: {
        display_name: modelDisplayName,
      },
      context_window: {
        context_window_size: contextWindowSize,
        used_percentage: usedPercentage,
        remaining_percentage: Math.round((100 - usedPercentage) * 10) / 10,
        current_usage: stats.lastPromptTokenCount,
        total_input_tokens: totalInputTokens,
        total_output_tokens: totalOutputTokens,
      },
      workspace: {
        current_dir: cfg.getTargetDir(),
      },
      ...(ui.branchName && {
        git: {
          branch: ui.branchName,
        },
      }),
      ...(ui.activeWorktree && {
        worktree: {
          name: ui.activeWorktree.slug,
          path: ui.activeWorktree.path,
          branch: ui.activeWorktree.branch,
          original_cwd: ui.activeWorktree.originalCwd,
          original_branch: ui.activeWorktree.originalBranch,
        },
      }),
      metrics: buildMetricsPayload(m),
      ...(vimModeRef.current !== undefined && {
        vim: { mode: vimModeRef.current },
      }),
    };

    // Kill the previous child process if still running.
    if (activeChildRef.current) {
      activeChildRef.current.kill();
      activeChildRef.current = undefined;
    }

    // Bump generation so earlier in-flight callbacks are ignored.
    const gen = ++generationRef.current;

    // exec() can throw synchronously: libuv reports a handful of spawn
    // errors (EACCES, ENOENT, …) via the async 'error' event, but anything
    // else — including EBADF, reported on macOS Node 22 in issue #3264 — is
    // thrown from ChildProcess.spawn. Without this guard the throw escapes
    // the setTimeout callback and crashes the CLI as uncaughtException.
    let child: ChildProcess;
    try {
      child = exec(
        cmd!,
        { cwd: cfg.getTargetDir(), timeout: 5000, maxBuffer: 1024 * 10 },
        (error, stdout) => {
          if (gen !== generationRef.current) return; // stale
          activeChildRef.current = undefined;
          const nextLines =
            !error && stdout
              ? stdout
                  .replace(/\r?\n$/, '')
                  .split(/\r?\n/)
                  .filter(Boolean)
                  .slice(0, MAX_STATUS_LINES)
              : [];
          // Skip the state update if the output is unchanged — avoids a
          // Footer re-render each periodic tick, which cuts wasted work
          // and reduces the window for Ink to miscount rows in narrow
          // terminals when `refreshInterval` runs at 1s (see #3383).
          setOutput((prev) => {
            if (
              prev.length === nextLines.length &&
              prev.every((v, i) => v === nextLines[i])
            ) {
              return prev;
            }
            return nextLines;
          });
        },
      );
    } catch (err) {
      debugLog.error('statusline exec error:', (err as Error).message);
      setOutput([]);
      return;
    }

    activeChildRef.current = child;

    // Pass structured JSON context via stdin.
    // Guard against EPIPE if the child exits before we finish writing.
    if (child.stdin) {
      child.stdin.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
          debugLog.error('statusline stdin error:', err.message);
        }
      });
      child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    }
  }, [clearPullRequestLookup, ensurePullRequestNumber]);

  const scheduleUpdate = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      doUpdate();
    }, 300);
  }, [doUpdate]);

  // Trigger update when meaningful state changes
  useEffect(() => {
    if (!statusLineCommand && !hasStatusLinePreset) {
      // Command removed — kill any in-flight process and discard callbacks.
      activeChildRef.current?.kill();
      activeChildRef.current = undefined;
      generationRef.current++;
      pullRequestLookupChildRef.current?.kill();
      pullRequestLookupChildRef.current = undefined;
      pullRequestLookupGenerationRef.current++;
      pullRequestLookupKeyRef.current = undefined;
      updatePullRequestNumber(undefined);
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      setOutput([]);
      return;
    }

    const prev = prevStateRef.current;
    if (
      sessionId !== prev.sessionId ||
      lastPromptTokenCount !== prev.promptTokenCount ||
      currentModel !== prev.currentModel ||
      effectiveVim !== prev.effectiveVim ||
      branchName !== prev.branchName ||
      worktreeSlug !== prev.worktreeSlug ||
      totalToolCalls !== prev.totalToolCalls ||
      totalLinesAdded !== prev.totalLinesAdded ||
      totalLinesRemoved !== prev.totalLinesRemoved ||
      streamingState !== prev.streamingState ||
      reasoningEffortKey !== prev.reasoningEffortKey
    ) {
      prev.sessionId = sessionId;
      prev.promptTokenCount = lastPromptTokenCount;
      prev.currentModel = currentModel;
      prev.effectiveVim = effectiveVim;
      prev.branchName = branchName;
      prev.worktreeSlug = worktreeSlug;
      prev.totalToolCalls = totalToolCalls;
      prev.totalLinesAdded = totalLinesAdded;
      prev.totalLinesRemoved = totalLinesRemoved;
      prev.streamingState = streamingState;
      prev.reasoningEffortKey = reasoningEffortKey;
      scheduleUpdate();
    }
  }, [
    statusLineCommand,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    sessionId,
    lastPromptTokenCount,
    currentModel,
    effectiveVim,
    branchName,
    worktreeSlug,
    totalToolCalls,
    totalLinesAdded,
    totalLinesRemoved,
    streamingState,
    reasoningEffortKey,
    scheduleUpdate,
    updatePullRequestNumber,
  ]);

  // File edits made during a turn bypass in-memory settings; reload the user
  // scope on idle, then re-render only if ui.statusLine changed.
  const [settingsReloadKey, setSettingsReloadKey] = useState(0);
  const prevStreamingForReloadRef = useRef(streamingState);
  useEffect(() => {
    const prev = prevStreamingForReloadRef.current;
    prevStreamingForReloadRef.current = streamingState;
    if (prev !== streamingState && streamingState === 'idle') {
      const before = JSON.stringify(settings.merged.ui?.statusLine);
      settings.reloadScopeFromDisk(SettingScope.User);
      const after = JSON.stringify(settings.merged.ui?.statusLine);
      if (before !== after) {
        setSettingsReloadKey((k) => k + 1);
      }
    }
  }, [streamingState, settings]);

  // Re-execute immediately when the command itself changes (hot reload).
  // Skip the first run — the mount effect below already handles it.
  useEffect(() => {
    if (!hasMountedRef.current) return;
    if (statusLineCommand || hasStatusLinePreset) {
      // Clear any pending debounce so we don't get a redundant second run.
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      doUpdate();
    }
    // Cleanup when command is removed is handled by the state-change effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    statusLineCommand,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    settingsReloadKey,
  ]);

  // Re-render preset output once the async GitHub PR lookup returns.
  useEffect(() => {
    if (!hasMountedRef.current || !hasStatusLinePreset) return;
    scheduleUpdate();
  }, [
    pullRequestNumber,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    scheduleUpdate,
  ]);

  // Periodic refresh — re-run the command every `refreshInterval` seconds.
  // The tick yields if a previous exec is still running: unlike state-change
  // triggers (which legitimately need to preempt stale data), the periodic
  // tick exists only to keep external data fresh, so killing an in-flight
  // child would starve commands that run longer than `refreshInterval` and
  // the statusline would never update. The 5s exec timeout still caps the
  // wait, and state-change triggers still go through `doUpdate` directly.
  useEffect(() => {
    if (!statusLineCommand || !refreshInterval) return;
    const timer = setInterval(() => {
      if (activeChildRef.current) return;
      doUpdate();
    }, refreshInterval * 1000);
    return () => {
      clearInterval(timer);
    };
  }, [statusLineCommand, refreshInterval, doUpdate]);

  // Initial execution + cleanup
  useEffect(() => {
    hasMountedRef.current = true;
    const genRef = generationRef;
    const debounceRef = debounceTimerRef;
    const childRef = activeChildRef;
    const pullRequestChildRef = pullRequestLookupChildRef;
    const pullRequestGenerationRef = pullRequestLookupGenerationRef;
    doUpdate();
    return () => {
      // Kill active child process and invalidate callbacks
      childRef.current?.kill();
      childRef.current = undefined;
      genRef.current++;
      pullRequestChildRef.current?.kill();
      pullRequestChildRef.current = undefined;
      pullRequestGenerationRef.current++;
      if (debounceRef.current !== undefined) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lines = statusLinePreset
    ? presetData
      ? buildStatusLinePresetLines(statusLinePreset, presetData, theme)
      : []
    : output;

  return {
    lines,
    commandSourced: statusLineConfig?.type === 'command',
    reasoningSegment,
    useThemeColors: statusLinePreset?.useThemeColors === true,
    respectUserColors:
      statusLineConfig?.type === 'command' &&
      statusLineConfig.respectUserColors === true,
    hideContextIndicator: resolveHideContextIndicator(
      statusLineConfig,
      uiState.sessionStats.lastPromptTokenCount >
        (config.getContentGeneratorConfig()?.contextWindowSize ?? Infinity),
      keepAutomaticContextIndicator ||
        lines.some(
          (line) =>
            wrapAnsi(line, Math.max(1, availableWidth ?? terminalWidth - 4), {
              trim: false,
              hard: true,
            }).split('\n').length > MAX_STATUS_LINES,
        ),
    ),
  };
}
