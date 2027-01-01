/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { MouseTarget } from '../shared/MouseTarget.js';
import { t } from '../../../i18n/index.js';
import {
  EXTENSIONS_TABS,
  type ExtensionsTab,
  type ExtensionsTabDef,
} from './types.js';

interface TabBarProps {
  tabs: ExtensionsTabDef[];
  activeTab: ExtensionsTab;
  /** When false, the "tab to cycle" hint is dimmed to signal it is locked. */
  canSwitch: boolean;
  onSelectTab?: (tab: ExtensionsTab) => void;
}

// Literal t() calls keep the labels extractable for translation.
function tabLabel(id: ExtensionsTab): string {
  switch (id) {
    case EXTENSIONS_TABS.DISCOVER:
      return t('Discover');
    case EXTENSIONS_TABS.INSTALLED:
      return t('Installed');
    case EXTENSIONS_TABS.SOURCES:
      return t('Sources');
    default:
      return id;
  }
}

export const TabBar = ({
  tabs,
  activeTab,
  canSwitch,
  onSelectTab,
}: TabBarProps) => {
  const activeTheme = themeManager.getActiveTheme();
  const activeTabBg =
    activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#ECEAF8'
        : '#252236';
  const hoverBg =
    theme.background.surface ??
    (activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#EFEFF2'
        : '#242428');
  return (
    <Box>
      {tabs.map((tab) => {
        const isActive = tab.id === activeTab;
        return (
          <Box key={tab.id} marginRight={2}>
            <MouseTarget
              isActive={canSwitch && Boolean(onSelectTab)}
              onClick={() => onSelectTab?.(tab.id)}
            >
              {({ hovered }) =>
                isActive ? (
                  <Text
                    bold
                    backgroundColor={activeTabBg}
                    color={theme.text.primary}
                    wrap="truncate-end"
                  >
                    <Text color={theme.text.accent}>{'▏'}</Text>
                    {` ${tabLabel(tab.id)} `}
                  </Text>
                ) : (
                  <Text
                    color={hovered ? theme.text.primary : theme.text.secondary}
                    backgroundColor={hovered ? hoverBg : undefined}
                    wrap="truncate-end"
                  >
                    {` ${tabLabel(tab.id)} `}
                  </Text>
                )
              }
            </MouseTarget>
          </Box>
        );
      })}
      <Text
        color={theme.text.secondary}
        dimColor={!canSwitch}
        wrap="truncate-end"
      >
        {t('(Tab / ←→ to switch)')}
      </Text>
    </Box>
  );
};
