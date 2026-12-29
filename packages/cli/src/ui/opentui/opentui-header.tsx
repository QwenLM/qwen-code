/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI header banner — visual-parity restore of the ink `AppHeader`/`Header`
 * (ASCII logo + info panel), ported back from the pre-batch
 * `feat/opentui-migrate` implementation that the batched merge dropped.
 *
 * Memoized on visible account, model and theme values, so streaming does not
 * rebuild the banner; resize re-renders without flicker via the erase-free
 * painter. Honours the same custom-banner resolution as ink (hideBanner /
 * customAsciiArt / customBannerTitle / customBannerSubtitle) and suppresses in
 * screen-reader mode.
 */

import { useMemo } from 'react';
import { useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core';
import { findProviderByCredentials } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { resolveMetadataKey } from '@qwen-code/qwen-code-core/providers/provider-config.js';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import type { LoadedSettings } from '../../config/settings.js';
import { formatVersionLabel } from '../../utils/version.js';
import { C, THEME_REVISION } from './theme.js';
import { getAsciiArtWidth, getCachedStringWidth } from '../utils/textUtils.js';
import {
  pickAsciiArtTier,
  resolveCustomBanner,
} from '../utils/customBanner.js';

function MonochromeLogo({ logo }: { logo: string }) {
  const lines = logo.replace(/^\n/, '').split('\n');
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.map((line, li) => (
        <text key={li} fg={C.dim}>
          {line}
        </text>
      ))}
    </box>
  );
}

/**
 * Compact 3-line borderless banner matching ink `Header`: bold product name +
 * dim version, auth/model line, and workspace directory. Only renders ASCII
 * art when explicitly configured via customAsciiArt, in monochrome dim.
 */
function buildBanner(
  config: Config,
  settings: LoadedSettings,
  width: number,
  subscriptionPlan?: 'plus' | 'pro',
) {
  const versionLabel = formatVersionLabel(config.getCliVersion() ?? 'unknown');
  const cg = config.getContentGeneratorConfig();
  const model = config.getModelDisplayName();
  const targetDir = config.getTargetDir();
  let authLabel = '';
  try {
    if (cg?.authType && cg.authType !== 'qwen-subscription') {
      const matched = findProviderByCredentials(cg.baseUrl, cg.apiKeyEnvKey);
      authLabel =
        (matched && resolveMetadataKey(matched) && matched.label) ||
        (cg.authType === 'qwen-oauth' ? 'Qwen OAuth' : 'API Key');
    }
  } catch {
    authLabel = '';
  }
  const isSubscription = cg?.authType === 'qwen-subscription';
  const subscriptionPlanPrefix = subscriptionPlan
    ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} | `
    : '';
  const authModelText = isSubscription
    ? `${subscriptionPlanPrefix}[Qwen Subscription] ${model}`
    : authLabel
      ? `${authLabel} | ${model}`
      : model;
  const hint = ' (/model to change)';

  const custom = resolveCustomBanner(settings);
  const containerMarginX = 2;
  const logoGap = 2;
  const minInfoWidth = 40;
  const available = Math.max(0, width - containerMarginX * 2);
  const customTier = pickAsciiArtTier(
    custom.asciiArt.small,
    custom.asciiArt.large,
    available,
    logoGap,
    minInfoWidth,
    getAsciiArtWidth,
  );
  const displayLogo = customTier ?? '';
  const logoWidth = getAsciiArtWidth(displayLogo);
  const showLogo =
    displayLogo !== '' && available >= logoWidth + logoGap + minInfoWidth;
  const infoContentWidth = showLogo
    ? Math.max(0, available - logoWidth - logoGap)
    : available;
  const showModelHint =
    infoContentWidth > 0 &&
    getCachedStringWidth(authModelText + hint) <= infoContentWidth;
  const shortenedPath = shortenPath(
    tildeifyPath(targetDir),
    Math.max(3, infoContentWidth),
  );
  const displayPath =
    infoContentWidth <= 0
      ? ''
      : shortenedPath.length > infoContentWidth
        ? shortenedPath.slice(0, infoContentWidth)
        : shortenedPath;

  const infoBlock = (
    <box flexDirection="column" flexGrow={1}>
      <box flexDirection="row">
        <text fg={C.text} attributes={1}>
          {custom.title ?? 'Qwen Code'}
        </text>
        <text fg={C.dim}>{` (${versionLabel})`}</text>
      </box>
      {custom.subtitle ? <text fg={C.dim}>{custom.subtitle}</text> : null}
      <text fg={C.dim}>
        {showModelHint ? `${authModelText}${hint}` : authModelText}
      </text>
      <text fg={C.dim}>{displayPath}</text>
    </box>
  );

  if (!showLogo) {
    return (
      <box
        marginLeft={containerMarginX}
        marginRight={containerMarginX}
        flexShrink={0}
      >
        {infoBlock}
      </box>
    );
  }
  return (
    <box
      flexDirection="row"
      alignItems="center"
      marginLeft={containerMarginX}
      marginRight={containerMarginX}
      flexShrink={0}
    >
      <MonochromeLogo logo={displayLogo} />
      <box width={logoGap} />
      {infoBlock}
    </box>
  );
}

export interface OpenTuiBannerProps {
  config: Config;
  settings: LoadedSettings;
}

/**
 * Renders the banner and subscription usage tip with their visibility settings.
 * Memoized on its inputs so streaming does not rebuild the banner.
 */
export function OpenTuiBanner({ config, settings }: OpenTuiBannerProps) {
  const { width } = useTerminalDimensions();
  const showBanner =
    !config.getScreenReader() && !settings.merged.ui?.hideBanner;
  const generatorConfig = config.getContentGeneratorConfig();
  const model = config.getModelDisplayName();
  const subscriptionPlan =
    generatorConfig?.authType === 'qwen-subscription'
      ? config.getSubscriptionPlan()
      : undefined;
  const banner = useMemo(
    () =>
      showBanner
        ? buildBanner(config, settings, width, subscriptionPlan)
        : null,
    // The palette is mutated in place and `settings` keeps its identity when
    // `/theme` writes it, so the revision is the only dep that sees a repaint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      showBanner,
      config,
      settings,
      width,
      THEME_REVISION,
      generatorConfig?.authType,
      generatorConfig?.baseUrl,
      generatorConfig?.apiKeyEnvKey,
      model,
      subscriptionPlan,
    ],
  );
  return banner;
}
