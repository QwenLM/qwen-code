/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  getExtensionDisplayName,
  getExtensionDescription,
} from '@qwen-code/qwen-code-core/extension/i18n.js';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import {
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core/telemetry/config.js';
import type { Extension } from '@qwen-code/qwen-code-core';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  requestConsentOrFail,
  requestConsentNonInteractive,
  requestChoicePluginNonInteractive,
} from './consent.js';
import * as os from 'node:os';
import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import {
  t,
  getCurrentLanguage,
  initializeI18n,
  resolveLanguageSetting,
} from '../../i18n/index.js';

export async function getExtensionManager(
  workspaceDir: string = process.cwd(),
): Promise<ExtensionManager> {
  const loadedSettings = loadSettings(workspaceDir);
  const settings = loadedSettings.merged;
  await initializeI18n(
    resolveLanguageSetting(settings.general?.language as string),
  );
  const extensionManager = new ExtensionManager({
    workspaceDir,
    locale: getCurrentLanguage(),
    requestConsent: requestConsentOrFail.bind(
      null,
      requestConsentNonInteractive,
    ),
    requestChoicePlugin: requestChoicePluginNonInteractive,
    isWorkspaceTrusted: loadedSettings.isTrusted === true,
    usageStatisticsEnabled: resolveUsageStatisticsEnabled(
      settings.privacy?.usageStatisticsEnabled,
    ),
    proxy: resolveExtensionTelemetryProxy(settings.proxy),
  });
  await extensionManager.refreshCache();
  return extensionManager;
}

const EXTENSION_COMMAND_SCOPES = [SettingScope.User, SettingScope.Workspace];

function extensionCommandScopesList(): string {
  return EXTENSION_COMMAND_SCOPES.map((s) => s.toLowerCase()).join(', ');
}

export function resolveExtensionCommandScope(
  scope: string | undefined,
): SettingScope {
  if (!scope) {
    return SettingScope.User;
  }

  const normalized = scope.toLowerCase();
  const matched = EXTENSION_COMMAND_SCOPES.find(
    (candidate) => candidate.toLowerCase() === normalized,
  );
  if (matched) {
    return matched;
  }

  throw new Error(
    t('Invalid scope: {{scope}}. Please use one of {{scopes}}.', {
      scope,
      scopes: extensionCommandScopesList(),
    }),
  );
}

export function extensionToOutputString(
  extension: Extension,
  extensionManager: ExtensionManager,
  workspaceDir: string,
  inline = false,
  boundWorkspaces?: readonly string[],
): string {
  const cwd = workspaceDir;
  const userEnabled = extension.versionSlot
    ? false
    : extensionManager.isEnabled(extension.config.name, os.homedir());
  const workspaceEnabled =
    typeof extension.isActive === 'boolean'
      ? extension.isActive
      : extensionManager.isEnabled(extension.config.name, cwd);

  const status = workspaceEnabled ? chalk.green('✓') : chalk.red('✗');
  const locale = getCurrentLanguage();
  const displayLabel = getExtensionDisplayName(extension, locale);
  const slotTag = extension.versionSlot
    ? ` [slot: ${extension.versionSlot}]`
    : '';
  let output = `${inline ? '' : status} ${displayLabel} (${extension.config.version})${slotTag}`;
  if (displayLabel !== extension.config.name) {
    output += `\n ${t('Name:')} ${extension.config.name}`;
  }
  const desc = getExtensionDescription(extension, locale);
  if (desc) {
    output += `\n ${t('Description:')} ${stripAnsi(desc)}`;
  }
  output += `\n ${t('Path:')} ${extension.path}`;
  if (extension.installMetadata) {
    output += `\n ${t('Source:')} ${redactUrlCredentials(extension.installMetadata.source)} (${t('Type:')} ${extension.installMetadata.type})`;
    if (extension.installMetadata.originSource) {
      output += `\n ${t('Origin:')} ${extension.installMetadata.originSource}`;
    }
    if (extension.installMetadata.ref) {
      output += `\n ${t('Ref:')} ${extension.installMetadata.ref}`;
    }
    if (extension.installMetadata.releaseTag) {
      output += `\n ${t('Release tag:')} ${extension.installMetadata.releaseTag}`;
    }
  }
  output += `\n ${t('Enabled (User):')} ${userEnabled}`;
  output += `\n ${t('Enabled (Workspace):')} ${workspaceEnabled}`;
  if (extension.versionSlot && boundWorkspaces && boundWorkspaces.length > 0) {
    output += `\n ${t('Workspaces:')} ${boundWorkspaces.join(', ')}`;
  }
  if (extension.contextFiles.length > 0) {
    output += `\n ${t('Context files:')}`;
    extension.contextFiles.forEach((contextFile) => {
      output += `\n  ${contextFile}`;
    });
  }
  if (extension.commands && extension.commands.length > 0) {
    output += `\n ${t('Commands:')}`;
    extension.commands.forEach((command) => {
      output += `\n  /${command}`;
    });
  }
  if (extension.skills && extension.skills.length > 0) {
    output += `\n ${t('Skills:')}`;
    extension.skills.forEach((skill) => {
      output += `\n  ${skill.name}`;
    });
  }
  if (extension.agents && extension.agents.length > 0) {
    output += `\n ${t('Agents:')}`;
    extension.agents.forEach((agent) => {
      output += `\n  ${agent.name}`;
    });
  }
  if (extension.workflows && extension.workflows.length > 0) {
    output += `\n ${t('Workflows:')}`;
    extension.workflows.forEach((workflow) => {
      output += `\n  /${workflow.name}`;
    });
  }
  if (extension.config.mcpServers) {
    output += `\n ${t('MCP servers:')}`;
    Object.keys(extension.config.mcpServers).forEach((key) => {
      output += `\n  ${key}`;
    });
  }
  return output;
}
