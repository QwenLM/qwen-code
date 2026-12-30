/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import Gradient from 'ink-gradient';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { theme } from '../semantic-colors.js';
import { themeManager } from '../themes/theme-manager.js';
import { shortAsciiLogo } from './AsciiArt.js';
import {
  getAsciiArtWidth,
  getCachedStringWidth,
  truncateToWidth,
} from '../utils/textUtils.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useOptionalKeypressContext } from '../contexts/KeypressContext.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { getRenderableGradientColors } from '../utils/gradientUtils.js';
import { pickAsciiArtTier } from '../utils/customBanner.js';
import { formatShortContextFileLabel } from '../utils/system-notice.js';
import {
  computeHairlineReveal,
  computeSpecularLogoRowColors,
  ENTRANCE_FRAME_MS,
  ENTRANCE_STEPS,
  isUserKeyInterrupt,
  markLaunchEntrancePlayed,
  shouldPlayLaunchEntrance,
} from '../utils/launch-entrance.js';
import { MouseTarget } from './shared/MouseTarget.js';
import { t } from '../../i18n/index.js';
import { formatVersionLabel } from '../../utils/version.js';

/**
 * Auth display type for the Header component.
 * Simplified representation of authentication method shown to users.
 */
export enum AuthDisplayType {
  QWEN_OAUTH = 'qwen_oauth',
  CODING_PLAN = 'coding_plan',
  API_KEY = 'api_key',
  UNKNOWN = 'unknown',
}

function formatAuthDisplayType(
  authDisplayType?: AuthDisplayType | string,
): string {
  if (!authDisplayType || !authDisplayType.trim()) {
    return t('Unknown');
  }

  const value = authDisplayType.trim();
  switch (value) {
    case AuthDisplayType.QWEN_OAUTH:
      return t('Qwen OAuth');
    case AuthDisplayType.CODING_PLAN:
      return t('Coding Plan');
    case AuthDisplayType.API_KEY:
      return t('API Key');
    case AuthDisplayType.UNKNOWN:
      return t('Unknown');
    default:
      return authDisplayType;
  }
}

interface HeaderProps {
  customAsciiArt?: { small?: string; large?: string };
  customBannerTitle?: string;
  customBannerSubtitle?: string;
  version: string;
  authDisplayType?: AuthDisplayType | string;
  subscriptionPlan?: 'plus' | 'pro';
  model: string;
  workingDirectory: string;
  contextFiles?: readonly string[];
  onModelClick?: () => void;
}

const META_LABEL_WIDTH = 9;

