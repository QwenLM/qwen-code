/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { theme } from '../semantic-colors.js';
import { getAsciiArtWidth, getCachedStringWidth } from '../utils/textUtils.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { pickAsciiArtTier } from '../utils/customBanner.js';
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
  /**
   * Width-aware override for the logo column. Each tier is a sanitized
   * ASCII string; the renderer picks `large` when it fits, then `small`,
   * then falls through to the default Qwen logo. Either tier may be
   * omitted: a missing tier simply skips that step.
   */
  customAsciiArt?: { small?: string; large?: string };
  /**
   * Sanitized replacement for the bold ">_ Qwen Code" title in the info
   * panel. The version suffix is always appended. When undefined or empty
   * the default title is used; the leading `>_` glyph is part of the
   * default brand and is dropped when a custom title is set.
   */
  customBannerTitle?: string;
  /**
   * Sanitized subtitle string rendered between the title and the
   * auth/model line. When undefined the existing blank spacer row is
   * preserved so unset users see the same layout as before.
   */
  customBannerSubtitle?: string;
  version: string;
  authDisplayType?: AuthDisplayType | string;
  subscriptionPlan?: 'plus' | 'pro';
  model: string;
  workingDirectory: string;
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
}) => {
  const { columns: terminalWidth } = useTerminalSize();

  const formattedAuthType = formatAuthDisplayType(authDisplayType);
  const versionLabel = formatVersionLabel(version);

  const containerMarginX = 2;
  const logoGap = 2;
  const minInfoWidth = 40;
  const availableTerminalWidth = Math.max(
    0,
    terminalWidth - containerMarginX * 2,
  );

  // Only render ASCII art when explicitly configured via customAsciiArt;
  // default welcome header stays a compact 3-line borderless block.
  const customTier = pickAsciiArtTier(
    customAsciiArt?.small,
    customAsciiArt?.large,
    availableTerminalWidth,
    logoGap,
    minInfoWidth,
    getAsciiArtWidth,
  );
  const displayLogo = customTier ?? '';
  const logoWidth = getAsciiArtWidth(displayLogo);
  const showLogo =
    displayLogo !== '' &&
    availableTerminalWidth >= logoWidth + logoGap + minInfoWidth;

  const infoContentWidth = showLogo
    ? Math.max(0, availableTerminalWidth - logoWidth - logoGap)
    : availableTerminalWidth;
  const isSubscription = authDisplayType === 'Qwen Subscription';
  const subscriptionPlanPrefix = subscriptionPlan
    ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} | `
    : '';
  const authModelText = isSubscription
    ? `${subscriptionPlanPrefix}[Qwen Subscription] ${model}`
    : `${formattedAuthType} | ${model}`;
  const modelHintText = ' (/model to change)';
  const showModelHint =
    infoContentWidth > 0 &&
    getCachedStringWidth(authModelText + modelHintText) <= infoContentWidth;

  const tildeifiedPath = tildeifyPath(workingDirectory);
  const shortenedPath = shortenPath(
    tildeifiedPath,
    Math.max(3, infoContentWidth),
  );
  const displayPath =
    infoContentWidth <= 0
      ? ''
      : shortenedPath.length > infoContentWidth
        ? shortenedPath.slice(0, infoContentWidth)
        : shortenedPath;

  return (
    <Box
      flexDirection="row"
      alignItems="center"
      marginX={containerMarginX}
      width={availableTerminalWidth}
    >
      {showLogo && (
        <>
          <Box flexShrink={0}>
            <Text color={theme.text.secondary}>{displayLogo}</Text>
          </Box>
          <Box width={logoGap} />
        </>
      )}

      <Box flexDirection="column" flexGrow={1} minWidth={0}>
        <Text wrap="truncate-end">
          <Text bold color={theme.text.primary}>
            {customBannerTitle ? customBannerTitle : 'Qwen Code'}
          </Text>
          <Text color={theme.text.secondary}> ({versionLabel})</Text>
        </Text>
        {customBannerSubtitle && (
          <Text color={theme.text.secondary} wrap="truncate-end">
            {customBannerSubtitle}
          </Text>
        )}
        <Text color={theme.text.secondary} wrap="truncate-end">
          {authModelText}
          {showModelHint ? modelHintText : ''}
        </Text>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {displayPath}
        </Text>
      </Box>
    </Box>
  );
};
