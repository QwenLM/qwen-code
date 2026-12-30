/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI header banner — visual-parity with Ink `Header`:
 * two-tone neutral Qwen ASCII logo + aligned metadata grid (version, model,
 * auth, cwd, loaded context files) with hover + click interactivity,
 * gracefully stacking on narrow terminals.
 */

import { useMemo, useState } from 'react';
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
import { shortAsciiLogo } from '../components/AsciiArt.js';
import { C, THEME_REVISION } from './theme.js';
import {
  getAsciiArtWidth,
  getCachedStringWidth,
  truncateToWidth,
} from '../utils/textUtils.js';
import {
  pickAsciiArtTier,
  resolveCustomBanner,
} from '../utils/customBanner.js';
import { formatShortContextFileLabel } from '../utils/system-notice.js';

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
  const shadowColor = C.text === '' ? C.dim : C.bg ? '#8E84BF' : '#685D9C';
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.map((line, li) => (
        <box key={li} flexDirection="row">
          {splitLogoLineRuns(line).map((run, ri) => (
            <text key={ri} fg={run.isShadow ? shadowColor : C.text}>
              {run.text}
            </text>
          ))}
        </box>
      ))}
    </box>
  );
}

export interface OpenTuiBannerProps {
  config: Config;
  settings: LoadedSettings;
  onModelClick?: () => void;
}

/**
 * Renders the banner with visual & interactive parity to ink `AppHeader`/`Header`.
 */