function GradientLogo({
  logo,
  entranceProgress = 1,
}: {
  logo: string;
  entranceProgress?: number;
}) {
  const trimmed = logo.replace(/^\n/, '').replace(/\n$/, '');
  const activeTheme = themeManager.getActiveTheme();
  const gradientColors = getRenderableGradientColors(theme.ui.gradient, [
    theme.text.secondary,
    theme.text.link,
    theme.text.accent,
  ]);
  if (
    entranceProgress < 1 &&
    gradientColors &&
    activeTheme.name !== 'NoColor'
  ) {
    const lines = trimmed.split('\n');
    const isLight = activeTheme.type === 'light';
    return (
      <Box flexDirection="column" flexShrink={0}>
        {lines.map((line, li) => {
          const chars = [...line];
          const colors = computeSpecularLogoRowColors(
            gradientColors,
            chars.length,
            li,
            entranceProgress,
            isLight,
          );
          if (!colors) {
            return <Text key={li}>{line}</Text>;
          }
          return (
            <Text key={li}>
              {chars.map((ch, ci) => (
                <Text key={ci} color={colors[ci]}>
                  {ch}
                </Text>
              ))}
            </Text>
          );
        })}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" flexShrink={0}>
      {gradientColors ? (
        <Gradient colors={gradientColors}>
          <Text>{trimmed}</Text>
        </Gradient>
      ) : (
        <Text>{trimmed}</Text>
      )}
    </Box>
  );
}

export const Header: React.FC<HeaderProps> = ({
  customAsciiArt,
  customBannerTitle,
  customBannerSubtitle,
  version,
  authDisplayType,
  subscriptionPlan,
  model,
  workingDirectory,
  contextFiles = [],
  onModelClick,
}) => {
  const { columns: terminalWidth } = useTerminalSize();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const isVpMode = useVirtualViewport();
  const keypressContext = useOptionalKeypressContext();
  const [contextExpanded, setContextExpanded] = useState(false);
  const [entranceStep, setEntranceStep] = useState<number>(() => {
    const activeTheme = themeManager.getActiveTheme();
    return shouldPlayLaunchEntrance({
      screenReader: isScreenReaderEnabled,
      noColor: activeTheme.name === 'NoColor',
      isStaticFallback: !isVpMode,
    })
      ? 0
      : ENTRANCE_STEPS;
  });
  const isAnimatingEntrance = entranceStep < ENTRANCE_STEPS;
  const entranceProgress = Math.min(1, entranceStep / ENTRANCE_STEPS);

  useEffect(() => {
    if (!isAnimatingEntrance) return;
    const timer = setInterval(() => {
      setEntranceStep((step) => {
        if (step + 1 >= ENTRANCE_STEPS) {
          clearInterval(timer);
          markLaunchEntrancePlayed();
          return ENTRANCE_STEPS;
        }
        return step + 1;
      });
    }, ENTRANCE_FRAME_MS);
    return () => clearInterval(timer);
  }, [isAnimatingEntrance]);

  useEffect(() => {
    if (!isAnimatingEntrance || !keypressContext) return;
    const onKey = (key: Parameters<typeof isUserKeyInterrupt>[0]) => {
      if (!isUserKeyInterrupt(key)) return;
      markLaunchEntrancePlayed();
      setEntranceStep(ENTRANCE_STEPS);
    };
    keypressContext.subscribe(onKey);
    return () => keypressContext.unsubscribe(onKey);
  }, [isAnimatingEntrance, keypressContext]);

  const formattedAuthType = formatAuthDisplayType(authDisplayType);
  const versionLabel = formatVersionLabel(version);

  const containerMarginX = 2;
  const logoGap = 3;
  const minInfoWidth = 38;
  const availableTerminalWidth = Math.max(
    0,
    terminalWidth - containerMarginX * 2,
  );

  const hasCustomAsciiArt = Boolean(
    customAsciiArt?.small || customAsciiArt?.large,
  );
  const customTier = pickAsciiArtTier(
    customAsciiArt?.small,
    customAsciiArt?.large,
    availableTerminalWidth,
    logoGap,
    minInfoWidth,
    getAsciiArtWidth,
  );
  const displayLogo = hasCustomAsciiArt ? (customTier ?? '') : shortAsciiLogo;
  const logoWidth = getAsciiArtWidth(displayLogo);
  const showSideBySide =
    displayLogo !== '' &&
    availableTerminalWidth >= logoWidth + logoGap + minInfoWidth;
  const showStackedLogo =
    displayLogo !== '' &&
    !showSideBySide &&
    availableTerminalWidth >= logoWidth;

  const infoContentWidth = showSideBySide
    ? Math.max(0, availableTerminalWidth - logoWidth - logoGap)
    : availableTerminalWidth;
  const valueWidth = Math.max(8, infoContentWidth - META_LABEL_WIDTH);

  const isSubscription = authDisplayType === 'Qwen Subscription';
  const subscriptionLabel = subscriptionPlan
    ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} · Qwen Subscription`
    : 'Qwen Subscription';
  const authValue = isSubscription ? subscriptionLabel : formattedAuthType;

  const modelHint = '  /model';
  const showModelHint =
    getCachedStringWidth(model) + getCachedStringWidth(modelHint) <= valueWidth;

  const tildeifiedPath = tildeifyPath(workingDirectory);
  const shortenedPath = shortenPath(tildeifiedPath, Math.max(3, valueWidth));
  const displayPath =
    valueWidth <= 0
      ? ''
      : shortenedPath.length > valueWidth
        ? shortenedPath.slice(0, valueWidth)
        : shortenedPath;

  const contextShortLabels = contextFiles.map((file) =>
    formatShortContextFileLabel(file, workingDirectory),
  );
  const contextSummaryRaw = contextShortLabels.join(' · ');
  const contextSummary = truncateToWidth(
    contextSummaryRaw,
    Math.max(6, valueWidth - 3),
  );

  const dividerWidth = Math.max(0, Math.min(infoContentWidth, 44));
  const hairline = computeHairlineReveal(dividerWidth, entranceProgress);

  const infoPanel = (
    <Box flexDirection="column" flexGrow={1} minWidth={0}>
      <Text wrap="truncate-end">
        <Text bold color={theme.text.primary}>
          {customBannerTitle ? customBannerTitle : 'Qwen Code'}
        </Text>
        <Text color={theme.ui.comment}>{`  ${versionLabel}`}</Text>
      </Text>
      {customBannerSubtitle && (
        <Text color={theme.text.secondary} wrap="truncate-end">
          {customBannerSubtitle}
        </Text>
      )}
      {dividerWidth > 0 && (
        <Text color={theme.border.default}>
          {'─'.repeat(hairline.drawn)}
          {hairline.trail > 0 ? ' '.repeat(hairline.trail) : ''}
        </Text>
      )}
      <Box flexDirection="row">
        <Box width={META_LABEL_WIDTH} flexShrink={0}>
          <Text color={theme.ui.comment}>model</Text>
        </Box>
        <MouseTarget isActive={Boolean(onModelClick)} onClick={onModelClick}>
          {({ hovered }) => (
            <Text
              wrap="truncate-end"
              backgroundColor={hovered ? theme.background.surface : undefined}
            >
              <Text
                color={hovered ? theme.text.accent : theme.text.primary}
                underline={hovered}
              >
                {truncateToWidth(model, valueWidth)}
              </Text>
              {showModelHint && (
                <Text color={hovered ? theme.text.accent : theme.ui.comment}>
                  {modelHint}
                </Text>
              )}
            </Text>
          )}
        </MouseTarget>
      </Box>
      <Box flexDirection="row">
        <Box width={META_LABEL_WIDTH} flexShrink={0}>
          <Text color={theme.ui.comment}>auth</Text>
        </Box>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {truncateToWidth(authValue, valueWidth)}
        </Text>
      </Box>
      <Box flexDirection="row">
        <Box width={META_LABEL_WIDTH} flexShrink={0}>
          <Text color={theme.ui.comment}>cwd</Text>
        </Box>
        <Text color={theme.ui.comment} wrap="truncate-end">
          {displayPath}
        </Text>
      </Box>
      {contextFiles.length > 0 && (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Box width={META_LABEL_WIDTH} flexShrink={0}>
              <Text color={theme.ui.comment}>context</Text>
            </Box>
            <MouseTarget onClick={() => setContextExpanded((v) => !v)}>
              {({ hovered }) => (
                <Text
                  wrap="truncate-end"
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  <Text
                    color={hovered ? theme.text.primary : theme.text.secondary}
                  >
                    {contextSummary}
                  </Text>
                  <Text color={hovered ? theme.text.accent : theme.ui.comment}>
                    {contextExpanded ? ' ▾' : ' ▸'}
                  </Text>
                </Text>
              )}
            </MouseTarget>
          </Box>
          {contextExpanded &&
            contextFiles.map((filePath) => (
              <Box key={filePath} paddingLeft={META_LABEL_WIDTH}>
                <Text color={theme.ui.comment} wrap="truncate-end">
                  {truncateToWidth(tildeifyPath(filePath), valueWidth)}
                </Text>
              </Box>
            ))}
        </Box>
      )}
    </Box>
  );

  if (showSideBySide) {
    return (
      <Box
        flexDirection="row"
        alignItems="center"
        marginX={containerMarginX}
        marginBottom={1}
        width={availableTerminalWidth}
      >
        <GradientLogo logo={displayLogo} entranceProgress={entranceProgress} />
        <Box width={logoGap} flexShrink={0} />
        {infoPanel}
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      marginX={containerMarginX}
      marginBottom={1}
      width={availableTerminalWidth}
    >
      {showStackedLogo && (
        <Box marginBottom={1}>
          <GradientLogo
            logo={displayLogo}
            entranceProgress={entranceProgress}
          />
        </Box>
      )}
      {infoPanel}
    </Box>
  );
};
