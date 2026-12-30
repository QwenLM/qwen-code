/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState } from 'react';
import { Box, Text } from 'ink';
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
import { pickAsciiArtTier } from '../utils/customBanner.js';
import { formatShortContextFileLabel } from '../utils/system-notice.js';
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
const LOGO_SHADOW_GLYPHS = /^[╔╗╚╝═║╠╣╦╩╬─│┌┐└┘]+$/;

function splitLogoLineRuns(
  line: string,
): Array<{ text: string; isShadow: boolean }> {
  const runs: Array<{ text: string; isShadow: boolean }> = [];
  const regex = /([╔╗╚╝═║╠╣╦╩╬─│┌┐└┘]+|[^╔╗╚╝═║╠╣╦╩╬─│┌┐└┘]+)/g;
  for (const match of line.matchAll(regex)) {
    const text = match[0];
    runs.push({ text, isShadow: LOGO_SHADOW_GLYPHS.test(text) });
  }
  return runs;
}

function StructuredLogo({ logo }: { logo: string }) {
  const lines = logo.replace(/^\n/, '').replace(/\n$/, '').split('\n');
  const activeTheme = themeManager.getActiveTheme();
  const shadowColor =
    activeTheme.name === 'NoColor'
      ? theme.ui.comment
      : activeTheme.type === 'light'
        ? '#8E84BF'
        : '#685D9C';
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, idx) => (
        <Text key={idx}>
          {splitLogoLineRuns(line).map((run, runIdx) => (
            <Text
              key={runIdx}
              color={run.isShadow ? shadowColor : theme.text.primary}
            >
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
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
  const [contextExpanded, setContextExpanded] = useState(false);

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
        <Text color={theme.border.default}>{'─'.repeat(dividerWidth)}</Text>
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
        <StructuredLogo logo={displayLogo} />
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
          <StructuredLogo logo={displayLogo} />
        </Box>
      )}
      {infoPanel}
    </Box>
  );
};
