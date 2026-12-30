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

import { useEffect, useMemo, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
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
import { C, GRADIENT, THEME_REVISION } from './theme.js';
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
import {
  computeHairlineReveal,
  computeSpecularLogoRowColors,
  ENTRANCE_FRAME_MS,
  ENTRANCE_STEPS,
  isUserKeyInterrupt,
  markLaunchEntrancePlayed,
  shouldPlayLaunchEntrance,
} from '../utils/launch-entrance.js';

const META_LABEL_WIDTH = 9;

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(rgb: readonly number[]): string {
  return (
    '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
  );
}

function lineRamp(stops: string[], steps: number): string[] {
  const rgb = stops.map(hexToRgb);
  const segments = rgb.length - 1;
  const substeps = Array.from({ length: segments }, () =>
    Math.max(1, Math.round((steps - 1) / segments)),
  );
  let total = substeps.reduce((sum, n) => sum + n, 1);
  while (total !== steps) {
    const grow = total < steps;
    const target = grow ? Math.min(...substeps) : Math.max(...substeps);
    substeps[substeps.indexOf(target)] += grow ? 1 : -1;
    total += grow ? 1 : -1;
  }
  const ramp: string[] = [];
  for (let s = 0; s < segments; s++) {
    const from = rgb[s];
    const to = rgb[s + 1];
    const n = substeps[s];
    ramp.push(rgbToHex(from));
    for (let i = 1; i < n; i++) {
      ramp.push(rgbToHex(from.map((v, k) => ((to[k] - v) / n) * i + v)));
    }
  }
  ramp.push(rgbToHex(rgb[segments]));
  return ramp;
}

/** ASCII logo with the active theme's horizontal gradient (ink `ui.gradient`). */
function GradientLogo({
  logo,
  entranceProgress = 1,
}: {
  logo: string;
  entranceProgress?: number;
}) {
  const stops = GRADIENT;
  const lines = logo.replace(/^\n/, '').replace(/\n$/, '').split('\n');
  const isLight = Boolean(C.bg);
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.map((line, li) => {
        const chars = [...line];
        const specular =
          entranceProgress < 1 && stops.length >= 2
            ? computeSpecularLogoRowColors(
                stops,
                chars.length,
                li,
                entranceProgress,
                isLight,
              )
            : null;
        const ramp =
          specular ??
          (stops.length >= 2
            ? lineRamp(stops, Math.max(chars.length, stops.length))
            : []);
        return (
          <box key={li} flexDirection="row">
            {chars.map((ch, ci) => (
              <text key={ci} fg={ramp[ci]}>
                {ch}
              </text>
            ))}
          </box>
        );
      })}
    </box>
  );
}

/** Mounted only during the ~600ms launch sweep so genuine user keypresses skip it with 0ms lag. */
function EntranceSkipListener({ onSkip }: { onSkip: () => void }) {
  useKeyboard((event) => {
    if (isUserKeyInterrupt(event)) {
      markLaunchEntrancePlayed();
      onSkip();
    }
  });
  return null;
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
  const [entranceStep, setEntranceStep] = useState<number>(() =>
    shouldPlayLaunchEntrance({
      screenReader: config.getScreenReader(),
      noColor: C.text === '',
    })
      ? 0
      : ENTRANCE_STEPS,
  );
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
        <text fg={C.borderDefault}>
          {(() => {
            const { drawn, trail } = computeHairlineReveal(
              dividerWidth,
              entranceProgress,
            );
            return `${'─'.repeat(drawn)}${trail > 0 ? ' '.repeat(trail) : ''}`;
          })()}
        </text>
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
        {isAnimatingEntrance ? (
          <EntranceSkipListener
            onSkip={() => setEntranceStep(ENTRANCE_STEPS)}
          />
        ) : null}
        <GradientLogo logo={displayLogo} entranceProgress={entranceProgress} />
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
      {isAnimatingEntrance ? (
        <EntranceSkipListener onSkip={() => setEntranceStep(ENTRANCE_STEPS)} />
      ) : null}
      {showStackedLogo ? (
        <box marginBottom={1}>
          <GradientLogo
            logo={displayLogo}
            entranceProgress={entranceProgress}
          />
        </box>
      ) : null}
      {infoBlock}
    </box>
  );
}