export function OpenTuiBanner({
  config,
  settings,
  onModelClick,
}: OpenTuiBannerProps) {
  const { width } = useTerminalDimensions();
  const [modelHovered, setModelHovered] = useState(false);
  const [contextHovered, setContextHovered] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);

  const showBanner =
    !config.getScreenReader() && !settings.merged.ui?.hideBanner;
  const generatorConfig = config.getContentGeneratorConfig();
  const model = config.getModelDisplayName();
  const subscriptionPlan =
    generatorConfig?.authType === 'qwen-subscription'
      ? config.getSubscriptionPlan()
      : undefined;
  const contextFiles = config.getContextFilePaths?.() ?? [];
  const contextKey = contextFiles.join('\0');

  const computed = useMemo(() => {
    if (!showBanner) return null;
    const versionLabel = formatVersionLabel(
      config.getCliVersion() ?? 'unknown',
    );
    const targetDir = config.getTargetDir();
    let authLabel = '';
    try {
      if (
        generatorConfig?.authType &&
        generatorConfig.authType !== 'qwen-subscription'
      ) {
        const matched = findProviderByCredentials(
          generatorConfig.baseUrl,
          generatorConfig.apiKeyEnvKey,
        );
        authLabel =
          (matched && resolveMetadataKey(matched) && matched.label) ||
          (generatorConfig.authType === 'qwen-oauth'
            ? 'Qwen OAuth'
            : 'API Key');
      }
    } catch {
      authLabel = '';
    }
    const isSubscription = generatorConfig?.authType === 'qwen-subscription';
    const subscriptionLabel = subscriptionPlan
      ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} · Qwen Subscription`
      : 'Qwen Subscription';
    const authValue = isSubscription ? subscriptionLabel : authLabel;

    const custom = resolveCustomBanner(settings);
    const containerMarginX = 2;
    const logoGap = 3;
    const minInfoWidth = 38;
    const available = Math.max(0, width - containerMarginX * 2);
    const hasCustomAsciiArt = Boolean(
      custom.asciiArt.small || custom.asciiArt.large,
    );
    const customTier = pickAsciiArtTier(
      custom.asciiArt.small,
      custom.asciiArt.large,
      available,
      logoGap,
      minInfoWidth,
      getAsciiArtWidth,
    );
    const displayLogo = hasCustomAsciiArt ? (customTier ?? '') : shortAsciiLogo;
    const logoWidth = getAsciiArtWidth(displayLogo);
    const showSideBySide =
      displayLogo !== '' && available >= logoWidth + logoGap + minInfoWidth;
    const showStackedLogo =
      displayLogo !== '' && !showSideBySide && available >= logoWidth;
    const infoContentWidth = showSideBySide
      ? Math.max(0, available - logoWidth - logoGap)
      : available;
    const valueWidth = Math.max(8, infoContentWidth - META_LABEL_WIDTH);

    const modelHint = '  /model';
    const showModelHint =
      getCachedStringWidth(model) + getCachedStringWidth(modelHint) <=
      valueWidth;
    const shortenedPath = shortenPath(
      tildeifyPath(targetDir),
      Math.max(3, valueWidth),
    );
    const displayPath =
      valueWidth <= 0
        ? ''
        : shortenedPath.length > valueWidth
          ? shortenedPath.slice(0, valueWidth)
          : shortenedPath;
    const contextShortLabels = contextFiles.map((file) =>
      formatShortContextFileLabel(file, targetDir),
    );
    const contextSummary = truncateToWidth(
      contextShortLabels.join(' · '),
      Math.max(6, valueWidth - 3),
    );
    const dividerWidth = Math.max(0, Math.min(infoContentWidth, 44));

    return {
      versionLabel,
      authValue,
      custom,
      containerMarginX,
      logoGap,
      displayLogo,
      showSideBySide,
      showStackedLogo,
      valueWidth,
      modelHint,
      showModelHint,
      displayPath,
      contextSummary,
      dividerWidth,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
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
    contextKey,
  ]);

  if (!computed) return null;

  const {
    versionLabel,
    authValue,
    custom,
    containerMarginX,
    logoGap,
    displayLogo,
    showSideBySide,
    showStackedLogo,
    valueWidth,
    modelHint,
    showModelHint,
    displayPath,
    contextSummary,
    dividerWidth,
  } = computed;

  const infoBlock = (
    <box flexDirection="column" flexGrow={1}>
      <box flexDirection="row">
        <text fg={C.text} attributes={1}>
          {custom.title ?? 'Qwen Code'}
        </text>
        <text fg={C.dim}>{`  ${versionLabel}`}</text>
      </box>
      {custom.subtitle ? (
        <text fg={C.secondary ?? C.dim}>{custom.subtitle}</text>
      ) : null}
      {dividerWidth > 0 ? (
        <text fg={C.borderDefault}>{'─'.repeat(dividerWidth)}</text>
      ) : null}
      <box flexDirection="row">
        <box width={META_LABEL_WIDTH} flexShrink={0}>
          <text fg={C.dim}>model</text>
        </box>
        <box
          flexDirection="row"
          backgroundColor={modelHovered && onModelClick ? C.hover : undefined}
          onMouseOver={() => {
            if (onModelClick) setModelHovered(true);
          }}
          onMouseOut={() => setModelHovered(false)}
          onMouseUp={() => onModelClick?.()}
        >
          <text
            fg={modelHovered && onModelClick ? C.accent : C.text}
            attributes={modelHovered && onModelClick ? 8 : 0}
          >
            {truncateToWidth(model, valueWidth)}
          </text>
          {showModelHint ? (
            <text fg={modelHovered && onModelClick ? C.accent : C.dim}>
              {modelHint}
            </text>
          ) : null}
        </box>
      </box>
      {authValue ? (
        <box flexDirection="row">
          <box width={META_LABEL_WIDTH} flexShrink={0}>
            <text fg={C.dim}>auth</text>
          </box>
          <text fg={C.secondary ?? C.dim}>
            {truncateToWidth(authValue, valueWidth)}
          </text>
        </box>
      ) : null}
      <box flexDirection="row">
        <box width={META_LABEL_WIDTH} flexShrink={0}>
          <text fg={C.dim}>cwd</text>
        </box>
        <text fg={C.dim}>{displayPath}</text>
      </box>
      {contextFiles.length > 0 ? (
        <box flexDirection="column">
          <box flexDirection="row">
            <box width={META_LABEL_WIDTH} flexShrink={0}>
              <text fg={C.dim}>context</text>
            </box>
            <box
              flexDirection="row"
              backgroundColor={contextHovered ? C.hover : undefined}
              onMouseOver={() => setContextHovered(true)}
              onMouseOut={() => setContextHovered(false)}
              onMouseUp={() => setContextExpanded((v) => !v)}
            >
              <text fg={contextHovered ? C.text : (C.secondary ?? C.dim)}>
                {contextSummary}
              </text>
              <text fg={contextHovered ? C.accent : C.dim}>
                {contextExpanded ? ' ▾' : ' ▸'}
              </text>
            </box>
          </box>
          {contextExpanded &&
            contextFiles.map((filePath) => (
              <box key={filePath} paddingLeft={META_LABEL_WIDTH}>
                <text fg={C.dim}>
                  {truncateToWidth(tildeifyPath(filePath), valueWidth)}
                </text>
              </box>
            ))}
        </box>
      ) : null}
    </box>
  );

  if (showSideBySide) {
    return (
      <box
        flexDirection="row"
        alignItems="center"
        marginLeft={containerMarginX}
        marginRight={containerMarginX}
        marginBottom={1}
        flexShrink={0}
      >
        <StructuredLogo logo={displayLogo} />
        <box width={logoGap} flexShrink={0} />
        {infoBlock}
      </box>
    );
  }

  return (
    <box
      flexDirection="column"
      marginLeft={containerMarginX}
      marginRight={containerMarginX}
      marginBottom={1}
      flexShrink={0}
    >
      {showStackedLogo ? (
        <box marginBottom={1}>
          <StructuredLogo logo={displayLogo} />
        </box>
      ) : null}
      {infoBlock}
    </box>
  );
}
