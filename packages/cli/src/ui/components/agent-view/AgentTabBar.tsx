/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentTabBar — horizontal tab strip for in-process agent views.
 *
 * Rendered at the top of the terminal whenever in-process agents are registered.
 *
 * On the main tab, Left/Right switch tabs when the input buffer is empty.
 * On agent tabs, the tab bar uses an exclusive-focus model:
 *   - Down arrow at the input's bottom edge focuses the tab bar
 *   - Left/Right switch tabs only when the tab bar is focused
 *   - Up arrow: on Main with bg sub-agents → live agent panel; otherwise
 *     (agent tab, or no roster) → input. Typing also returns focus to input.
 *   - Down arrow: descends into the background-tasks pill when one is shown
 *     (a bg task / workflow is active); otherwise a no-op — the tab bar is
 *     then the bottom of the focus chain
 *
 * Tab indicators:  running,  idle/completed,  failed,  cancelled
 */

import { Box, Text } from 'ink';
import { useState, useEffect, useCallback } from 'react';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import {
  useAgentViewState,
  useAgentViewActions,
  type RegisteredAgent,
} from '../../contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { isLiveAgentPanelVisibleEntry } from '../background-view/liveAgentPanelVisibility.js';

// ─── Status Indicators ──────────────────────────────────────

function statusIndicator(agent: RegisteredAgent): {
  symbol: string;
  color: string;
} {
  const status = agent.interactiveAgent.getStatus();
  switch (status) {
    case AgentStatus.RUNNING:
    case AgentStatus.INITIALIZING:
      return { symbol: '\u25CF', color: theme.status.warning }; // ● running
    case AgentStatus.IDLE:
      return { symbol: '\u25CF', color: theme.status.success }; // ● idle (ready)
    case AgentStatus.COMPLETED:
      return { symbol: '\u2713', color: theme.status.success }; // ✓ completed
    case AgentStatus.FAILED:
      return { symbol: '\u2717', color: theme.status.error }; // ✗ failed
    case AgentStatus.CANCELLED:
      return { symbol: '\u25CB', color: theme.text.secondary }; // ○ cancelled
    default:
      return { symbol: '\u25CB', color: theme.text.secondary }; // ○ fallback
  }
}

// ─── Component ──────────────────────────────────────────────

export const AgentTabBar: React.FC = () => {
  const { activeView, agents, agentShellFocused, agentTabBarFocused } =
    useAgentViewState();
  const { switchToNext, switchToPrevious, setAgentTabBarFocused } =
    useAgentViewActions();
  const { entries: bgEntries } = useBackgroundTaskViewState();
  const { setLivePanelFocused, setPillFocused } =
    useBackgroundTaskViewActions();
  const { embeddedShellFocused } = useUIState();
  // An open right-click menu owns the arrow keys. KeypressContext broadcasts to
  // every subscriber and discards return values, so the overlay cannot consume
  // a key for us — without this the tab bar keeps switching tabs (remounting
  // the active tab, away from a teammate awaiting approval) and keeps releasing
  // its own focus under the menu, and nothing restores it afterwards.
  const { menu: contextMenu } = useContextMenu();
  const hasVisibleBgAgentRoster = () =>
    bgEntries.some((e) => isLiveAgentPanelVisibleEntry(e, Date.now()));

  useKeypress(
    (key) => {
      if (embeddedShellFocused || agentShellFocused) return;
      if (!agentTabBarFocused) return;

      if (key.name === 'left') {
        switchToPrevious();
      } else if (key.name === 'right') {
        switchToNext();
      } else if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        setAgentTabBarFocused(false);
        // On Main, ascend to the live agent panel above the tab bar. On agent
        // tabs the panel isn't rendered, so ↑ just returns to the composer
        // (keeping AgentComposer's ↓/↑ round-trip symmetric).
        if (activeView === 'main' && hasVisibleBgAgentRoster()) {
          setLivePanelFocused(true);
        }
      } else if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        // The tab bar is normally the bottom of the chain (input → panel →
        // tab bar; the panel is reached via ↑). But when the background-tasks
        // pill is also shown (a bg task / workflow is active), ↓ descends one
        // more step into the pill so it stays keyboard-reachable even with an
        // Arena roster present — completing the chain BackgroundTasksPill.tsx
        // documents (Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog). Match
        // InputPrompt's descendFromComposer pill branch: shown ⇔ bgEntries > 0.
        if (bgEntries.length > 0) {
          setAgentTabBarFocused(false);
          setPillFocused(true);
        }
      } else if (
        key.sequence &&
        key.sequence.length === 1 &&
        !key.ctrl &&
        !key.meta
      ) {
        // Printable character → return focus to input (key falls through
        // to BaseTextInput's useKeypress and gets typed normally)
        setAgentTabBarFocused(false);
      }
    },
    { isActive: contextMenu === null },
  );

  // Subscribe to STATUS_CHANGE events from all agents so the tab bar
  // re-renders when an agent's status transitions (e.g. RUNNING → COMPLETED).
  // Without this, status indicators would be stale until the next unrelated render.
  const [, setTick] = useState(0);
  const forceRender = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const [, agent] of agents) {
      const emitter = agent.interactiveAgent.getEventEmitter();
      if (emitter) {
        emitter.on(AgentEventType.STATUS_CHANGE, forceRender);
        cleanups.push(() =>
          emitter.off(AgentEventType.STATUS_CHANGE, forceRender),
        );
      }
    }
    return () => cleanups.forEach((fn) => fn());
  }, [agents, forceRender]);

  const isFocused = agentTabBarFocused;

  // Navigation hint varies by context
  const hint = isFocused ? '\u2190/\u2192 switch  \u2191 input' : '\u2193 tabs';

  return (
    <Box flexDirection="row" paddingX={1}>
      {/* Main tab */}
      <Box marginRight={1}>
        <Text
          bold={activeView === 'main'}
          dimColor={!isFocused && activeView !== 'main'}
          backgroundColor={
            activeView === 'main' ? theme.text.accent : undefined
          }
          color={
            activeView === 'main'
              ? theme.background.primary
              : theme.text.secondary
          }
        >
          {' Main '}
        </Text>
      </Box>

      {/* Separator */}
      <Text dimColor={!isFocused} color={theme.border.default}>
        {'\u2502'}
      </Text>

      {/* Agent tabs */}
      {[...agents.entries()].map(([agentId, agent]) => {
        const isActive = activeView === agentId;
        const { symbol, color: indicatorColor } = statusIndicator(agent);
        const activeTheme = themeManager.getActiveTheme();
        const activeTabBg =
          activeTheme.name === 'NoColor'
            ? undefined
            : activeTheme.type === 'light'
              ? '#ECEAF8'
              : '#252236';

        return (
          <Box key={agentId} marginLeft={1}>
            {isActive ? (
              <Text
                bold
                backgroundColor={activeTabBg}
                color={theme.text.primary}
              >
                <Text color={theme.text.accent}>{'▏'}</Text>
                {` ${agent.modelId} `}
              </Text>
            ) : (
              <Text
                dimColor={!isFocused}
                color={agent.color || theme.text.secondary}
              >
                {` ${agent.modelId} `}
              </Text>
            )}
            <Text dimColor={!isFocused} color={indicatorColor}>
              {` ${symbol}`}
            </Text>
          </Box>
        );
      })}

      {/* Navigation hint */}
      <Box marginLeft={2}>
        <Text color={theme.text.secondary}>{hint}</Text>
      </Box>
    </Box>
  );
};
