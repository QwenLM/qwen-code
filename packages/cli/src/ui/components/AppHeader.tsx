/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useMemo } from 'react';
import { Box } from 'ink';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { findProviderByCredentials } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { resolveMetadataKey } from '@qwen-code/qwen-code-core/providers/provider-config.js';
import { Header, AuthDisplayType } from './Header.js';
import { Tips } from './Tips.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { UIActionsContext } from '../contexts/UIActionsContext.js';
import { resolveCustomBanner } from '../utils/customBanner.js';
import { recordRenderedBannerContextFiles } from '../utils/system-notice.js';

interface AppHeaderProps {
  version: string;
}

/**
 * Determine the auth display type based on auth type and configuration.
 */
function getAuthDisplayType(
  authType?: AuthType,
  baseUrl?: string,
  apiKeyEnvKey?: string,
): AuthDisplayType | string {
  if (!authType) {
    return AuthDisplayType.UNKNOWN;
  }

  const matched = findProviderByCredentials(baseUrl, apiKeyEnvKey);
  if (matched && resolveMetadataKey(matched)) {
    return matched.label;
  }

  switch (authType) {
    case AuthType.QWEN_SUBSCRIPTION:
      return 'Qwen Subscription';
    case AuthType.QWEN_OAUTH:
      return AuthDisplayType.QWEN_OAUTH;
    default:
      return AuthDisplayType.API_KEY;
  }
}

export const AppHeader = ({ version }: AppHeaderProps) => {
  const settings = useSettings();
  const config = useConfig();
  const uiActions = useContext(UIActionsContext);
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const authType = contentGeneratorConfig?.authType;
  const { currentModel } = useUIState();
  const model = config.getModelsConfig().getModelDisplayName(currentModel);
  const targetDir = config.getTargetDir();
  const contextFiles = config.getContextFilePaths?.() ?? [];
  const showBanner =
    !config.getScreenReader() && !settings.merged.ui?.hideBanner;
  const showTips = !(settings.merged.ui?.hideTips || config.getScreenReader());
  recordRenderedBannerContextFiles(config, showBanner ? contextFiles : []);

  const authDisplayType = getAuthDisplayType(
    authType,
    contentGeneratorConfig?.baseUrl,
    contentGeneratorConfig?.apiKeyEnvKey,
  );

  // Resolve once per (settings identity) — file reads and sanitization are
  // not free, and the merged settings reference is stable across renders
  // until a settings hot-reload swaps it.
  const resolvedBanner = useMemo(
    () => (showBanner ? resolveCustomBanner(settings) : undefined),
    [showBanner, settings],
  );

  return (
    <Box flexDirection="column">
      {showBanner && (
        <Header
          version={version}
          authDisplayType={authDisplayType}
          subscriptionPlan={
            authType === AuthType.QWEN_SUBSCRIPTION
              ? config.getSubscriptionPlan()
              : undefined
          }
          model={model}
          workingDirectory={targetDir}
          contextFiles={contextFiles}
          onModelClick={
            uiActions ? () => uiActions.openModelDialog() : undefined
          }
          customAsciiArt={resolvedBanner?.asciiArt}
          customBannerTitle={resolvedBanner?.title}
          customBannerSubtitle={resolvedBanner?.subtitle}
        />
      )}
      {showTips && authType !== AuthType.QWEN_SUBSCRIPTION && <Tips />}
    </Box>
  );
};
