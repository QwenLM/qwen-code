/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { followupRecapMessages } from '../followup-recap-messages.js';

/**
 * Settings panel strings. Kept out of the main dictionary so the read-only
 * transcript build can drop them — an exported transcript never renders the
 * settings panel, yet every reader of an exported file downloads the whole
 * dictionary. `vite.lib.config.ts` resolves this module to
 * `messages.transcript-stub.ts` in `--mode transcript`.
 */
type SettingsMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SETTINGS_MESSAGES_EN: Record<string, SettingsMessage> = {
  'appearance.title': 'Appearance',
  'appearance.shared': 'CLI color mode',
  'appearance.sharedHint':
    'Applies to the terminal. This browser uses its own color mode.',
  'appearance.mode': 'Color mode',
  'appearance.system': 'Follow system',
  'appearance.light': 'Light',
  'appearance.dark': 'Dark',
  'appearance.inherited': 'Following system',
  'appearance.current': 'Current mode',
  'appearance.theme': 'Theme',
  'appearance.themeHint': 'Choose a preset, then adjust colors and fonts.',
  'appearance.graphite-light': 'Soft Graphite',
  'appearance.classic-light': 'Classic White',
  'appearance.qwen-dark': 'Qwen Dark',
  'appearance.ink-dark': 'Ink Blue',
  'appearance.accent': 'Accent color',
  'appearance.accentHint': 'Highlight selection and keyboard focus.',
  'appearance.default': 'Default',
  'appearance.blue': 'Blue',
  'appearance.green': 'Green',
  'appearance.violet': 'Violet',
  'appearance.amber': 'Amber',
  'appearance.background': 'Background',
  'appearance.backgroundHint': 'Set the conversation background.',
  'appearance.foreground': 'Foreground',
  'appearance.foregroundHint': 'Set the main text color.',
  'appearance.colorFormat': 'Use a six-digit color such as #336699.',
  'appearance.contrastLight':
    'For readable text, choose a lighter background or darker text.',
  'appearance.contrastDark':
    'For readable text, choose a darker background or lighter text.',
  'appearance.font': 'Font',
  'appearance.fontHint': 'Choose a font for menus and controls.',
  'appearance.sans': 'System',
  'appearance.serif': 'Serif',
  'appearance.mono': 'Monospace',
  'appearance.advanced': 'Advanced',
  'appearance.reset': 'Restore current theme',
  'appearance.inherit': 'Reset to system mode',
  'appearance.care': 'Care mode overrides custom colors for better contrast.',
  'settings.invalidBrandName': 'Use at most 80 characters.',
  'settings.invalidBrandLogoPath':
    'Use brand/team.svg format. Start the filename with a letter or digit and use only A–Z, a–z, 0–9, - or _.',
  'settings.label.ui.brand.name': 'Brand name',
  'settings.description.ui.brand.name':
    'Name shown in Web Shell (up to 80 characters). Clear to restore the default name.',
  'settings.label.ui.brand.logoPath': 'Brand logo',
  'settings.description.ui.brand.logoPath':
    'Enter a path such as brand/team.svg. The SVG file (up to 32 KiB) must be directly in the brand/ folder beside the user settings file on the server. Clear to restore the default logo.',
  'settings.label.ui.allowedApprovalModes': 'Web Shell approval modes',
  'settings.description.ui.allowedApprovalModes':
    'By default, Web Shell offers default, auto-edit, auto and yolo. An empty list ([]) hides all choices. Host settings take precedence; workspace settings are ignored. This only affects the choices shown, not the current mode or backend permissions.',
  'settings.label.model.reasoningEffort': 'Default reasoning effort',
  'settings.description.model.reasoningEffort':
    'Applies to models without a saved effort level. Each provider maps it to a supported level. Leave unset to use the model or provider default.',
  'settings.label.worktree.defaultForNewSessions':
    'Use a worktree by default for new sessions',
  'settings.description.worktree.defaultForNewSessions':
    'In trusted Git workspaces, Web Shell defaults to creating an isolated worktree when you send the first message. Turn off to use the current branch by default. This does not affect explicit selections or the daemon API.',
  'settings.label.ui.hideTips': 'Hide tips',
  'settings.description.ui.hideTips': 'Hide helpful tips in the interface.',
  'settings.label.general.outputLanguage': 'Language: Model output',
  'settings.description.general.outputLanguage':
    'Language the model replies in. Leave empty to follow your input language (auto). Changes rewrite the session’s output-language.md and apply to the running session.',
  'settings.placeholder.general.outputLanguage': 'auto (follow input)',
  'settings.option.general.outputLanguage.useCustom': (v) =>
    `Use "${v?.value ?? ''}"`,
  'settings.label.experimental.generatedUi': 'Generated UI',
  'settings.description.experimental.generatedUi':
    'Show interactive views from bundled Generated UI in supported local sessions, such as Web Shell. Enabled by default. Turning it off applies to running sessions at once; a session that started with it off must be recreated to turn it on.',
  'settings.description.general.showSessionRecap':
    'Auto-show an expandable two-line "where you left off" recap above the composer after returning from time away. Off by default. Use /recap to trigger manually regardless of this setting.',

  'settings.models.editWindow': 'Provider window limit',
  'settings.modelPreferences.contextWindow': 'Context window',
  'settings.modelPreferences.tokens': 'tokens',
  'settings.modelPreferences.invalidWindow': (v) =>
    `Enter a whole number from 1 to ${v?.tokens ?? ''}.`,
  'settings.modelPreferences.alwaysOn': 'Always on',
  'settings.modelPreferences.providerDefault': 'Model default',
  'settings.modelPreferences.inherit': 'Reset to inherited',
  'settings.modelPreferences.source.system': 'Policy',
  'settings.modelPreferences.source.user': 'User',
  'settings.modelPreferences.source.workspace': 'Workspace',
  'settings.modelPreferences.appliesNextTurn':
    'These changes apply from the next turn in every task that follows the defaults, including existing tasks.',
  'settings.modelPreferences.saveFailed': 'Could not save model preferences',
  'settings.modelPreferences.retry': 'Retry',
  'settings.modelPreferences.catalogChanged':
    'The model catalog changed. Reload models to review your edits.',
  'settings.modelPreferences.reload': 'Reload models',
  'settings.modelPreferences.unsavedIndicator': 'Unsaved changes',
  'settings.modelPreferences.unsavedDialogTitle':
    'Unsaved model default changes',
  'settings.modelPreferences.unsavedDialogDescription':
    'You have unsaved model default changes. Leaving now will discard them.',
  'settings.modelPreferences.continueEditing': 'Continue editing',
  'settings.modelPreferences.discardChanges': 'Discard changes',
  'settings.models.windowHint':
    'Leave empty to infer the limit from the model ID. Existing sessions need a restart to use the new limit.',
  'settings.models.windowSaved': 'Saved. Restart existing sessions to apply.',
  'settings.models.externalChangeNotice':
    'This configuration was updated elsewhere. Your edits were kept — review before saving.',
  'settings.models.saved': 'Saved',
  'model.setCompaction': 'Set Compaction Model',
  'settings.label.advisorModel': 'Advisor Model',
  'settings.label.fastModel': 'Fast Model',
  'settings.label.modelFallbacks': 'Model Fallbacks',
  'settings.option.serve.newSessionModel.default': 'Agent default',
  'settings.option.serve.newSessionModel.last-used': 'Last used',
  'settings.option.serve.newSessionModel.inherit': 'Current session',
  'settings.option.serve.subSessionModel.default': 'Agent default',
  'settings.option.serve.subSessionModel.inherit': 'Parent’s current model',
  'settings.option.serve.newSessionModel.unavailable':
    'Channel unavailable — select another',
  'settings.option.serve.subSessionModel.unavailable':
    'Channel unavailable — select another',
  'settings.label.serve.newSessionModel': 'New session model',
  'settings.description.serve.newSessionModel':
    'For new Web Shell threads without an explicit model. Existing sessions stay unchanged.',
  'settings.label.serve.subSessionModel': 'Sub-session model',
  'settings.description.serve.subSessionModel':
    'Choose a fixed channel or inherit the confirmed parent model. Explicit selections take priority.',
  'settings.label.serve.newSessionEffort': 'New session reasoning effort',
  'settings.description.serve.newSessionEffort':
    'For new Web Shell threads without an explicit effort. Unsupported tiers are clamped to the target model.',
  'settings.option.serve.newSessionEffort.default': 'Model default',
  'settings.option.serve.newSessionEffort.last-used': 'Last used',
  'settings.option.serve.newSessionEffort.inherit': 'Current session',
  'settings.option.serve.newSessionEffort.lowest': 'Lowest (off if supported)',
  'settings.option.serve.newSessionEffort.balanced': 'Balanced',
  'settings.option.serve.newSessionEffort.highest': 'Highest supported',
  'settings.option.serve.newSessionEffort.none': 'Off',
  'settings.option.serve.newSessionEffort.low': 'Low',
  'settings.option.serve.newSessionEffort.medium': 'Medium',
  'settings.option.serve.newSessionEffort.high': 'High',
  'settings.option.serve.newSessionEffort.xhigh': 'Extra High',
  'settings.option.serve.newSessionEffort.max': 'Max',
  'settings.label.serve.subSessionEffort': 'Sub-session reasoning effort',
  'settings.description.serve.subSessionEffort':
    'Default reasoning effort for delegated sub-sessions. Unsupported tiers are clamped to the target model.',
  'settings.option.serve.subSessionEffort.default': 'Default (local inherits)',
  'settings.option.serve.subSessionEffort.model-default': 'Model default',
  'settings.option.serve.subSessionEffort.inherit': 'Parent’s current effort',
  'settings.option.serve.subSessionEffort.lowest': 'Lowest (off if supported)',
  'settings.option.serve.subSessionEffort.balanced': 'Balanced',
  'settings.option.serve.subSessionEffort.highest': 'Highest supported',
  'settings.option.serve.subSessionEffort.none': 'Off',
  'settings.option.serve.subSessionEffort.low': 'Low',
  'settings.option.serve.subSessionEffort.medium': 'Medium',
  'settings.option.serve.subSessionEffort.high': 'High',
  'settings.option.serve.subSessionEffort.xhigh': 'Extra High',
  'settings.option.serve.subSessionEffort.max': 'Max',
  'settings.label.compactionModel': 'Compaction Model',
  'settings.label.videoModel': 'Video Model',
  'settings.description.videoModel':
    'Choose a video generation model configured with its own protocol and API key.',
  'settings.label.imageModel': 'Image Model',
  'settings.label.voiceModel': 'Voice Model',
  'settings.description.advisorModel':
    'Model used to review recent conversation progress. Leave empty to use the main model.',
  'settings.description.compactionModel':
    'Model used for conversation compaction. Leave empty to use the main model (recommended for prompt cache sharing).',
  'settings.description.imageModel':
    'Model used for image generation. Add a custom model with Image generation purpose, then select it here.',
  'settings.description.voiceModel':
    'Model used for voice transcription. Add a custom model with Voice transcription purpose, then select it here.',

  'settings.category.Review': 'Review',
  'settings.category.Archived': 'Archived conversations',
  'settings.category.Desktop': 'Desktop',
  'desktopConversations.title': 'Conversations folder',
  'desktopConversations.description':
    'Where standalone conversations keep their working files. Choose a local folder outside iCloud to keep these files off iCloud storage. With no folder chosen, the daemon’s default applies.',
  'desktopConversations.warning':
    'Changing the folder restarts Qwen Code. Existing conversations stay in the old folder — nothing is moved or deleted — and only new conversations use the new folder.',
  'desktopConversations.daemonDefault': 'Daemon default',
  'desktopConversations.default': 'Default',
  'desktopConversations.choose': 'Choose folder…',
  'desktopConversations.reset': 'Use default',
  'desktopConversations.loading': 'Loading…',
  'desktopConversations.loadFailed':
    'Could not read the Conversations folder setting.',
  'desktopConversations.restarting':
    'Saved. Qwen Code is restarting with the new folder.',
  'desktopConversations.changeFailed': 'Could not change the folder',
  'settings.title': 'Settings',
  'settings.loading': 'Loading settings...',
  'settings.empty': 'No settings available.',
  'settings.footer':
    '↑↓ Navigate  Enter Toggle  Tab Scope  r Reload  ESC Close',
  'settings.footer.edit': 'Enter Save  ESC Cancel',
  'settings.footer.theme': '↑↓ Navigate  Enter Select  ESC Back',
  'settings.scope.user': 'User',
  'settings.scope.workspace': 'Workspace',
  'settings.scope.browser': 'This browser',
  'settings.scope.daemon': 'Daemon',
  'settings.scope.desktop': 'Desktop',
  'settings.scope.workspaceFileHint':
    'Saved to this workspace (.qwen/settings.json).',
  'settings.scope.userFileHint':
    'Saved globally for all workspaces (~/.qwen/settings.json).',
  'settings.scope.noWorkspaceSettingsInCategory':
    'Settings in this category are only configurable in User scope.',
  'settings.scope.noSettingsInCategory':
    'No configurable settings in this category.',
  'settings.scope.switchToUser': 'Switch to User settings',
  'settings.search.placeholder': 'Search settings…',
  'settings.search.ariaLabel': 'Search settings',
  'settings.search.clear': 'Clear search',
  'settings.search.clearFilters': 'Clear filters',
  'settings.search.resultsCount': (v) => {
    const count = Number(v?.count ?? 0);
    return count === 1 ? '1 matching setting' : `${count} matching settings`;
  },
  'settings.search.noResults':
    'No settings match your current search or filter.',
  'settings.filter.modifiedOnly': 'Modified only',
  'settings.filter.noModified': (v) =>
    `No settings have overrides in ${v?.scope ?? ''}.`,
  'settings.value.on': 'ON',
  'settings.value.off': 'OFF',
  'settings.value.unset': 'Not set',
  'settings.action.edit': 'Edit',
  'settings.action.select': 'Select',
  'settings.action.save': 'Save',
  'settings.action.reset': 'Reset',
  'settings.reset.ariaLabel': (v) => `Reset ${v?.label ?? ''} override`,
  'settings.reset.unsupported': 'Resetting overrides requires a newer daemon.',
  'settings.source.default': 'Default',
  'settings.source.inherited': (v) => `Inherited from ${v?.scope ?? ''}`,
  'settings.source.overriddenIn': (v) => `Overridden in ${v?.scope ?? ''}`,
  'settings.defaultValue': (v) => `Default: ${v?.value ?? ''}`,
  'settings.modifiedIn': (v) => `(Modified in ${v?.scope ?? ''})`,
  'settings.alsoModifiedIn': (v) => `(Also modified in ${v?.scope ?? ''})`,
  'settings.invalidNumber': 'Invalid number',
  'settings.label.context.autoCompactThreshold': 'Auto-Compact Threshold',
  'settings.description.context.autoCompactThreshold':
    'Upper bound for automatic context compaction, from 1% (0.01) to 100% (1). The default is 85% (0.85). Smaller context windows may compact earlier to leave room for the summary.',
  'settings.autoCompactThreshold.invalid': (v) =>
    `Enter a percentage between ${v?.min ?? ''} and ${v?.max ?? ''}.`,
  'settings.invalidInteger': 'Value must be a whole number.',
  'settings.numberOutOfRange': (v) =>
    `Value must be between ${v?.min ?? ''} and ${v?.max ?? ''}.`,
  'settings.numberTooSmall': (v) => `Value must be at least ${v?.min ?? ''}.`,
  'settings.numberTooLarge': (v) => `Value must be at most ${v?.max ?? ''}.`,
  'settings.tightenOnlyHint':
    'Workspace can only tighten the user setting, not loosen it.',
  'settings.requiresRestart': 'This change requires a restart to take effect.',
  'settings.requiresRestartHint': 'Restart required',
  'settings.requiresRestartItems': (v) => `Pending: ${v?.items ?? ''}`,
  'settings.localControl.title': 'Local Control',
  'settings.localControl.description':
    'Continue this Qwen Code session from a phone on the same trusted network.',
  'settings.localControl.on': 'On',
  'settings.localControl.off': 'Off',
  'settings.localControl.network': 'Local network',
  'settings.localControl.selectNetwork': 'Choose a network',
  'settings.localControl.qr': 'Local Control QR code',
  'settings.localControl.enable': 'Turn on Local Control',
  'settings.localControl.disable': 'Disconnect phone access',
  'settings.localControl.explicitPick': 'Named at daemon start',
  'settings.localControl.encrypted': 'Encrypted',
  'settings.localControl.unencrypted':
    'Unencrypted — trusted networks only; re-enable after network changes',
  'settings.localControl.awake': 'This Mac will stay awake',
  'settings.localControl.maySleep': 'This Mac may sleep',
  'settings.localControl.urlRedacted':
    'The pairing URL is not shown here because this daemon has no bearer token. It was printed to the terminal where the daemon is running — pair from there.',
  'settings.localControl.openDaemonStatus': 'Daemon status',
  'settings.localControl.openConnections': 'Remote access & connections',
  'settings.localControl.openInSettings': 'Open Local Control in Settings',
  'settings.models.title': 'Models',
  'settings.models.sessionDefaults': 'Session defaults',
  'settings.models.auxiliary': 'Auxiliary models',
  'settings.models.media': 'Multimedia',
  'settings.models.advanced': 'Advanced settings',
  'settings.models.refresh': 'Refresh',
  'settings.models.refreshModels': 'Refresh models',
  'settings.models.count': (v) =>
    v?.count === 1 ? '1 model' : `${v?.count ?? 0} models`,
  'settings.models.current': 'Current',
  'settings.models.currentSummary': (v) => `Current: ${v?.model ?? ''}`,
  'settings.models.switchBlocked':
    'Model switching is temporarily unavailable while the session is loading or syncing.',
  'settings.models.switchOtherWorkspace':
    'Model switching applies to the active session workspace. Open a session in this workspace to switch its model.',
  'settings.models.welcomePreselectHint':
    'Pre-selects the model for your next new session; settings.json is not updated until a session starts.',
  'settings.models.filter': 'Filter models',
  'settings.models.noMatches': 'No models match the filter.',
  'settings.models.actions': 'Model actions',
  'settings.models.otherWorkspaceNotice':
    'Showing the selected workspace’s models. Adding, deleting, editing provider window limits, and the per-model defaults below apply to this workspace; selecting the current chat model stays on the active workspace.',
  'settings.models.deleteTitle': (v) => `Delete ${v?.model ?? ''}?`,
  'settings.models.deleteDescription':
    'The model is removed from your configuration and can no longer be selected.',
  'settings.models.deleteScopeFile': 'Configuration file',
  'settings.models.deleteImpactTitle': 'Also cleared or updated on delete:',
  'settings.models.deleteImpactActiveModel':
    'Current active model (selection will be cleared)',
  'settings.models.deleteImpactFallbacks': (v) =>
    `${v?.label ?? ''} (removed from fallback list)`,
  'settings.models.defaults': 'Model defaults',
  'settings.models.name': 'Model name',
  'settings.models.thinking': 'Thinking',
  'settings.models.modified': (v) => `${v?.count ?? 0} modified`,
  'settings.models.contextShort': (v) => `${v?.tokens ?? ''} context`,
  'settings.models.endpoint': 'Endpoint',
  'settings.models.edit': 'Edit',
  'settings.models.save': 'Save settings',
  'settings.modelPreferences.windowHint': (v) =>
    `Leave empty to inherit. Limit ${v?.tokens ?? ''} tokens.`,
  'settings.models.credentialEnv': 'Key environment variable',
  'settings.models.add': '+ Add Model',
  'settings.models.addRole': (v) => `Add ${v?.role ?? ''}`,
  'settings.models.saveAndUse': 'Save and use',
  'settings.models.chooseSaved':
    'Saved. Select a model from the list to use it.',
  'settings.models.addDisabled': 'Adding models is disabled by the host.',
  'settings.models.providerConfiguration': 'Provider configuration',
  'settings.models.providerWarningsTitle': 'Provider configuration warnings',
  'settings.models.editConfiguration': 'Edit configuration',
  'settings.models.displayName': 'Display name',
  'settings.models.wireApi': 'Wire API',
  'settings.models.wireApi.chatCompletions': 'Chat Completions',
  'settings.models.wireApi.responses': 'Responses API',
  'settings.models.purpose': 'Purpose',
  'settings.models.purpose.fast': 'Fast',
  'settings.models.purpose.vision': 'Vision',
  'settings.models.purpose.realtime': 'Realtime',
  'settings.models.badge.fast': 'Fast',
  'settings.models.badge.vision': 'Vision',
  'settings.models.badge.image': 'Image',
  'settings.models.badge.voice': 'Voice',
  'settings.models.badge.realtime': 'Live Voice',
  'settings.models.visionCapableHint': 'Supports image input',
  'settings.models.purposeNotSelectable': (v) =>
    `Configured for ${v?.purpose ?? ''} only — cannot be selected as the current chat model.`,
  'settings.models.scope': 'Scope',
  'settings.models.invalidBaseUrl':
    'Enter an http(s) URL without credentials, query parameters, or fragments.',
  'settings.models.envKeyTooLong':
    'Environment variable names cannot exceed 128 characters.',
  'settings.models.savedReference': 'Keep saved key reference',
  'settings.models.workspaceEndpoint':
    'This workspace endpoint needs a workspace ID before the region.',
  'settings.models.invalidEnvKey':
    'Use an environment variable name starting with a letter or underscore (A-Z, 0-9, _).',
  'settings.models.invalidVoiceWireApi':
    'Voice transcription requires OpenAI Chat Completions.',
  'settings.models.saveFailed': 'Failed to save model configuration',
  'settings.models.testConnection': 'Test connection',
  'settings.models.testingConnection': 'Testing…',
  'settings.models.testSaveFirst': 'Save changes before testing connection.',
  'settings.models.testConnected': (v) =>
    v?.latencyMs !== undefined ? `Connected (${v.latencyMs} ms)` : 'Connected',
  'settings.models.testFailed': 'Connection test failed',
  'settings.models.runtime': 'Runtime',
  'settings.models.savedConfiguration': 'Saved configuration',
  'settings.models.ambiguousWindow':
    'Multiple configurations share this route. Its context window cannot be edited here.',
  'settings.models.delete': 'Delete',
  'settings.models.cancel': 'Cancel',
  'settings.models.empty': 'No configured models yet.',
  'settings.models.loading': 'Loading models…',
  'settings.models.deleteFailed': 'Failed to delete model',
  'settings.models.runtimeSyncFailed':
    'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
  'model.autoVision': 'Auto-select',
  'model.capability.vision': 'Vision',
  'model.capability.audio': 'Audio',
  'settings.models.fallbacks.title': 'Model Fallbacks',
  'settings.models.fallbacks.hint': (v) =>
    `Select up to ${v?.max ?? 3}; tried in order when the main model is at capacity.`,
  'settings.models.fallbacks.confirm': 'Confirm',
  'settings.models.fallbacks.empty': 'No selectable models.',
  'settings.models.fallbacks.saveFailed': 'Failed to save fallback models',
  'settings.models.fallbacks.limitReached': (v) =>
    `Maximum of ${v?.max ?? 3} fallback models selected; deselect one to choose another.`,
  'settings.models.fallbacks.selectedOrder': 'Selected fallback order',
  'settings.models.fallbacks.moveUp': (v) => `Move ${v?.model ?? ''} up`,
  'settings.models.fallbacks.moveDown': (v) => `Move ${v?.model ?? ''} down`,
  'settings.models.fallbacks.remove': (v) => `Remove ${v?.model ?? ''}`,
  'settings.corrupted': (v) =>
    `Settings file was corrupted${v?.recovered === 'true' ? ' (recovered from backup)' : ''}`,
  'settings.label.ui.chatWidth': 'Chat width',
  'settings.description.ui.chatWidth':
    'Frontend-only chat content width. Stored in this browser.',
  'settings.arrowKeyHistory.label': 'Recall history with arrow keys',
  'settings.arrowKeyHistory.description':
    'Press Up or Down in the message box to recall previous prompts. Saved in this browser.',
  'settings.arrowKeyHistory.disabledByHost':
    'The host app has turned off arrow-key history recall.',
  'settings.label.ui.enableFollowupSuggestions': 'Enable Follow-up Suggestions',
  'settings.description.ui.enableFollowupSuggestions':
    followupRecapMessages.en.enabled,
  'settings.label.ui.followupSuggestionCount': 'Follow-up Suggestion Count',
  'settings.description.ui.followupSuggestionCount':
    followupRecapMessages.en.count,
  'settings.option.ui.chatWidth.1000': 'Regular',
  'settings.option.ui.chatWidth.wide': 'Ultra wide',
  'settings.label.visionModel': 'Vision Model',
  'settings.description.visionModel':
    'Image-capable model used as the vision bridge. Leave empty to auto-select.',
  // `/model --vision --timeout` writes this setting; kept here with the
  // settings strings so the transcript export drops them.
  'model.setVisionTimeout': 'Set Vision Bridge Timeout',
  'model.invalidOption': (v) => `Invalid /model option "${v?.option ?? ''}".`,
  'model.invalidVisionTimeout': (v) =>
    `Invalid --timeout value "${v?.value ?? ''}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.`,
  'settings.label.worktree.cleanArchived': 'Clean Archived Session Worktrees',
  'settings.description.worktree.cleanArchived':
    'When true and worktree.maxRetained is 0, retention sweeps still evict eligible archived session worktrees. Pinned, cron-bound, and sessions owning an open non-review PR stay protected. Active session worktrees remain untouched while worktree.maxRetained is 0. Has no effect when worktree.maxRetained is greater than 0, where archived worktrees are already reclaimed.',
};

export const SETTINGS_MESSAGES_ZH: Record<string, SettingsMessage> = {
  'appearance.title': '外观',
  'appearance.shared': 'CLI 明暗模式',
  'appearance.sharedHint': '用于终端。当前浏览器的明暗模式单独保存。',
  'appearance.mode': '颜色模式',
  'appearance.system': '跟随系统',
  'appearance.light': '浅色',
  'appearance.dark': '深色',
  'appearance.inherited': '跟随系统',
  'appearance.current': '当前模式',
  'appearance.theme': '主题',
  'appearance.themeHint': '选择预设，再调整颜色和字体。',
  'appearance.graphite-light': '柔和石墨',
  'appearance.classic-light': '经典白',
  'appearance.qwen-dark': 'Qwen 深色',
  'appearance.ink-dark': '墨蓝',
  'appearance.accent': '强调色',
  'appearance.accentHint': '用于选中控件和键盘焦点提示。',
  'appearance.default': '默认',
  'appearance.blue': '蓝色',
  'appearance.green': '绿色',
  'appearance.violet': '紫色',
  'appearance.amber': '琥珀色',
  'appearance.background': '背景',
  'appearance.backgroundHint': '设置对话内容的背景色。',
  'appearance.foreground': '前景',
  'appearance.foregroundHint': '设置主要文字的颜色。',
  'appearance.colorFormat': '请输入六位色值，例如 #336699。',
  'appearance.contrastLight':
    '请选择更浅的背景或更深的文字，保证内容清晰可读。',
  'appearance.contrastDark': '请选择更深的背景或更浅的文字，保证内容清晰可读。',
  'appearance.font': '字体',
  'appearance.fontHint': '设置菜单和控件的字体。',
  'appearance.sans': '系统',
  'appearance.serif': '衬线',
  'appearance.mono': '等宽',
  'appearance.advanced': '高级',
  'appearance.reset': '恢复当前主题',
  'appearance.inherit': '恢复跟随系统',
  'appearance.care': '关怀模式已增强对比度，关闭后恢复所选颜色。',
  'settings.label.experimental.generatedUi': 'Generated UI 生成式界面',
  'settings.description.experimental.generatedUi':
    '在 Web Shell 等受支持的本地会话中，用内置 Generated UI 展示交互视图。默认开启。关闭后立即作用于运行中的会话；在关闭状态下启动的会话，需要重新创建才能开启。',

  'settings.models.editWindow': '供应商窗口上限',
  'settings.modelPreferences.contextWindow': '上下文窗口',
  'settings.modelPreferences.tokens': 'tokens',
  'settings.modelPreferences.invalidWindow': (v) =>
    `请输入 1 至 ${v?.tokens ?? ''} 之间的整数。`,
  'settings.modelPreferences.alwaysOn': '始终开启',
  'settings.modelPreferences.providerDefault': '模型默认',
  'settings.modelPreferences.inherit': '恢复继承',
  'settings.modelPreferences.source.system': '管理策略',
  'settings.modelPreferences.source.user': '用户设置',
  'settings.modelPreferences.source.workspace': '工作区设置',
  'settings.modelPreferences.appliesNextTurn':
    '这些设置从下一轮起对所有跟随默认值的任务生效，包括已有任务。',
  'settings.modelPreferences.saveFailed': '无法保存模型偏好',
  'settings.modelPreferences.retry': '重试',
  'settings.modelPreferences.catalogChanged':
    '模型列表已变更，请重新加载模型并检查你的修改。',
  'settings.modelPreferences.reload': '重新加载模型',
  'settings.modelPreferences.unsavedIndicator': '有未保存更改',
  'settings.modelPreferences.unsavedDialogTitle': '有未保存的模型默认设置',
  'settings.modelPreferences.unsavedDialogDescription':
    '你有尚未保存的模型默认设置更改。现在离开将放弃这些更改。',
  'settings.modelPreferences.continueEditing': '继续编辑',
  'settings.modelPreferences.discardChanges': '放弃更改',
  'settings.models.windowHint':
    '留空根据模型 ID 自动推断。已有会话需重启后使用新窗口大小。',
  'settings.models.windowSaved': '已保存，重启已有会话后生效。',
  'settings.models.externalChangeNotice':
    '该配置已在其他位置更新。你的修改已保留，保存前请核对。',
  'settings.models.saved': '已保存',
  'model.setCompaction': '设置压缩模型',
  'settings.label.advisorModel': '顾问模型',
  'settings.label.serve.newSessionModel': '新主会话模型',
  'settings.description.serve.newSessionModel':
    '仅用于未指定模型的新 Web Shell 主会话，不影响已有会话。',
  'settings.label.serve.subSessionModel': '子会话模型',
  'settings.description.serve.subSessionModel':
    '可固定渠道或继承父会话已生效的模型。显式指定的模型优先。',
  'settings.option.serve.newSessionModel.default': '沿用代理默认模型',
  'settings.option.serve.newSessionModel.last-used': '沿用上次使用',
  'settings.option.serve.newSessionModel.inherit': '继承当前会话',
  'settings.option.serve.subSessionModel.default': '沿用代理默认模型',
  'settings.option.serve.subSessionModel.inherit': '继承父会话当前模型',
  'settings.option.serve.newSessionModel.unavailable': '渠道不可用，请重新选择',
  'settings.option.serve.subSessionModel.unavailable': '渠道不可用，请重新选择',
  'settings.label.serve.newSessionEffort': '新主会话推理强度',
  'settings.description.serve.newSessionEffort':
    '仅用于未指定推理强度的新 Web Shell 主会话；目标模型不支持的档位会自动适配。',
  'settings.option.serve.newSessionEffort.default': '沿用模型默认',
  'settings.option.serve.newSessionEffort.last-used': '沿用上次使用',
  'settings.option.serve.newSessionEffort.inherit': '继承当前会话',
  'settings.option.serve.newSessionEffort.lowest': '最低（支持关闭则关闭）',
  'settings.option.serve.newSessionEffort.balanced': '均衡',
  'settings.option.serve.newSessionEffort.highest': '最高可用',
  'settings.option.serve.newSessionEffort.none': '关闭',
  'settings.option.serve.newSessionEffort.low': '低',
  'settings.option.serve.newSessionEffort.medium': '中',
  'settings.option.serve.newSessionEffort.high': '高',
  'settings.option.serve.newSessionEffort.xhigh': '极高',
  'settings.option.serve.newSessionEffort.max': '最高',
  'settings.label.serve.subSessionEffort': '子会话推理强度',
  'settings.description.serve.subSessionEffort':
    '设置委派子会话的默认推理强度；目标模型不支持的档位会自动适配。',
  'settings.option.serve.subSessionEffort.default': '默认（本地自动继承）',
  'settings.option.serve.subSessionEffort.model-default': '沿用目标模型默认',
  'settings.option.serve.subSessionEffort.inherit': '继承父会话当前强度',
  'settings.option.serve.subSessionEffort.lowest': '最低（支持关闭则关闭）',
  'settings.option.serve.subSessionEffort.balanced': '均衡',
  'settings.option.serve.subSessionEffort.highest': '最高可用',
  'settings.option.serve.subSessionEffort.none': '关闭',
  'settings.option.serve.subSessionEffort.low': '低',
  'settings.option.serve.subSessionEffort.medium': '中',
  'settings.option.serve.subSessionEffort.high': '高',
  'settings.option.serve.subSessionEffort.xhigh': '极高',
  'settings.option.serve.subSessionEffort.max': '最高',
  'settings.label.compactionModel': '压缩模型',
  'settings.label.videoModel': '视频生成模型',
  'settings.description.videoModel':
    '选择已配置视频协议和 API 密钥的视频生成模型。',
  'settings.label.imageModel': '生图模型',
  'settings.label.voiceModel': '语音转写模型',
  'settings.description.advisorModel': '用于复查近期对话进展，默认使用主模型。',
  'settings.description.compactionModel':
    '用于压缩对话上下文，留空则使用主模型（推荐，优先复用提示词缓存）。',
  'settings.description.imageModel':
    '用于生成图片。添加自定义模型时选择“生图”用途，再在这里选择。',
  'settings.description.voiceModel':
    '用于将语音转成文字。添加自定义模型时选择“语音转写”用途，再在这里选择。',

  'settings.title': '设置',
  'settings.loading': '正在加载设置...',
  'settings.empty': '暂无可用设置。',
  'settings.footer': '↑↓ 导航  Enter 切换  Tab 切换作用域  r 刷新  ESC 关闭',
  'settings.footer.edit': 'Enter 保存  ESC 取消',
  'settings.footer.theme': '↑↓ 导航  Enter 选择  ESC 返回',
  'settings.scope.user': '用户',
  'settings.scope.workspace': '工作区',
  'settings.value.on': '开',
  'settings.value.off': '关',
  'settings.value.unset': '未设置',
  'settings.scope.browser': '仅本浏览器',
  'settings.scope.daemon': '守护进程',
  'settings.scope.desktop': '桌面应用',
  'settings.scope.workspaceFileHint':
    '修改将写入当前工作区的 .qwen/settings.json。',
  'settings.scope.userFileHint':
    '修改将写入全局配置 ~/.qwen/settings.json，对所有工作区生效。',
  'settings.scope.noWorkspaceSettingsInCategory':
    '此分类中的设置仅可在“用户”作用域中配置。',
  'settings.scope.noSettingsInCategory': '此分类下暂无可配置项。',
  'settings.scope.switchToUser': '切换到用户设置',
  'settings.search.placeholder': '搜索设置…',
  'settings.search.ariaLabel': '搜索设置',
  'settings.search.clear': '清空搜索',
  'settings.search.clearFilters': '清除筛选',
  'settings.search.resultsCount': (v) => `共找到 ${v?.count ?? 0} 项设置`,
  'settings.search.noResults': '没有匹配当前搜索或筛选条件的设置项。',
  'settings.filter.modifiedOnly': '仅看已修改',
  'settings.filter.noModified': (v) =>
    `当前${v?.scope ?? ''}作用域下暂无已覆盖的设置项。`,
  'settings.action.edit': '编辑',
  'settings.action.select': '选择',
  'settings.action.save': '保存',
  'settings.action.reset': '重置',
  'settings.reset.ariaLabel': (v) => `清除 ${v?.label ?? ''} 覆盖`,
  'settings.reset.unsupported': '清除覆盖需要更新版本的守护进程。',
  'settings.source.default': '默认',
  'settings.source.inherited': (v) => `继承自${v?.scope ?? ''}`,
  'settings.source.overriddenIn': (v) => `由${v?.scope ?? ''}覆盖`,
  'settings.defaultValue': (v) => `默认：${v?.value ?? ''}`,
  'settings.modifiedIn': (v) => `（已在${v?.scope ?? ''}中修改）`,
  'settings.alsoModifiedIn': (v) => `（同时在${v?.scope ?? ''}中修改）`,
  'settings.invalidNumber': '无效数字',
  'settings.autoCompactThreshold.invalid': (v) =>
    `请输入 ${v?.min ?? ''} 到 ${v?.max ?? ''} 之间的百分比。`,
  'settings.invalidInteger': '请输入整数。',
  'settings.numberOutOfRange': (v) =>
    `请输入 ${v?.min ?? ''} 至 ${v?.max ?? ''} 之间的数值。`,
  'settings.numberTooSmall': (v) => `数值不能小于 ${v?.min ?? ''}。`,
  'settings.numberTooLarge': (v) => `数值不能大于 ${v?.max ?? ''}。`,
  'settings.tightenOnlyHint': '工作区仅可收紧用户级设置，不能放宽。',
  'settings.requiresRestart': '此更改需要重启后才能生效。',
  'settings.requiresRestartHint': '需重启',
  'settings.requiresRestartItems': (v) => `待生效项：${v?.items ?? ''}`,
  'settings.localControl.title': '本地控制',
  'settings.localControl.description':
    '通过同一受信任网络中的手机继续当前 Qwen Code 会话。',
  'settings.localControl.on': '已开启',
  'settings.localControl.off': '关闭',
  'settings.localControl.network': '本地网络',
  'settings.localControl.selectNetwork': '选择网络',
  'settings.localControl.qr': '本地控制二维码',
  'settings.localControl.enable': '开启本地控制',
  'settings.localControl.disable': '断开手机访问',
  'settings.localControl.explicitPick': '守护进程启动时指定',
  'settings.localControl.encrypted': '已加密',
  'settings.localControl.unencrypted':
    '未加密，仅限受信任网络；网络变化后请重新启用',
  'settings.localControl.awake': '这台 Mac 将保持唤醒',
  'settings.localControl.maySleep': '这台 Mac 可能进入睡眠',
  'settings.localControl.urlRedacted':
    '由于该守护进程未配置 bearer token，配对 URL 不在此显示。它已打印到运行守护进程的终端，请到该终端获取配对 URL 完成配对。',
  'settings.localControl.openDaemonStatus': '守护进程状态',
  'settings.localControl.openConnections': '远程访问与连接',
  'settings.localControl.openInSettings': '在设置中打开本地控制',
  'settings.models.title': '模型',
  'settings.models.sessionDefaults': '会话默认模型',
  'settings.models.auxiliary': '辅助模型',
  'settings.models.media': '多媒体',
  'settings.models.advanced': '高级设置',
  'settings.models.refresh': '刷新',
  'settings.models.refreshModels': '刷新模型列表',
  'settings.models.count': (v) => `${v?.count ?? 0} 个模型`,
  'settings.models.current': '当前',
  'settings.models.currentSummary': (v) => `当前：${v?.model ?? ''}`,
  'settings.models.switchBlocked': '会话正在加载或同步，暂时无法切换模型。',
  'settings.models.switchOtherWorkspace':
    '模型切换仅作用于当前会话所在工作区。请在该工作区打开会话后再切换模型。',
  'settings.models.welcomePreselectHint':
    '仅预选下一次新建会话使用的模型；会话启动前不会更新 settings.json。',
  'settings.models.filter': '筛选模型',
  'settings.models.noMatches': '没有匹配的模型。',
  'settings.models.actions': '模型操作',
  'settings.models.otherWorkspaceNotice':
    '当前显示所选工作区的模型；添加、删除、修改供应商窗口上限以及下方的每模型默认参数都作用于所选工作区，设为当前对话模型仍只作用于当前活动工作区。',
  'settings.models.deleteTitle': (v) => `删除 ${v?.model ?? ''}？`,
  'settings.models.deleteDescription': '该模型会从配置中移除，之后不能再选用。',
  'settings.models.deleteScopeFile': '配置文件',
  'settings.models.deleteImpactTitle': '删除时将同步清除或更新以下引用：',
  'settings.models.deleteImpactActiveModel': '当前激活模型（将清除当前选择）',
  'settings.models.deleteImpactFallbacks': (v) =>
    `${v?.label ?? ''}（将从回退列表移除）`,
  'settings.models.defaults': '模型默认设置',
  'settings.models.name': '模型名称',
  'settings.models.thinking': '思考',
  'settings.models.modified': (v) => `已修改 ${v?.count ?? 0} 个模型`,
  'settings.models.contextShort': (v) => `上下文 ${v?.tokens ?? ''}`,
  'settings.models.endpoint': '端点',
  'settings.models.edit': '修改',
  'settings.models.save': '保存设置',
  'settings.modelPreferences.windowHint': (v) =>
    `上下文窗口上限为 ${v?.tokens ?? ''} tokens，留空继承。`,
  'settings.models.credentialEnv': '密钥环境变量',
  'settings.models.add': '+ 增加模型',
  'settings.models.addRole': (v) => `添加${v?.role ?? ''}`,
  'settings.models.saveAndUse': '保存并使用',
  'settings.models.chooseSaved': '已保存，请从列表中选择要使用的模型。',
  'settings.models.addDisabled': '宿主已禁用添加模型。',
  'settings.models.providerConfiguration': '供应商配置',
  'settings.models.providerWarningsTitle': '供应商配置警告',
  'settings.models.editConfiguration': '编辑配置',
  'settings.models.displayName': '显示名称',
  'settings.models.wireApi': '接口协议',
  'settings.models.wireApi.chatCompletions': 'Chat Completions',
  'settings.models.wireApi.responses': 'Responses API',
  'settings.models.purpose': '用途',
  'settings.models.purpose.fast': '快速模型',
  'settings.models.purpose.vision': '视觉模型',
  'settings.models.purpose.realtime': '实时语音',
  'settings.models.badge.fast': '快速',
  'settings.models.badge.vision': '视觉',
  'settings.models.badge.image': '生图',
  'settings.models.badge.voice': '语音',
  'settings.models.badge.realtime': '实时语音',
  'settings.models.visionCapableHint': '支持图像输入',
  'settings.models.purposeNotSelectable': (v) =>
    `仅用于${v?.purpose ?? ''}，无法设为当前对话模型。`,
  'settings.models.scope': '作用域',
  'settings.models.invalidBaseUrl':
    '请输入不带凭据、查询参数或片段的 http(s) 地址。',
  'settings.models.envKeyTooLong': '环境变量名不能超过 128 个字符。',
  'settings.models.savedReference': '沿用已保存的密钥引用',
  'settings.models.workspaceEndpoint':
    '此地址缺少工作空间 ID，请在地域前加上工作空间 ID。',
  'settings.models.invalidEnvKey':
    '请使用以字母或下划线开头的环境变量名（仅含 A-Z、0-9、_）。',
  'settings.models.invalidVoiceWireApi':
    '语音转写模型需要 OpenAI Chat Completions 协议。',
  'settings.models.saveFailed': '保存模型配置失败',
  'settings.models.testConnection': '测试连接',
  'settings.models.testingConnection': '正在测试…',
  'settings.models.testSaveFirst': '请先保存修改后再测试连接。',
  'settings.models.testConnected': (v) =>
    v?.latencyMs !== undefined ? `连接成功（${v.latencyMs} ms）` : '连接成功',
  'settings.models.testFailed': '连接测试失败',
  'settings.models.runtime': '运行时',
  'settings.models.savedConfiguration': '已保存配置',
  'settings.models.ambiguousWindow':
    '多个配置共用此模型端点，无法在此修改窗口大小。',
  'settings.models.delete': '删除',
  'settings.models.cancel': '取消',
  'settings.models.empty': '暂无配置的模型。',
  'settings.models.loading': '正在加载模型…',
  'settings.models.deleteFailed': '删除模型失败',
  'settings.models.runtimeSyncFailed':
    '更改已保存，但无法刷新正在运行的会话。请重启 qwen serve 后再使用更新后的模型列表。',
  'model.autoVision': '自动选择',
  'model.capability.vision': '视觉',
  'model.capability.audio': '音频',
  'settings.models.fallbacks.title': '模型回退',
  'settings.models.fallbacks.hint': (v) =>
    `最多选择 ${v?.max ?? 3} 个；主模型容量不足时按顺序回退。`,
  'settings.models.fallbacks.confirm': '确认',
  'settings.models.fallbacks.empty': '暂无可选模型。',
  'settings.models.fallbacks.saveFailed': '保存回退模型失败',
  'settings.models.fallbacks.limitReached': (v) =>
    `最多可选 ${v?.max ?? 3} 个回退模型；请先取消一个再选择其他。`,
  'settings.models.fallbacks.selectedOrder': '已选回退顺序',
  'settings.models.fallbacks.moveUp': (v) => `上移 ${v?.model ?? ''}`,
  'settings.models.fallbacks.moveDown': (v) => `下移 ${v?.model ?? ''}`,
  'settings.models.fallbacks.remove': (v) => `移除 ${v?.model ?? ''}`,
  'settings.corrupted': (v) =>
    `设置文件已损坏${v?.recovered === 'true' ? '（已从备份恢复）' : ''}`,
  'settings.label.ui.chatWidth': '屏宽',
  'settings.description.ui.chatWidth':
    '纯前端的聊天内容宽度设置，保存在当前浏览器中。',
  'settings.arrowKeyHistory.label': '用上下键寻回历史消息',
  'settings.arrowKeyHistory.description':
    '在消息输入框中按 ↑ 或 ↓ 可寻回历史消息。此设置保存在当前浏览器中。',
  'settings.arrowKeyHistory.disabledByHost': '宿主应用已关闭方向键历史寻回。',
  'settings.option.ui.chatWidth.1000': '常规',
  'settings.option.ui.chatWidth.wide': '超宽',
  'settings.category.General': '通用',
  'settings.category.Review': '代码评审',
  'settings.category.UI': '界面',
  'settings.category.Privacy': '隐私',
  'settings.category.Model': '模型',
  'settings.category.Context': '上下文',
  'settings.category.Tools': '工具',
  'settings.category.Daemon': '守护进程',
  'settings.category.Connections': '连接',
  'settings.category.Archived': '归档会话',
  'settings.category.Desktop': '桌面',
  'desktopConversations.title': '会话文件夹',
  'desktopConversations.description':
    '独立会话存放工作文件的位置。选择 iCloud 之外的本地文件夹，可避免这些文件占用 iCloud 存储空间。未选择文件夹时，使用守护进程的默认位置。',
  'desktopConversations.warning':
    '更换文件夹会重启 Qwen Code。已有会话仍保留在旧文件夹中——不会移动或删除任何文件——只有新会话使用新文件夹。',
  'desktopConversations.daemonDefault': '守护进程默认',
  'desktopConversations.default': '默认',
  'desktopConversations.choose': '选择文件夹…',
  'desktopConversations.reset': '使用默认位置',
  'desktopConversations.loading': '加载中…',
  'desktopConversations.loadFailed': '无法读取会话文件夹设置。',
  'desktopConversations.restarting': '已保存，Qwen Code 正在用新文件夹重启。',
  'desktopConversations.changeFailed': '无法更换文件夹',
  'settings.category.Experimental': '实验性',
  'settings.category.Advanced': '高级',
  'settings.label.general.enableAutoUpdate': '启用自动更新',
  'settings.description.general.enableAutoUpdate': '启动时自动检查并安装更新。',
  'settings.label.general.showSessionRecap': '显示会话回顾',
  'settings.description.general.showSessionRecap':
    '离开一段时间后返回时，在输入区上方自动显示可展开的两行“上次停在这里”的回顾。默认关闭。也可以随时使用 /recap 手动触发。',
  'settings.label.general.sessionRecapAwayThresholdMinutes':
    '会话回顾离开阈值（分钟）',
  'settings.description.general.sessionRecapAwayThresholdMinutes':
    '终端失焦多少分钟后，下一次重新聚焦时触发自动回顾。默认与 Claude Code 一致为 5 分钟；如果只是短暂切换窗口，可以调高。',
  'settings.label.general.cleanupPeriodDays': '清理周期（天）',
  'settings.description.general.cleanupPeriodDays':
    '~/.qwen/file-history/ 中用于 /rewind 的会话备份、以及 runtime debug/ 目录下的会话 debug 日志的保留天数。后台清理最多每天运行一次。设为 0 表示最小保留（约 1 小时），仍会保护最近一小时触碰过的会话和当前活动会话。',
  'settings.label.general.gitCoAuthor.commit': '归因：commit',
  'settings.description.general.gitCoAuthor.commit':
    '通过 Qwen Code 创建 commit 时，添加 Co-authored-by trailer，并写入逐文件 AI 归因 git note。关闭后两者都会跳过。',
  'settings.label.general.gitCoAuthor.pr': '归因：PR',
  'settings.description.general.gitCoAuthor.pr':
    '运行 gh pr create 时，在 PR 描述中追加 Qwen Code 归因行。',
  'settings.label.general.language': '语言：界面',
  'settings.description.general.language':
    '用户界面的语言。使用 auto 可根据系统设置自动检测；也可以在 ~/.qwen/locales/ 中放置 JS 语言文件来使用自定义语言代码。',
  'settings.label.general.outputLanguage': '语言：模型输出',
  'settings.description.general.outputLanguage':
    '模型回复使用的语言。留空表示自动跟随你的输入语言（auto）。修改会重写当前会话读取的 output-language.md，并立即作用于当前会话。',
  'settings.placeholder.general.outputLanguage': '自动（跟随输入）',
  'settings.option.general.outputLanguage.useCustom': (v) =>
    `使用“${v?.value ?? ''}”`,
  'settings.label.general.displayLanguage': '语言：显示翻译',
  'settings.description.general.displayLanguage':
    '在终端和 Web Shell 中把模型的回复和展开的思考翻译成该语言显示。模型照常回答；存储的对话、模型读到的内容和复制的文本保持原文。每个翻译的块调用一次 fast model，未设置时使用会话模型。无需安装任何东西，也无需打开实验性功能。修改后新会话生效。',
  'settings.option.general.displayLanguage.off': '关闭',
  'settings.option.general.displayLanguage.zh-CN': '简体中文',
  'settings.option.general.displayLanguage.en': 'English',
  'settings.option.general.displayLanguage.ru': '俄语',
  'settings.option.general.displayLanguage.ja': '日语',
  'settings.option.general.displayLanguage.ko': '韩语',
  'settings.label.general.preventSystemSleep': '运行时防止系统睡眠',
  'settings.description.general.preventSystemSleep':
    '当 Qwen Code 正在流式生成模型回复或执行工具时防止系统睡眠。空闲输入状态和权限确认状态不会阻止睡眠。',
  'settings.label.review.attribution': '归因：review',
  'settings.description.review.attribution':
    '向 GitHub 发布的 review 正文和行内评论会追加标注模型与 CLI 版本的归因页脚（例如“_— qwen3-coder via Qwen Code /review (v0.21.2)_”）。关闭后发布的 review 不带可见 AI 归因：没有页脚，评论和正文列表中也没有“**[Critical]**”/“**[Suggestion]**”严重级别标记。无归因内容在原始文本中仍可识别：每条评论携带不可见的严重级别标记（“<!-- qwen-review critical -->”），review 正文携带 ledger 标记（“<!-- qwen-review-ledger ... -->”）——读取评论内容的自动化（GitHub API 自动化、与此设置联动的工作流）仍能识别 /review 产物，presubmit 重复检测也能凭严重级别标记识别评审账号的历史评论（其他账号的无归因评论除外）。另一影响：qwen-autofix 的仅 Critical 模式（第 5 轮后启用，或计数窗口的 diff 增长预算触发时提前启用）将无法把已发布的发现识别为 Critical 而推迟处理。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.label.review.effort': '默认 effort：review',
  'settings.description.review.effort':
    '/review 在未给出 --effort、也没有项目记住的显式强度时的默认强度。“auto”保持内置规则（PR 用 high，本地改动用 medium）。显式指定或被记住的强度仍然优先；生效的 --comment 仍强制 high，--fix 仍保底 medium。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.option.review.effort.auto': '自动（PR 用 high，本地用 medium）',
  'settings.option.review.effort.low': '低',
  'settings.option.review.effort.medium': '中',
  'settings.option.review.effort.high': '高',
  'settings.label.review.comment': '默认发布评论：review',
  'settings.description.review.comment':
    '把每次 PR /review 视为带 --comment 执行：不加旗标也会把发现发布到 PR。发布仍绑定调用时指定的 PR。仅在你希望评审总是发布时开启。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.label.review.severityFloor': '发布下限：review',
  'settings.description.review.severityFloor':
    'PR /review 未指定 --severity-floor 时的最低发布级别。“auto”保持随轮次自适应的默认值：第 5 轮及以前发布 Suggestion，第 6 轮起只发布 Critical，其余本可发布的高置信 Suggestion 会被记录并推迟（低置信和 Nice-to-have 发现一如既往只留在终端）；“auto”下第 2–5 轮还会推迟针对上一轮以来未变更代码的新 Suggestion——正是这套规则防止评审轮次把 PR 越滚越大。“critical”从第 1 轮起就采用该姿态；“suggestion”每轮都发布 Suggestion。非 PR 目标没有轮次概念，忽略此项。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.option.review.severityFloor.auto': '自动（第 6 轮起仅 Critical）',
  'settings.option.review.severityFloor.critical': '仅 Critical（每轮）',
  'settings.option.review.severityFloor.suggestion': 'Suggestion 与 Critical',
  'settings.label.review.reverseAuditRounds': '反向审计轮次上限：review',
  'settings.description.review.reverseAuditRounds':
    '降低每次高强度评审中反向审计循环的轮次上限。上限通常按 diff 拓扑选择（小 diff 10 轮、分块 5 轮；巨型 diff 在有评审截止时间时为 3、没有时为 5——这一削减是为了应对 CI 上限，只在上限存在时生效），因为一轮在小 diff 上花费一个 agent，在巨型 diff 上约 90 分钟。此设置只能降低适用档位，不能提高：非正整数或超出范围的值（低于 3 或高于计划本身的档位）会被忽略，档位保持不变——此处的 JSON Schema 没有 integer 类型，小数能通过编辑器校验，但会在运行时被丢弃。启用前请理解代价：循环在连续两轮无新发现时结束，压低上限不会让评审更快收敛，只会让评审更常在收敛前停止——每次这种停止都会披露为未评审范围，且结论上限压到 Comment，更省钱的评审也因此无法再给出 Approve。想整体降低评审开销，请优先用“effort”。此设置没有任何让循环跑更久的效果：评审截止时间约束单次运行而非延长它，在巨型 diff 上设置截止时间会把上限从 5 降到 3 而非提高。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.label.output.showTimestamps': '显示时间戳',
  'settings.description.output.showTimestamps':
    '在每条助手回复前显示 [HH:MM:SS] 时间戳。',
  'settings.label.review.sandbox': '沙箱隔离被评审代码：review',
  'settings.description.review.sandbox':
    '在隔离边界内运行被评审仓库自己的命令——共享内核沙箱下采用两阶段依赖安装（联网 `--ignore-scripts` 获取 + 离线生命周期脚本重建）、构建、测试套件及变异探针——而不是直接以你的身份运行；非沙箱命令会继承评审进程的全部环境（在 CI 上含模型与 GitHub 凭据）。“auto”优先使用 docker/podman 硬化容器，Linux 无容器时回退到 `bwrap`，均不可用时直接运行；“required”拒绝在沙箱外执行，仅令依赖执行的证据不可用而不中止评审；“tiered”按信任分档（受信 PR 用容器/`bwrap`，不可信或高风险走硬件隔离，fail-closed）；“off”保持默认直接运行。仅在 User/System/SystemDefaults 作用域生效，忽略 Workspace 作用域。',
  'settings.option.review.sandbox.off': '关闭（直接运行被评审代码）',
  'settings.option.review.sandbox.auto':
    '自动（容器或 Linux bwrap 可用时使用）',
  'settings.option.review.sandbox.required': '强制（绝不在沙箱外运行）',
  'settings.label.review.approachRounds': '方向提示轮次阈值：review',
  'settings.description.review.approachRounds':
    '一个 PR 要达到多少轮评审之后，评审才可以追加一段提示性文字，说明看起来成问题的是改动的方向而不是当前补丁本身。它只在 diff 自评审首次测量以来也膨胀了数倍时出现，且从不出现在 Approve 上。它仅是披露：不新增发现、不改变结论、不阻塞任何事——它存在的原因是每条发现都锚定在当前 diff 的某一行上，所以评审能报告某个方向在哪里漏，却永远说不出换个方向能一次性消除所有这些漏洞。保持 0 表示用内置的 5 轮阈值；调大让这段文字更晚出现；设得非常大则彻底关闭。非正整数的值会被忽略。仅在 User、System、SystemDefaults 作用域生效；Workspace 作用域的值会被忽略，仓库无法为其评审者设定评审策略。',
  'settings.label.ui.theme': '主题',
  'settings.description.ui.theme': '界面的颜色主题。',
  'settings.invalidBrandName': '品牌名称最多 80 个字符。',
  'settings.invalidBrandLogoPath':
    '请使用 brand/team.svg 格式。文件名以英文字母或数字开头，仅限英文字母、数字、短横线和下划线。',
  'settings.label.ui.brand.name': '品牌名称',
  'settings.description.ui.brand.name':
    'Web Shell 显示的名称，最多 80 个字符。清空可恢复默认名称。',
  'settings.label.ui.brand.logoPath': '品牌 Logo',
  'settings.description.ui.brand.logoPath':
    '填写路径，例如 brand/team.svg。仅支持不超过 32 KiB 的 SVG 文件，须直接放在服务器上用户配置文件旁的 brand/ 目录中。清空可恢复默认 Logo。',
  'settings.label.ui.allowedApprovalModes': 'Web Shell 审批模式',
  'settings.description.ui.allowedApprovalModes':
    'Web Shell 默认提供 default、auto-edit、auto 和 yolo。空列表（[]）隐藏所有选项。宿主设置优先，工作区设置会被忽略。仅控制显示哪些选项，不改变当前模式或后端权限。',
  'settings.label.ui.hideTips': '隐藏提示',
  'settings.description.ui.hideTips': '隐藏界面中的帮助提示。',
  'settings.label.ui.enableWelcomeBack': '显示欢迎回来对话框',
  'settings.description.ui.enableWelcomeBack':
    '回到有历史会话的项目时显示欢迎回来对话框。选择“开始新的聊天会话”后，在项目摘要变化前不会再次显示。',
  'settings.label.ui.enableUserFeedback': '启用用户反馈',
  'settings.description.ui.enableUserFeedback':
    '对话结束后显示可选反馈对话框，帮助改进 Qwen 表现。',
  'settings.label.ui.enableFollowupSuggestions': '启用后续建议',
  'settings.description.ui.enableFollowupSuggestions':
    followupRecapMessages['zh-CN'].enabled,
  'settings.label.ui.followupSuggestionCount': '后续建议条数',
  'settings.description.ui.followupSuggestionCount':
    followupRecapMessages['zh-CN'].count,
  'settings.label.ui.compactMode': '紧凑模式',
  'settings.description.ui.compactMode':
    '已退役：紧凑视图在 TUI 和 Web Shell 中都始终开启。保留此键是为了让既有设置文件不再出现告警。',
  'settings.label.ui.shellOutputMaxLines': 'Shell 输出最大行数',
  'settings.description.ui.shellOutputMaxLines':
    '内联显示的 shell 输出最大行数。设为 0 可取消限制并显示完整输出；隐藏行数仍会通过 +N lines 指示器展示。',
  'settings.label.ui.disableWorkflowKeywordTrigger': '禁用 Workflow 关键词触发',
  'settings.description.ui.disableWorkflowKeywordTrigger':
    '开启后，提示词中提到 `workflow` 一词不再会把本轮软引导向 Workflow 工具（页脚的 `workflow active` 指示也会被抑制）。仅在启用 workflow 功能时生效。',
  'settings.label.ui.showStatusInTitle': '在标题栏显示状态',
  'settings.description.ui.showStatusInTitle':
    '在终端窗口标题中显示 Qwen Code 会话名称和状态。',
  'settings.label.ui.showResponseTokensPerSecond': '显示回复 Tokens/秒',
  'settings.description.ui.showResponseTokensPerSecond':
    '模型流式输出时，在回复 token 计数旁显示实时的 tokens/秒估值。下个会话生效。',
  'settings.label.ui.sidebar.showPrWatches': '显示 PR 监视入口',
  'settings.description.ui.sidebar.showPrWatches':
    '在 Web Shell 侧栏列出 PR 监视入口。关闭只隐藏按钮——监视继续运行，/autofix-pr 仍可打开该页面。',
  'settings.label.ui.sidebar.showGoals': '显示目标入口',
  'settings.description.ui.sidebar.showGoals':
    '在 Web Shell 侧栏列出目标入口。关闭只隐藏按钮——目标继续运行，/goal 仍可打开该页面。',
  'settings.label.ui.sidebar.showArtifacts': '显示产物入口',
  'settings.description.ui.sidebar.showArtifacts':
    '在 Web Shell 侧栏列出产物入口。关闭只隐藏工作区产物库按钮——会话自身的产物面板不受影响。',
  'settings.label.ui.sidebar.showResourceStrip': '常驻资源水位条',
  'settings.description.ui.sidebar.showResourceStrip':
    '即使系统健康，也在 Web Shell 侧栏顶部固定显示紧凑的 Daemon 负载、内存与磁盘余量条。',
  'settings.label.ui.showModelHealth': '显示模型健康度',
  'settings.description.ui.showModelHealth':
    '在 Web Shell 模型选择器中显示近期模型健康度指标。',
  'settings.label.ui.showModelChannels': '显示模型渠道',
  'settings.description.ui.showModelChannels':
    '在 Web Shell 模型选择器中显示渠道短标识、本地别名和近期观测。',
  'settings.label.ui.showToolCallDetails': '显示工具调用详情',
  'settings.description.ui.showToolCallDetails':
    '内联显示工具的参数和结果。关闭后普通工具调用渲染为单行摘要；在虚拟化历史中点击摘要或按 Ctrl+O 可展开详情。审批提示、用户主动发起的 shell 命令和获得焦点的交互式 shell 保持展开。',
  'settings.label.privacy.usageStatisticsEnabled': '启用使用统计',
  'settings.description.privacy.usageStatisticsEnabled': '启用使用统计收集。',
  'settings.label.fastModel': '快速模型',
  'settings.description.fastModel':
    '用于生成提示建议和推测执行的模型。留空则使用主模型。较小/更快的模型（例如 qwen3-coder-flash）可以降低延迟和成本。',
  'settings.label.visionModel': '视觉模型',
  'settings.description.visionModel':
    '用于视觉桥接的图像能力模型。留空则自动选择。',
  'model.setVisionTimeout': '设置视觉桥接超时',
  'model.invalidOption': (v) => `无效的 /model 选项“${v?.option ?? ''}”。`,
  'model.invalidVisionTimeout': (v) =>
    `无效的 --timeout 值 "${v?.value ?? ''}"。请使用正整数秒数，例如 60、60s 或 90000ms。`,
  'settings.label.visionBridgeTimeoutMs': '视觉桥接超时（毫秒）',
  'settings.description.visionBridgeTimeoutMs':
    '视觉桥接图片转写调用的单次超时（毫秒，正整数，最大 2147483647）。留空使用内置的 30 秒。视觉端点较慢或经过代理时可调大。也可用 /model --vision --timeout <秒数> 设置。',
  'settings.label.modelFallbacks': '模型回退',
  'settings.description.modelFallbacks':
    '主模型遇到容量错误（429/503/529）时按序尝试的回退模型 ID 列表（逗号分隔，最多 3 个）。例如“qwen-plus,qwen-turbo”。可用 CLI --fallback-model 设置。',
  'settings.label.model.reasoningEffort': '默认推理强度',
  'settings.description.model.reasoningEffort':
    '仅适用于未单独保存推理强度的模型。服务商会将其映射到支持的档位。未设置时使用模型或服务商的默认值。',
  'settings.option.model.reasoningEffort.low': '低',
  'settings.option.model.reasoningEffort.medium': '中',
  'settings.option.model.reasoningEffort.high': '高',
  'settings.option.model.reasoningEffort.xhigh': '极高',
  'settings.option.model.reasoningEffort.max': '最高',
  'settings.label.mcpServers': 'MCP 服务器',
  'settings.description.mcpServers': 'MCP 服务器配置。',
  'settings.label.advisorMaxUses': 'Advisor 会话调用上限',
  'settings.description.advisorMaxUses':
    '每个会话中 Advisor 原生请求的最大次数，由执行器及其子代理共享。失败的请求也计数。0 表示不限制。每次请求都会把会话内容发送给所选服务商并消耗额外 token。仅 user 和 system 作用域的设置生效。',
  'settings.label.context.autoCompactThreshold': '自动压缩阈值',
  'settings.description.context.autoCompactThreshold':
    '自动压缩上下文的百分比上限，范围为 1%（0.01）到 100%（1），默认值为 85%（0.85）。较小的上下文窗口可能会提前压缩，以便为摘要留出空间。',
  'settings.label.context.fileFiltering.respectGitIgnore': '遵守 .gitignore',
  'settings.description.context.fileFiltering.respectGitIgnore':
    '搜索时遵守 .gitignore 文件。',
  'settings.label.context.fileFiltering.respectQwenIgnore': '遵守 .qwenignore',
  'settings.description.context.fileFiltering.respectQwenIgnore':
    '搜索时遵守 .qwenignore 文件。',
  'settings.label.context.fileFiltering.enableFuzzySearch': '启用模糊搜索',
  'settings.description.context.fileFiltering.enableFuzzySearch':
    '搜索文件时启用模糊搜索。',
  'settings.label.tools.toolSearch.enabled': '启用 ToolSearch',
  'settings.description.tools.toolSearch.enabled':
    '启用后，deferred 工具会先通过 ToolSearch 检查 schema，再通过 ToolCall 调用。桥接的查看与调用保持工具声明列表稳定——桥接不会把 reveal 的工具重新声明——从而减少提示词大小且不触碰 prompt-cache 前缀。但声明列表并非不可变：会话仍会在以下情况重新声明——恢复会话时；工具集刷新（MCP 发现、会话中首次进入计划模式、子代理定义变更）在实时历史中发现对某个仍隐藏的 deferred 工具的直接调用时；子代理定义变更改写 agent 工具自身描述时；以及 MCP server 在会话中以 alwaysLoadTools: true 注册时。',
  'settings.label.tools.toolSearch.threshold': '延迟工具预载阈值（%）',
  'settings.description.tools.toolSearch.threshold':
    '会话启动时为预载延迟工具（内置打包工具和 MCP 工具）划出的上下文窗口百分比预算。当所有延迟工具的 schema 都在预算内时，会在会话开始时全部声明而非按需加载，省去首次使用前的一次 tool_search 桥接往返。设为 0 表示不做基于阈值的预载，延迟工具按需经 ToolSearch + ToolCall 桥加载。',
  'settings.label.tools.webSearch.enabled': '启用 WebSearch',
  'settings.description.tools.webSearch.enabled':
    '设为 false 可禁用内置 web_search 工具。启动时自动启用要求 enabled、model 以及仅限环境变量配置的后端均保持未设置；设为 true 时，只有在仅限环境变量配置的后端也未设置时才允许自动推导，否则必须配置模型。环境变量覆盖：ENABLE_WEB_SEARCH。',
  'settings.label.tools.webSearch.model': '搜索模型',
  'settings.description.tools.webSearch.model':
    '显式搜索路径的模型选择器（“modelId”或“authType:modelId”）。设置了 WEB_SEARCH_BASE_URL 时，它是该端点的纯模型 ID；否则必须匹配带 envKey 的 DashScope 兼容 modelProviders 条目。自动路径使用 qwen3.8-flash。环境变量覆盖：WEB_SEARCH_MODEL。',
  'settings.label.tools.webSearch.webExtractor': '打开搜索结果页',
  'settings.description.tools.webSearch.webExtractor':
    '允许搜索 agent 打开并阅读搜索结果页（DashScope web_extractor），让回答更有依据。DashScope 对此单独计费。环境变量覆盖：WEB_SEARCH_EXTRACTOR。',
  'settings.label.tools.webSearch.timeoutMs': '搜索超时（毫秒）',
  'settings.description.tools.webSearch.timeoutMs':
    '一次 web_search 调用的总时间预算，单位毫秒（默认 120000，上限 600000；其他取值回落到默认值）。搜索 agent 会执行多个查询并可能打开结果页；超出预算时，只要已有至少一次搜索调用完成，就返回已到达的部分结果——如果预算在第一个搜索调用完成前耗尽，工具改为报告超时错误，因为没有任何已执行搜索的叙述不是可审计的证据。低于此预算的单工具执行上限（QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS）会先触发并丢弃部分结果；请让该上限高于此处的预算。环境变量覆盖：WEB_SEARCH_TIMEOUT_MS。',
  'settings.label.tools.webSearch.maxPerSession': '每会话最大搜索次数',
  'settings.description.tools.webSearch.maxPerSession':
    '单个会话中 web_search 调用的最大次数（默认 200，上限 10000；其他取值回落到默认值）。计数与子代理共享，会话切换时重置（/clear、/resume、分支）。达到上限后跳过后续搜索，并告知模型用已收集的内容继续。环境变量覆盖：WEB_SEARCH_MAX_PER_SESSION。',
  'settings.label.tools.listDirectory.enabled': '启用 ListDirectory',
  'settings.description.tools.listDirectory.enabled':
    '启用内置 list_directory 工具。默认关闭；当它被显式列入 coreTools 白名单（--core-tools / tools.core）时会自动启用。',
  'settings.label.tools.mode': '工具调用模式',
  'settings.description.tools.mode':
    '直接调用、在独立沙箱里执行代码，或在主会话中保留 REPL 变量。安全和精简模式直接调用。',
  'settings.option.tools.mode.direct': '直接调用',
  'settings.option.tools.mode.code_mode': '代码模式',
  'settings.option.tools.mode.repl': '持久化 REPL',
  'settings.label.tools.todoWrite.enabled': '启用 Todo Write',
  'settings.description.tools.todoWrite.enabled':
    '启用内置 todo_write 工具及其系统提示词引导。',
  'settings.label.tools.workflowsEnabled': '动态 Workflow',
  'settings.description.tools.workflowsEnabled':
    '启用 Workflow 工具：模型可以编写并运行一个编排多个子代理并行工作的脚本。默认关闭；一次运行可能派发大量子代理并相应消耗 token。QWEN_CODE_ENABLE_WORKFLOWS=1 和 QWEN_CODE_DISABLE_WORKFLOWS=1 环境变量会覆盖此设置（禁用时优先）。与 Session Workflow 的计划并审阅视图无关；要阻止“workflow”关键词引导对话走向，见“禁用 Workflow 关键词触发”。',
  'settings.label.tools.lspEnabled': 'LSP 代码智能',
  'settings.description.tools.lspEnabled':
    '实验性。无需 `--experimental-lsp` 参数即可启用 LSP 代码智能服务：跳转定义、查找引用、悬浮提示、符号、诊断与代码操作。默认关闭。服务器来自工作区 `.lsp.json` 或已启用的扩展，并以你的权限运行；工作区声明的服务器要求文件夹被显式信任——启用 `security.folderTrust.enabled` 且该文件夹已受信任，或由 IDE 报告该工作区受信任——否则会被跳过。配置了 `tools.executionSandbox` 时会在启动时拒绝；`--safe-mode`、`QWEN_CODE_SAFE_MODE=1` 与 `--bare` 可在不启用 LSP 的情况下启动。QWEN_CODE_ENABLE_LSP=1 / QWEN_CODE_DISABLE_LSP=1 会覆盖该设置（禁用优先）；项目 `.env` 或 `settings.env` 无法设置它们。',
  'settings.label.tools.workflowSizeGuideline': '动态 Workflow 规模',
  'settings.description.tools.workflowSizeGuideline':
    '模型编写的动态 workflow 的建议规模指引：“small”目标少于 5 个 agent，“medium”（默认）少于 15 个，“large”少于 50 个，“unrestricted”不下发指引。这是建议而非强制限制。它同时决定运行中的 workflow 被标记为大型的 agent 数量（可用 QWEN_CODE_WORKFLOW_SIZE_WARNING_AGENTS 覆盖该阈值）。修改从下一条消息起生效。',
  'settings.option.tools.workflowSizeGuideline.small': '小（少于 5 个 agent）',
  'settings.option.tools.workflowSizeGuideline.medium':
    '中（少于 15 个 agent）',
  'settings.option.tools.workflowSizeGuideline.large': '大（少于 50 个 agent）',
  'settings.option.tools.workflowSizeGuideline.unrestricted':
    '不限制（不下发指引）',
  'settings.label.tools.workflowNameOnly': '仅允许命名 Workflow',
  'settings.description.tools.workflowNameOnly':
    '限制模型只能运行命名 workflow：已保存的 workflow 和扩展自带的 workflow，按名称调用。模型不能运行内联脚本或脚本路径，运行中的脚本也不能按路径嵌套脚本，因此模型发起的每次运行都能被 Workflow(name:...) 权限规则匹配。它不替代审批策略：模型仍可保存新的 workflow 文件并按名称运行，作用域为特定名称或脚本摘要的审批规则会照常询问。宿主通过 ACP 发起的运行（run-saved、run-script、retry、rerun）不受限制。QWEN_CODE_WORKFLOW_NAME_ONLY=1 也会开启。Workspace 只能把它设为 true。',
  'settings.label.tools.shell.enableInteractiveShell': '交互式 Shell（PTY）',
  'settings.description.tools.shell.enableInteractiveShell':
    '使用 node-pty 提供交互式 shell 体验。未设置时，明确的单次 prompt 默认使用 child_process；交互式和输入驱动模式默认使用 PTY。',
  'settings.label.policy.permissionStrategy': '权限协调策略',
  'settings.description.policy.permissionStrategy':
    '多个客户端连接时权限请求的决策方式。first-responder 表示任意客户端先响应者生效；designated 表示仅提示发起方决策；consensus 表示需要 N-of-M 投票同意；local-only 表示只有 loopback 客户端可决策。需要重启 daemon 后生效。',
  'settings.option.policy.permissionStrategy.first-responder': '先响应者',
  'settings.option.policy.permissionStrategy.designated': '指定发起方',
  'settings.option.policy.permissionStrategy.consensus': '共识法定人数',
  'settings.option.policy.permissionStrategy.local-only': '仅本机',
  'settings.label.serve.maxSessions': '最大并发会话数',
  'settings.description.serve.maxSessions':
    '单个工作区同时存活的会话数上限；超出的新会话请求返回 503，接入已有会话不受影响。设为 0 表示不限制。仅在用户、系统、系统默认作用域生效；传入 qwen serve --max-sessions 时以命令行参数为准。修改后需要重启 daemon。',
  'settings.label.experimental.cron': '启用 Cron/Loop 工具',
  'settings.description.experimental.cron':
    '启用会话内 cron/loop 工具。启用后，模型可以用 cron_create、cron_list 和 cron_delete 创建周期性提示。也可通过 QWEN_CODE_DISABLE_CRON=1 环境变量禁用。',
  'settings.label.experimental.sessionWorkflow': 'Session Workflow 计划并审阅',
  'settings.description.experimental.sessionWorkflow':
    '显示 Session Workflow DAG，并将 Plan 模式展示为计划并审阅。',
  'settings.label.experimental.emitToolUseSummaries': '工具使用摘要',
  'settings.description.experimental.emitToolUseSummaries':
    '每个工具批次完成后生成一个简短的 LLM 标签。已完成工具组的标签会替代通用的 Tool × N 标题；强制展开的工具组下方显示弱化的 ● <label> 行。需要配置快速模型。',
  'settings.label.experimental.sessionWriterLease': '启用 ACP 会话写入租约',
  'settings.description.experimental.sessionWriterLease':
    '为持久化的 ACP 和 daemon 会话启用跨进程写入围栏。生效值在 ACP 或 daemon 进程启动时冻结。每个并发的 ACP 或 daemon 写入方都必须开启此设置；交互式和 headless 写入方不参与该协议。',
  'settings.label.experimental.agentTeam': '启用 Agent Team',
  'settings.description.experimental.agentTeam':
    '启用 agent 团队协作工具（实验性）。启用后，模型可以创建 agent 团队，并用 team_create、team_delete、send_message、task_create、task_update 和 task_list 协调工作。也可通过 QWEN_CODE_ENABLE_AGENT_TEAM=1 环境变量启用。',
  'settings.label.experimental.agentCollaboration': '启用 Agent 协作',
  'settings.description.experimental.agentCollaboration':
    '启用持久化的工作区 Agent 在共享任务线程上协作（实验性）。与 Agent Team 相互独立：两个开关互不隐含。启用只表示允许协作；把 Agent 开放给外部调用方、信任某个连接、注册 host 仍各自需要显式配置。也可通过 QWEN_CODE_ENABLE_AGENT_COLLABORATION=1 环境变量启用。',
  'settings.label.experimental.mods': 'Mods（实验性）',
  'settings.description.experimental.mods':
    '在受信任的本地交互终端、无界面会话和 ACP 会话中加载已启用扩展的实验性 Mods。修改后需重启。',
  'settings.label.experimental.streamingToolDispatch': '流式工具提前调度',
  'settings.description.experimental.streamingToolDispatch':
    '在事件总线内核上，当 OpenAI Responses 标记单个工具调用完成（response.output_item.done）时，立即提前启动符合条件的本地只读工具（read_file、grep_search、glob、list_directory），无需等待完整模型流结束。存在工具生命周期 Hook、Mod 工具 Hook、托管远端执行或有限 headless 工具预算时自动回退标准批处理路径。可通过 QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH=1 或 =0 覆盖；项目级 `.env` 或 `settings.env` 无法设置该变量。',
  'settings.label.experimental.modelAvailabilityTracking': '模型可用性台账',
  'settings.description.experimental.modelAvailabilityTracking':
    '在会话内跨请求记住模型健康状态（实验性）。当某个 fallback 模型在容量错误（429/503/529）上耗尽重试后，模型 fallback 链在本轮剩余请求中跳过它，并在下一轮重新探测一次；显式重试也会重新探测被跳过的模型。primary 模型仍每个请求都会被尝试。永久配额耗尽仍快速失败，不视为瞬时容量跳过。关闭时 fallback 链行为与之前完全一致。',
  'settings.label.experimental.artifact': '启用 Artifacts',
  'settings.description.experimental.artifact':
    '启用 artifact 工具，默认开启。在交互式非 SDK 会话中，模型可以把自包含 HTML 页面发布为交互式 Artifact 并在浏览器中打开；非 SDK 的 daemon 会话可使用仅记录元数据的 record_artifact 工具。设为 false 或用 QWEN_CODE_DISABLE_ARTIFACT=1 可同时禁用两者。',
  'settings.label.experimental.liveVoice.enabled': 'Live Voice 实时语音',
  'settings.description.experimental.liveVoice.enabled':
    '在 macOS Web Shell 上启用实验性的实时语音对话。',
  'settings.label.experimental.liveVoice.shortcut': 'Live Voice 全局快捷键',
  'settings.description.experimental.liveVoice.shortcut':
    '由 Qwen Live Host 全局注册的 Electron accelerator。',
  'settings.label.goals.modelProposed': '模型提议的 Goal',
  'settings.description.goals.modelProposed':
    '控制 propose_goal 工具：模型可以提议一个会话 Goal 供你批准。“alwaysAsk”（默认）把每个提议弹到确认对话框，你接受之前不会设置任何 Goal；“disabled”移除该工具。手动输入的 /goal 不受影响。此项涉及授权确认，仅从 User、System、SystemDefaults 作用域生效；Workspace 的值会被忽略。',
  'settings.option.goals.modelProposed.alwaysAsk': '始终询问',
  'settings.option.goals.modelProposed.disabled': '禁用',
  'settings.label.omni.enabled': '启用 Omni 媒体投递',
  'settings.description.omni.enabled':
    '启用 omni 媒体管线。用 @ 引用的媒体文件（视频、图片、音频）以及 @https:// URL 提供的媒体会被识别（ffprobe）、以内容寻址存储在 .qwen/omni/objects/ 下，经 DashScope 临时上传通道上传，并以 oss:// URL 投递，而不是内联 base64。仅对 DashScope 兼容端点生效。也可通过 QWEN_CODE_ENABLE_OMNI=1 启用。',
  'settings.label.agents.arena.preserveArtifacts': '保留 Arena 产物',
  'settings.description.agents.arena.preserveArtifacts':
    '启用后，Arena worktree 和会话状态文件会在会话结束或主智能体退出后保留。',
  'settings.label.worktree.defaultForNewSessions': '新会话默认使用 Worktree',
  'settings.description.worktree.defaultForNewSessions':
    '在受信任的 Git 工作区中，Web Shell 默认在发送首条消息时创建隔离的工作树。关闭后默认使用当前分支。不影响手动选择的模式或守护进程 API。',
  'settings.label.worktree.root': 'Worktree 根目录',
  'settings.description.worktree.root':
    '创建通用 CLI worktree 与 Web Shell 会话 worktree 的仓库内相对目录（默认 .qwen/worktrees）。必须位于仓库内部，拒绝绝对路径、.. 穿越、.git 以及直接设为 .qwen。不影响 Arena worktree（agents.arena.worktreeBaseDir）。',
  'settings.label.worktree.maxRetained': '保留的会话 Worktree 上限',
  'settings.description.worktree.maxRetained':
    '每个归属唯一的管理根保留最近相应数量的合规会话 worktree，默认 15。活跃及置顶会话不占删除候选配额。设为 0 只关闭自动清扫，不禁止显式恢复快照。归属不明、根重叠或配置不可读时保留；不顺带删除孤儿快照。不影响工具/agent worktree。',
  'settings.label.worktree.cleanArchived': '清理已归档会话 Worktree',
  'settings.description.worktree.cleanArchived':
    '开启且 worktree.maxRetained 为 0 时，保留清扫仍会删除符合条件的已归档会话 worktree；置顶会话、cron 绑定会话以及拥有开放非评审 PR 的会话仍受保护。worktree.maxRetained 为 0 时活跃会话 worktree 保持不动。worktree.maxRetained 大于 0 时此项不生效（已归档 worktree 本就会被回收）。',
  'settings.label.serve.autofixPr': 'PR 自动修复编排',
  'settings.description.serve.autofixPr':
    'Daemon 侧 PR 自动修复中央调度、并发上限、合入收尾与模型路由配置（仅用户级，重启生效）。',
  'settings.label.autofixPr': 'PR 自动修复轮次默认策略',
  'settings.description.autofixPr':
    'PR 自动修复监听的默认轮次指令、主动审计、推送上限与自动预压缩配置（仅用户级，热生效）。',
  'settings.label.autofixPr.defaultInstructions': 'PR 自动修复默认指令',
  'settings.description.autofixPr.defaultInstructions':
    '未显式提供指令时，/autofix-pr 监听默认注入的轮次修复指令。',
  'settings.label.autofixPr.auditOnStart': '启动时主动自审',
  'settings.description.autofixPr.auditOnStart':
    '即使暂无外部评审或 CI 阻塞，也在首轮主动触发一次自审。',
  'settings.label.autofixPr.maxPushes': '最大自动推送次数',
  'settings.description.autofixPr.maxPushes':
    '单次 /autofix-pr 监听允许的自动推送上限（1–100）。',
  'settings.label.autofixPr.autoCompressBeforeRound': '轮次边界自动预压缩',
  'settings.description.autofixPr.autoCompressBeforeRound':
    '新一轮 PR 修复开始前，会话空闲且上下文达到阈值时自动触发压缩。',
  'settings.label.autofixPr.autoCompressContextRatio': '自动预压缩上下文阈值',
  'settings.description.autofixPr.autoCompressContextRatio':
    '触发轮次前预压缩的上下文占比阈值（0.20–0.95）。',
};

export const SETTINGS_MESSAGES_RU: Record<string, SettingsMessage> = {
  'appearance.title': 'Внешний вид',
  'appearance.shared': 'Цветовой режим CLI',
  'appearance.sharedHint':
    'Применяется к терминалу. Браузер сохраняет режим отдельно.',
  'appearance.mode': 'Цветовой режим',
  'appearance.system': 'Системный',
  'appearance.light': 'Светлый',
  'appearance.dark': 'Тёмный',
  'appearance.inherited': 'Системный режим',
  'appearance.current': 'Текущий режим',
  'appearance.theme': 'Тема',
  'appearance.themeHint': 'Выберите тему и настройте цвета и шрифт.',
  'appearance.graphite-light': 'Мягкий графит',
  'appearance.classic-light': 'Классическая белая',
  'appearance.qwen-dark': 'Тёмная Qwen',
  'appearance.ink-dark': 'Чернильная',
  'appearance.accent': 'Акцентный цвет',
  'appearance.accentHint': 'Для выделения и фокуса клавиатуры.',
  'appearance.default': 'По умолчанию',
  'appearance.blue': 'Синий',
  'appearance.green': 'Зелёный',
  'appearance.violet': 'Фиолетовый',
  'appearance.amber': 'Янтарный',
  'appearance.background': 'Фон',
  'appearance.backgroundHint': 'Цвет фона диалога.',
  'appearance.foreground': 'Текст',
  'appearance.foregroundHint': 'Основной цвет текста.',
  'appearance.colorFormat': 'Введите цвет в формате #336699.',
  'appearance.contrastLight':
    'Выберите более светлый фон или более тёмный текст.',
  'appearance.contrastDark':
    'Выберите более тёмный фон или более светлый текст.',
  'appearance.font': 'Шрифт',
  'appearance.fontHint': 'Шрифт меню и элементов управления.',
  'appearance.sans': 'Системный',
  'appearance.serif': 'С засечками',
  'appearance.mono': 'Моноширинный',
  'appearance.advanced': 'Дополнительно',
  'appearance.reset': 'Сбросить текущую тему',
  'appearance.inherit': 'Вернуть системный режим',
  'appearance.care': 'Режим заботы временно повышает контрастность.',
  'settings.label.general.outputLanguage': 'Язык: вывод модели',
  'settings.description.general.outputLanguage':
    'Язык, на котором модель отвечает. Оставьте пустым, чтобы следовать языку ввода (auto). Изменения перезаписывают output-language.md сессии и применяются к текущей сессии.',
  'settings.placeholder.general.outputLanguage': 'auto (следовать вводу)',
  'settings.option.general.outputLanguage.useCustom': (v) =>
    `Использовать «${v?.value ?? ''}»`,
  'settings.label.general.displayLanguage': 'Язык: перевод отображения',
  'settings.description.general.displayLanguage':
    'Показывать ответы модели и раскрытые размышления в переводе на этот язык в терминале и Web Shell. Модель отвечает как обычно; сохранённый разговор, то, что читает модель, и копируемый текст остаются в оригинале. Каждый переведённый блок — один вызов быстрой модели, а если она не задана, модели сессии. Ничего устанавливать и включать экспериментальные функции не нужно. Применяется к новым сессиям.',
  'settings.option.general.displayLanguage.off': 'Выключено',
  'settings.option.general.displayLanguage.zh-CN': '简体中文',
  'settings.option.general.displayLanguage.en': 'English',
  'settings.option.general.displayLanguage.ru': 'Русский',
  'settings.option.general.displayLanguage.ja': '日本語',
  'settings.option.general.displayLanguage.ko': '한국어',
  'settings.label.experimental.generatedUi': 'Generated UI',
  'settings.description.experimental.generatedUi':
    'Показывать интерактивные виды из встроенного Generated UI в поддерживаемых локальных сессиях, например Web Shell. Включено по умолчанию. Выключение сразу применяется к работающим сессиям; сессию, запущенную с выключенной функцией, нужно пересоздать, чтобы включить её.',
  'settings.label.experimental.mods': 'Mods (экспериментально)',
  'settings.description.experimental.mods':
    'Включить экспериментальные Mods из включённых расширений в доверенных локальных терминальных, headless и ACP сессиях. Требуется перезапуск.',

  'settings.models.editWindow': 'Лимит окна провайдера',
  'settings.modelPreferences.contextWindow': 'Окно контекста',
  'settings.modelPreferences.tokens': 'токенов',
  'settings.modelPreferences.invalidWindow': (v) =>
    `Введите целое число от 1 до ${v?.tokens ?? ''}.`,
  'settings.modelPreferences.alwaysOn': 'Всегда включено',
  'settings.modelPreferences.providerDefault': 'По умолчанию для модели',
  'settings.modelPreferences.inherit': 'Восстановить унаследованное значение',
  'settings.modelPreferences.source.system': 'Политика',
  'settings.modelPreferences.source.user': 'Пользователь',
  'settings.modelPreferences.source.workspace': 'Рабочая область',
  'settings.modelPreferences.appliesNextTurn':
    'Со следующего запроса изменения применяются ко всем задачам, использующим настройки по умолчанию, включая уже созданные.',
  'settings.modelPreferences.saveFailed':
    'Не удалось сохранить настройки моделей',
  'settings.modelPreferences.retry': 'Повторить',
  'settings.modelPreferences.catalogChanged':
    'Список моделей изменился. Обновите его и проверьте свои изменения.',
  'settings.modelPreferences.reload': 'Обновить список моделей',
  'settings.modelPreferences.unsavedIndicator': 'Есть несохранённые изменения',
  'settings.modelPreferences.unsavedDialogTitle':
    'Несохранённые настройки моделей',
  'settings.modelPreferences.unsavedDialogDescription':
    'У вас есть несохранённые изменения настроек моделей. Если уйти сейчас, они будут потеряны.',
  'settings.modelPreferences.continueEditing': 'Продолжить редактирование',
  'settings.modelPreferences.discardChanges': 'Отменить изменения',
  'settings.models.windowHint':
    'Оставьте пустым, чтобы вывести лимит из ID модели. Существующим сессиям нужен перезапуск, чтобы использовать новый лимит.',
  'settings.models.windowSaved':
    'Сохранено. Перезапустите существующие сессии, чтобы применить.',
  'settings.models.externalChangeNotice':
    'Эта конфигурация была обновлена в другом месте. Ваши правки сохранены — проверьте перед сохранением.',
  'settings.models.saved': 'Сохранено',
  'model.setCompaction': 'Задать модель сжатия',
  'settings.label.advisorModel': 'Модель Advisor',
  'settings.label.serve.newSessionModel': 'Модель нового сеанса',
  'settings.description.serve.newSessionModel':
    'Для новых сеансов Web Shell без явно выбранной модели. Текущие сеансы не изменятся.',
  'settings.label.serve.subSessionModel': 'Модель дочернего сеанса',
  'settings.description.serve.subSessionModel':
    'Фиксированный канал или действующая модель родителя. Явный выбор имеет приоритет.',
  'settings.option.serve.newSessionModel.default': 'По умолчанию для агента',
  'settings.option.serve.newSessionModel.last-used': 'Последняя использованная',
  'settings.option.serve.newSessionModel.inherit': 'Текущий сеанс',
  'settings.option.serve.subSessionModel.default': 'По умолчанию для агента',
  'settings.option.serve.subSessionModel.inherit': 'Текущая модель родителя',
  'settings.option.serve.newSessionModel.unavailable':
    'Канал недоступен, выберите другой',
  'settings.option.serve.subSessionModel.unavailable':
    'Канал недоступен, выберите другой',
  'settings.label.serve.newSessionEffort': 'Глубина рассуждений нового сеанса',
  'settings.description.serve.newSessionEffort':
    'Для новых сеансов Web Shell без явно заданной глубины рассуждений. Неподдерживаемые уровни приводятся к возможностям модели.',
  'settings.option.serve.newSessionEffort.default': 'По умолчанию для модели',
  'settings.option.serve.newSessionEffort.last-used':
    'Последняя использованная',
  'settings.option.serve.newSessionEffort.inherit': 'Текущий сеанс',
  'settings.option.serve.newSessionEffort.lowest':
    'Минимальная (выкл., если поддерживается)',
  'settings.option.serve.newSessionEffort.balanced': 'Сбалансированная',
  'settings.option.serve.newSessionEffort.highest': 'Максимально доступная',
  'settings.option.serve.newSessionEffort.none': 'Выкл.',
  'settings.option.serve.newSessionEffort.low': 'Низкая',
  'settings.option.serve.newSessionEffort.medium': 'Средняя',
  'settings.option.serve.newSessionEffort.high': 'Высокая',
  'settings.option.serve.newSessionEffort.xhigh': 'Очень высокая',
  'settings.option.serve.newSessionEffort.max': 'Максимум',
  'settings.label.serve.subSessionEffort':
    'Глубина рассуждений дочернего сеанса',
  'settings.description.serve.subSessionEffort':
    'Глубина рассуждений по умолчанию для дочерних сеансов. Неподдерживаемые уровни приводятся к возможностям модели.',
  'settings.option.serve.subSessionEffort.default':
    'По умолчанию (локально наследуется)',
  'settings.option.serve.subSessionEffort.model-default':
    'По умолчанию для модели',
  'settings.option.serve.subSessionEffort.inherit': 'Текущий уровень родителя',
  'settings.option.serve.subSessionEffort.lowest':
    'Минимальная (выкл., если поддерживается)',
  'settings.option.serve.subSessionEffort.balanced': 'Сбалансированная',
  'settings.option.serve.subSessionEffort.highest': 'Максимально доступная',
  'settings.option.serve.subSessionEffort.none': 'Выкл.',
  'settings.option.serve.subSessionEffort.low': 'Низкая',
  'settings.option.serve.subSessionEffort.medium': 'Средняя',
  'settings.option.serve.subSessionEffort.high': 'Высокая',
  'settings.option.serve.subSessionEffort.xhigh': 'Очень высокая',
  'settings.option.serve.subSessionEffort.max': 'Максимум',
  'settings.label.compactionModel': 'Модель сжатия',
  'settings.label.videoModel': 'Видеомодель',
  'settings.description.videoModel':
    'Выберите модель генерации видео с настроенными протоколом и ключом API.',
  'settings.label.imageModel': 'Модель изображений',
  'settings.label.voiceModel': 'Голосовая модель',
  'settings.description.advisorModel':
    'Модель для проверки недавнего хода разговора. Оставьте пустым, чтобы использовать основную модель.',
  'settings.description.compactionModel':
    'Модель для сжатия контекста разговора. Оставьте пустым, чтобы использовать основную модель (рекомендуется для совместного использования кэша подсказок).',
  'settings.description.imageModel':
    'Модель для генерации изображений. Добавьте пользовательскую модель с назначением «генерация изображений», затем выберите её здесь.',
  'settings.description.voiceModel':
    'Модель для голосовой транскрипции. Добавьте пользовательскую модель с назначением «голосовая транскрипция», затем выберите её здесь.',

  'settings.category.Archived': 'Архивные разговоры',
  'settings.category.Desktop': 'Десктоп',
  'desktopConversations.title': 'Папка разговоров',
  'desktopConversations.description':
    'Где автономные разговоры хранят рабочие файлы. Выберите локальную папку вне iCloud, чтобы эти файлы не занимали хранилище iCloud. Если папка не выбрана, применяется значение по умолчанию демона.',
  'desktopConversations.warning':
    'Смена папки перезапускает Qwen Code. Существующие разговоры остаются в старой папке — ничего не перемещается и не удаляется — и только новые разговоры используют новую папку.',
  'desktopConversations.daemonDefault': 'По умолчанию демона',
  'desktopConversations.default': 'По умолчанию',
  'desktopConversations.choose': 'Выбрать папку…',
  'desktopConversations.reset': 'Использовать по умолчанию',
  'desktopConversations.loading': 'Загрузка…',
  'desktopConversations.loadFailed':
    'Не удалось прочитать настройку папки разговоров.',
  'desktopConversations.restarting':
    'Сохранено. Qwen Code перезапускается с новой папкой.',
  'desktopConversations.changeFailed': 'Не удалось сменить папку',
  'settings.title': 'Настройки',
  'settings.loading': 'Загрузка настроек...',
  'settings.empty': 'Настройки недоступны.',
  'settings.footer':
    '↑↓ Навигация  Enter Переключить  Tab Область  r Обновить  ESC Закрыть',
  'settings.footer.edit': 'Enter Сохранить  ESC Отмена',
  'settings.footer.theme': '↑↓ Навигация  Enter Выбрать  ESC Назад',
  'settings.scope.user': 'Пользователь',
  'settings.scope.workspace': 'Рабочая область',
  'settings.value.on': 'ВКЛ',
  'settings.value.off': 'ВЫКЛ',
  'settings.value.unset': 'Не задано',
  'settings.action.edit': 'Изменить',
  'settings.action.select': 'Выбрать',
  'settings.action.save': 'Сохранить',
  'settings.scope.browser': 'Этот браузер',
  'settings.scope.daemon': 'Демон',
  'settings.scope.desktop': 'Приложение',
  'settings.scope.workspaceFileHint':
    'Сохраняется в эту рабочую область (.qwen/settings.json).',
  'settings.scope.userFileHint':
    'Сохраняется глобально для всех рабочих областей (~/.qwen/settings.json).',
  'settings.scope.noWorkspaceSettingsInCategory':
    'Настройки в этой категории доступны только в пользовательской области.',
  'settings.scope.noSettingsInCategory':
    'В этой категории нет доступных настроек.',
  'settings.scope.switchToUser': 'Перейти к пользовательским настройкам',
  'settings.search.placeholder': 'Поиск настроек…',
  'settings.search.ariaLabel': 'Поиск настроек',
  'settings.search.clear': 'Очистить поиск',
  'settings.search.clearFilters': 'Сбросить фильтры',
  'settings.search.resultsCount': (v) => `Найдено настроек: ${v?.count ?? 0}`,
  'settings.search.noResults':
    'Нет настроек, соответствующих текущему поиску или фильтру.',
  'settings.filter.modifiedOnly': 'Только изменённые',
  'settings.filter.noModified': (v) =>
    `В области «${v?.scope ?? ''}» нет переопределённых настроек.`,
  'settings.action.reset': 'Сбросить',
  'settings.reset.ariaLabel': (v) =>
    `Сбросить переопределение «${v?.label ?? ''}»`,
  'settings.reset.unsupported':
    'Для сброса переопределений требуется более новая версия демона.',
  'settings.source.default': 'По умолчанию',
  'settings.source.inherited': (v) => `Унаследовано из «${v?.scope ?? ''}»`,
  'settings.source.overriddenIn': (v) => `Переопределено в «${v?.scope ?? ''}»`,
  'settings.defaultValue': (v) => `По умолчанию: ${v?.value ?? ''}`,
  'settings.modifiedIn': (v) => `(Изменено в ${v?.scope ?? ''})`,
  'settings.alsoModifiedIn': (v) => `(Также изменено в ${v?.scope ?? ''})`,
  'settings.invalidNumber': 'Некорректное число',
  'settings.autoCompactThreshold.invalid': (v) =>
    `Введите процент от ${v?.min ?? ''} до ${v?.max ?? ''}.`,
  'settings.invalidInteger': 'Введите целое число.',
  'settings.numberOutOfRange': (v) =>
    `Значение должно быть от ${v?.min ?? ''} до ${v?.max ?? ''}.`,
  'settings.numberTooSmall': (v) =>
    `Значение должно быть не меньше ${v?.min ?? ''}.`,
  'settings.numberTooLarge': (v) =>
    `Значение должно быть не больше ${v?.max ?? ''}.`,
  'settings.tightenOnlyHint':
    'Рабочая область может только ужесточить пользовательскую настройку.',
  'settings.requiresRestart': 'Это изменение вступит в силу после перезапуска.',
  'settings.requiresRestartHint': 'Нужен перезапуск',
  'settings.requiresRestartItems': (v) =>
    `Ожидают перезапуска: ${v?.items ?? ''}`,
  'settings.localControl.title': 'Local Control',
  'settings.localControl.description':
    'Продолжите эту сессию Qwen Code с телефона в той же доверенной сети.',
  'settings.localControl.on': 'Вкл',
  'settings.localControl.off': 'Выкл',
  'settings.localControl.network': 'Локальная сеть',
  'settings.localControl.selectNetwork': 'Выберите сеть',
  'settings.localControl.qr': 'QR-код Local Control',
  'settings.localControl.enable': 'Включить Local Control',
  'settings.localControl.disable': 'Отключить доступ с телефона',
  'settings.localControl.explicitPick': 'Задано при запуске демона',
  'settings.localControl.encrypted': 'Зашифровано',
  'settings.localControl.unencrypted':
    'Без шифрования — только доверенные сети; включите снова после смены сети',
  'settings.localControl.awake': 'Этот Mac останется активным',
  'settings.localControl.maySleep': 'Этот Mac может уснуть',
  'settings.localControl.urlRedacted':
    'URL сопряжения здесь не показан, потому что у этого демона нет bearer token. Он напечатан в терминале, где запущен демон — сопрягите оттуда.',
  'settings.localControl.openDaemonStatus': 'Состояние демона',
  'settings.localControl.openConnections': 'Удалённый доступ и подключения',
  'settings.localControl.openInSettings': 'Открыть Local Control в настройках',
  'settings.models.title': 'Модели',
  'settings.models.sessionDefaults': 'Модели сессий по умолчанию',
  'settings.models.auxiliary': 'Вспомогательные модели',
  'settings.models.media': 'Мультимедиа',
  'settings.models.advanced': 'Дополнительные настройки',
  'settings.models.refresh': 'Обновить',
  'settings.models.refreshModels': 'Обновить список моделей',
  'settings.models.count': (v) => `Моделей: ${v?.count ?? 0}`,
  'settings.models.current': 'Текущая',
  'settings.models.currentSummary': (v) => `Текущая: ${v?.model ?? ''}`,
  'settings.models.switchBlocked':
    'Переключение модели временно недоступно, пока сессия загружается или синхронизируется.',
  'settings.models.switchOtherWorkspace':
    'Переключение модели действует для рабочей области активной сессии. Откройте сессию в этой области, чтобы сменить модель.',
  'settings.models.welcomePreselectHint':
    'Предварительно выбирает модель для следующей новой сессии; settings.json не изменяется до запуска сессии.',
  'settings.models.filter': 'Фильтр моделей',
  'settings.models.noMatches': 'Нет моделей, соответствующих фильтру.',
  'settings.models.actions': 'Действия с моделью',
  'settings.models.otherWorkspaceNotice':
    'Показаны модели выбранной рабочей области. Добавление, удаление, изменение лимита окна провайдера и значения по умолчанию для моделей ниже применяются к выбранной рабочей области; выбор текущей модели чата остаётся за активной рабочей областью.',
  'settings.models.deleteTitle': (v) => `Удалить ${v?.model ?? ''}?`,
  'settings.models.deleteDescription':
    'Модель будет удалена из конфигурации и больше не будет доступна для выбора.',
  'settings.models.deleteScopeFile': 'Файл конфигурации',
  'settings.models.deleteImpactTitle':
    'Также будет очищено или обновлено при удалении:',
  'settings.models.deleteImpactActiveModel':
    'Текущая активная модель (выбор будет сброшен)',
  'settings.models.deleteImpactFallbacks': (v) =>
    `${v?.label ?? ''} (будет удалена из списка резервных)`,
  'settings.models.defaults': 'Настройки моделей по умолчанию',
  'settings.models.name': 'Название модели',
  'settings.models.thinking': 'Размышление',
  'settings.models.modified': (v) => `Изменено моделей: ${v?.count ?? 0}`,
  'settings.models.contextShort': (v) => `Контекст ${v?.tokens ?? ''}`,
  'settings.models.endpoint': 'Конечная точка',
  'settings.models.edit': 'Изменить',
  'settings.models.save': 'Сохранить',
  'settings.modelPreferences.windowHint': (v) =>
    `Оставьте поле пустым для наследования. Лимит — ${v?.tokens ?? ''} токенов.`,
  'settings.models.credentialEnv': 'Переменная окружения ключа',
  'settings.models.add': '+ Добавить модель',
  'settings.models.addRole': (v) => `Добавить модель · ${v?.role ?? ''}`,
  'settings.models.saveAndUse': 'Сохранить и использовать',
  'settings.models.chooseSaved': 'Сохранено. Выберите модель из списка.',
  'settings.models.addDisabled': 'Хост отключил добавление моделей.',
  'settings.models.providerConfiguration': 'Настройки провайдера',
  'settings.models.providerWarningsTitle': 'Предупреждения настроек провайдера',
  'settings.models.editConfiguration': 'Изменить настройки',
  'settings.models.displayName': 'Отображаемое имя',
  'settings.models.wireApi': 'Протокол API',
  'settings.models.wireApi.chatCompletions': 'Chat Completions',
  'settings.models.wireApi.responses': 'Responses API',
  'settings.models.purpose': 'Назначение',
  'settings.models.purpose.fast': 'Быстрая модель',
  'settings.models.purpose.vision': 'Зрение',
  'settings.models.purpose.realtime': 'Реальное время',
  'settings.models.badge.fast': 'Быстрая',
  'settings.models.badge.vision': 'Зрение',
  'settings.models.badge.image': 'Изображения',
  'settings.models.badge.voice': 'Голос',
  'settings.models.badge.realtime': 'Живой голос',
  'settings.models.visionCapableHint': 'Поддерживает ввод изображений',
  'settings.models.purposeNotSelectable': (v) =>
    `Назначена только для «${v?.purpose ?? ''}» — нельзя выбрать как текущую модель чата.`,
  'settings.models.scope': 'Область',
  'settings.models.invalidBaseUrl':
    'Введите URL http(s) без учётных данных, параметров запроса и фрагментов.',
  'settings.models.envKeyTooLong':
    'Имя переменной окружения не должно превышать 128 символов.',
  'settings.models.savedReference': 'Использовать сохранённую ссылку на ключ',
  'settings.models.workspaceEndpoint':
    'Укажите ID рабочего пространства перед регионом.',
  'settings.models.invalidEnvKey':
    'Используйте имя переменной окружения, начинающееся с буквы или подчёркивания (A-Z, 0-9, _).',
  'settings.models.invalidVoiceWireApi':
    'Для транскрибации речи требуется OpenAI Chat Completions.',
  'settings.models.saveFailed': 'Не удалось сохранить настройки модели',
  'settings.models.testConnection': 'Проверить соединение',
  'settings.models.testingConnection': 'Проверка…',
  'settings.models.testSaveFirst':
    'Сохраните изменения перед проверкой соединения.',
  'settings.models.testConnected': (v) =>
    v?.latencyMs !== undefined
      ? `Подключено (${v.latencyMs} мс)`
      : 'Подключено',
  'settings.models.testFailed': 'Проверка соединения не удалась',
  'settings.models.runtime': 'Runtime',
  'settings.models.savedConfiguration': 'Сохранённая конфигурация',
  'settings.models.ambiguousWindow':
    'Несколько конфигураций используют этот маршрут. Окно контекста здесь изменить нельзя.',
  'settings.models.delete': 'Удалить',
  'settings.models.cancel': 'Отмена',
  'settings.models.empty': 'Настроенных моделей пока нет.',
  'settings.models.loading': 'Загрузка моделей…',
  'settings.models.deleteFailed': 'Не удалось удалить модель',
  'settings.models.runtimeSyncFailed':
    'Изменение сохранено, но запущенные сессии не удалось обновить. Перезапустите qwen serve, прежде чем пользоваться обновлённым списком моделей.',
  'model.autoVision': 'Автовыбор',
  'model.capability.vision': 'Зрение',
  'model.capability.audio': 'Аудио',
  'settings.models.fallbacks.title': 'Резервные модели',
  'settings.models.fallbacks.hint': (v) =>
    `Выберите до ${v?.max ?? 3}; пробуются по порядку, когда основная модель на пределе.`,
  'settings.models.fallbacks.confirm': 'Подтвердить',
  'settings.models.fallbacks.empty': 'Нет доступных моделей.',
  'settings.models.fallbacks.saveFailed':
    'Не удалось сохранить резервные модели',
  'settings.models.fallbacks.limitReached': (v) =>
    `Выбрано максимум ${v?.max ?? 3} резервных моделей; снимите одну, чтобы выбрать другую.`,
  'settings.models.fallbacks.selectedOrder': 'Порядок резервных моделей',
  'settings.models.fallbacks.moveUp': (v) =>
    `Переместить ${v?.model ?? ''} вверх`,
  'settings.models.fallbacks.moveDown': (v) =>
    `Переместить ${v?.model ?? ''} вниз`,
  'settings.models.fallbacks.remove': (v) => `Удалить ${v?.model ?? ''}`,
  'settings.corrupted': (v) =>
    `Файл настроек повреждён${v?.recovered === 'true' ? ' (восстановлен из резервной копии)' : ''}`,
  'settings.label.ui.chatWidth': 'Ширина чата',
  'settings.description.ui.chatWidth':
    'Ширина содержимого чата только на фронтенде. Хранится в этом браузере.',
  'settings.arrowKeyHistory.label': 'История запросов по клавишам со стрелками',
  'settings.arrowKeyHistory.description':
    'Нажмите ↑ или ↓ в поле ввода, чтобы вернуть предыдущий запрос. Настройка сохраняется в этом браузере.',
  'settings.arrowKeyHistory.disabledByHost':
    'Основное приложение отключило вызов истории клавишами со стрелками.',
  'settings.label.ui.enableFollowupSuggestions':
    'Включить предложения следующих шагов',
  'settings.description.ui.enableFollowupSuggestions':
    followupRecapMessages.ru.enabled,
  'settings.label.ui.followupSuggestionCount':
    'Количество предложений следующих шагов',
  'settings.description.ui.followupSuggestionCount':
    followupRecapMessages.ru.count,
  'settings.option.ui.chatWidth.1000': 'Обычная',
  'settings.option.ui.chatWidth.wide': 'Сверхширокая',
  'settings.label.visionModel': 'Модель зрения',
  'settings.description.visionModel':
    'Модель с поддержкой изображений, используемая как визуальный мост. Оставьте пустым для автовыбора.',
  'settings.category.General': 'Общие',
  'settings.category.Review': 'Ревью',
  'settings.category.UI': 'Интерфейс',
  'settings.category.Privacy': 'Конфиденциальность',
  'settings.category.Model': 'Модель',
  'settings.category.Context': 'Контекст',
  'settings.category.Tools': 'Инструменты',
  'settings.category.Daemon': 'Демон',
  'settings.category.Connections': 'Подключения',
  'settings.category.Experimental': 'Экспериментальные',
  'settings.category.Advanced': 'Расширенные',
  'settings.label.general.enableAutoUpdate': 'Включить автообновление',
  'settings.description.general.enableAutoUpdate':
    'При запуске автоматически проверять и устанавливать обновления.',
  'settings.label.general.showSessionRecap': 'Показывать обзор сессии',
  'settings.description.general.showSessionRecap':
    'После возвращения спустя некоторое время автоматически показывать раскрываемую карточку в две строки «на чём остановились» над полем ввода. По умолчанию выключено. В любой момент можно вызвать вручную через /recap.',
  'settings.label.general.sessionRecapAwayThresholdMinutes':
    'Порог отсутствия для обзора сессии (минуты)',
  'settings.description.general.sessionRecapAwayThresholdMinutes':
    'Сколько минут терминал должен быть не в фокусе, чтобы при следующем фокусе показать автоматический обзор. По умолчанию 5 минут, как в Claude Code; увеличьте, если часто ненадолго переключаетесь между окнами.',
  'settings.label.general.cleanupPeriodDays': 'Период очистки (дни)',
  'settings.description.general.cleanupPeriodDays':
    'Сколько дней хранить резервные копии сессий для /rewind в ~/.qwen/file-history/ и debug-логи сессий в runtime debug/. Фоновая очистка выполняется не чаще раза в день. 0 — минимальное хранение (около 1 часа); сессии, которых касались за последний час, и текущая активная сессия всё равно защищены.',
  'settings.label.general.gitCoAuthor.commit': 'Атрибуция: commit',
  'settings.description.general.gitCoAuthor.commit':
    'При создании commit через Qwen Code добавлять трейлер Co-authored-by и пофайловую git note с AI-атрибуцией. Если выключить, пропускаются оба.',
  'settings.label.general.gitCoAuthor.pr': 'Атрибуция: PR',
  'settings.description.general.gitCoAuthor.pr':
    'При gh pr create добавлять в описание PR строку атрибуции Qwen Code.',
  'settings.label.general.language': 'Язык: интерфейс',
  'settings.description.general.language':
    'Язык интерфейса. auto определяет его по системным настройкам; можно положить JS-файлы в ~/.qwen/locales/ и использовать собственный код языка.',
  'settings.label.general.preventSystemSleep':
    'Не давать системе уснуть во время работы',
  'settings.description.general.preventSystemSleep':
    'Не давать системе уснуть, пока Qwen Code стримит ответ модели или выполняет инструменты. Простой ввода и ожидание подтверждения прав не блокируют сон.',
  'settings.label.review.attribution': 'Атрибуция: review',
  'settings.description.review.attribution':
    'В публикуемые на GitHub текст review и строковые комментарии добавляется подвал с моделью и версией CLI (например «_— qwen3-coder via Qwen Code /review (v0.21.2)_»). Если выключить, опубликованный review без видимой AI-атрибуции: нет подвала и нет меток «**[Critical]**»/«**[Suggestion]**» в списках. В исходном тексте атрибуция всё равно узнаваема: у каждого комментария невидимая метка серьёзности («<!-- qwen-review critical -->»), у тела review — ledger («<!-- qwen-review-ledger ... -->») — автоматизация, читающая комментарии (GitHub API, связанные workflow), по-прежнему узнаёт продукты /review, а presubmit-дедупликация узнаёт прошлые комментарии аккаунта ревьюера по метке серьёзности (кроме чужих комментариев без атрибуции). Ещё одно следствие: режим qwen-autofix «только Critical» (с 5-го раунда или раньше при бюджете роста diff) не сможет узнать опубликованные находки как Critical и отложить их. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.label.review.effort': 'Effort по умолчанию: review',
  'settings.description.review.effort':
    'Сила /review, если не заданы --effort и нет запомненной проектом явной силы. «auto» сохраняет встроенные правила (high для PR, medium для локальных правок). Явно указанная или запомненная сила важнее; действующий --comment всё равно форсирует high, --fix — не ниже medium. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.option.review.effort.auto':
    'Авто (high для PR, medium для локальных)',
  'settings.option.review.effort.low': 'Низкая',
  'settings.option.review.effort.medium': 'Средняя',
  'settings.option.review.effort.high': 'Высокая',
  'settings.label.review.comment':
    'Публиковать комментарии по умолчанию: review',
  'settings.description.review.comment':
    'Считать каждый PR /review выполненным с --comment: находки публикуются в PR даже без флага. Публикация всё равно привязана к указанному при вызове PR. Включайте, только если ревью всегда должно публиковаться. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.label.review.severityFloor': 'Нижняя граница публикации: review',
  'settings.description.review.severityFloor':
    'Минимальный уровень публикации для PR /review без --severity-floor. «auto» сохраняет адаптив по раундам: до 5-го включительно публикуются Suggestion, с 6-го только Critical, остальные высокоуверенные Suggestion записываются и откладываются (низкоуверенные и Nice-to-have по-прежнему только в терминале); при «auto» в раундах 2–5 также откладываются новые Suggestion по коду, не менявшемуся с прошлого раунда — именно это не даёт раундам раздувать PR. «critical» с 1-го раунда держит эту позу; «suggestion» каждый раунд публикует Suggestion. Не-PR цели не имеют раундов и игнорируют это. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.option.review.severityFloor.auto':
    'Авто (с 6-го раунда только Critical)',
  'settings.option.review.severityFloor.critical':
    'Только Critical (каждый раунд)',
  'settings.option.review.severityFloor.suggestion': 'Suggestion и Critical',
  'settings.label.review.reverseAuditRounds':
    'Верхняя граница обратного аудита: review',
  'settings.description.review.reverseAuditRounds':
    'Понижает верхнюю границу циклов обратного аудита в каждом интенсивном ревью. Граница обычно выбирается по топологии diff (маленький — 10, по частям — 5; гигантский — 3 при дедлайне ревью и 5 без него: урезание только из-за лимитов CI и только когда лимит есть), потому что один цикл на маленьком diff занимает одного агента, а на гигантском — около 90 минут. Настройка только понижает применимую ступень, не повышает: неположительные или вне диапазона значения (ниже 3 или выше ступени плана) игнорируются, ступень не меняется — JSON Schema здесь без типа integer, дробь пройдёт валидацию редактора, но будет отброшена в рантайме. Перед включением поймите цену: цикл заканчивается после двух раундов без новых находок, занижение границы не ускоряет сходимость, а чаще останавливает ревью до неё — каждая такая остановка раскрывается как непроверенная область, а верх вывода сжимается до Comment, поэтому более дешёвое ревью уже не может дать Approve. Чтобы снизить стоимость ревью в целом, сначала используйте «effort». Эта настройка никак не удлиняет цикл: дедлайн ревью ограничивает один прогон, а не продлевает его; на гигантском diff дедлайн снижает границу с 5 до 3, а не повышает. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.label.output.showTimestamps': 'Показывать метки времени',
  'settings.description.output.showTimestamps':
    'Показывать метку [HH:MM:SS] перед каждым ответом ассистента.',
  'settings.label.review.sandbox': 'Песочница для проверяемого кода: review',
  'settings.description.review.sandbox':
    'Запускать команды проверяемого репозитория в изолированной среде (в общих песочницах — двухфазная установка: онлайн-загрузка с `--ignore-scripts`, затем офлайн-выполнение хуков), а не напрямую: вне песочницы команды наследуют всё окружение ревью (в CI — ключи модели и GitHub). «auto» использует контейнер (docker/podman) или Linux `bwrap`, иначе запускает напрямую; «required» запрещает запуск вне песочницы (недоступны лишь доказательства от исполнения, само ревью продолжается); «tiered» делит PR на доверенные (контейнер/`bwrap`) и недоверенные (аппаратная изоляция, fail-closed); «off» — запуск напрямую по умолчанию. Действует только в User/System/SystemDefaults.',
  'settings.option.review.sandbox.off':
    'Выкл (запускать проверяемый код напрямую)',
  'settings.option.review.sandbox.auto':
    'Авто (контейнер или Linux bwrap, если доступны)',
  'settings.option.review.sandbox.required':
    'Обязательно (никогда вне песочницы)',
  'settings.label.review.approachRounds':
    'Порог раундов для подсказки о направлении: review',
  'settings.description.review.approachRounds':
    'После скольких раундов ревью PR можно добавить пояснение, что проблема скорее в направлении изменений, а не в текущем патче. Оно появляется, только если diff с первой оценки ревью тоже вырос в несколько раз, и никогда на Approve. Это только раскрытие: не добавляет находок, не меняет вывод, ничего не блокирует — оно есть потому, что каждая находка якорится на строке текущего diff, поэтому ревью может сказать, где направление даёт течь, но не может сказать, что другой подход закрыл бы все эти дыры сразу. 0 оставляет встроенный порог в 5 раундов; больше — текст позже; очень большое значение выключает его. Неположительные значения игнорируются. Действует только в областях User, System, SystemDefaults; значение Workspace игнорируется, репозиторий не задаёт политику ревьюера.',
  'settings.label.ui.theme': 'Тема',
  'settings.description.ui.theme': 'Цветовая тема интерфейса.',
  'settings.invalidBrandName': 'Не более 80 символов.',
  'settings.invalidBrandLogoPath':
    'Используйте формат brand/team.svg. Имя должно начинаться с буквы или цифры и содержать только A–Z, a–z, 0–9, - или _.',
  'settings.label.ui.brand.name': 'Название бренда',
  'settings.description.ui.brand.name':
    'Название в Web Shell (до 80 символов). Очистите поле, чтобы вернуть название по умолчанию.',
  'settings.label.ui.brand.logoPath': 'Логотип бренда',
  'settings.description.ui.brand.logoPath':
    'Укажите путь, например brand/team.svg. Файл SVG размером до 32 KiB должен находиться непосредственно в папке brand/ рядом с файлом пользовательских настроек на сервере. Очистите поле, чтобы вернуть логотип по умолчанию.',
  'settings.label.ui.allowedApprovalModes': 'Режимы одобрения Web Shell',
  'settings.description.ui.allowedApprovalModes':
    'По умолчанию Web Shell предлагает default, auto-edit, auto и yolo. Пустой список ([]) скрывает все варианты. Настройки хоста имеют приоритет, настройки рабочей области игнорируются. Меняется только список вариантов, а не текущий режим или права на сервере.',
  'settings.label.ui.hideTips': 'Скрывать подсказки',
  'settings.description.ui.hideTips': 'Скрывать подсказки в интерфейсе.',
  'settings.label.ui.enableWelcomeBack': 'Показывать диалог «с возвращением»',
  'settings.description.ui.enableWelcomeBack':
    'Показывать диалог «с возвращением» при входе в проект с историей сессий. После выбора «начать новый чат» больше не показывается, пока не изменится сводка проекта.',
  'settings.label.ui.enableUserFeedback': 'Включить отзыв пользователя',
  'settings.description.ui.enableUserFeedback':
    'После диалога показывать необязательную форму отзыва, чтобы улучшить работу Qwen.',
  'settings.label.ui.compactMode': 'Компактный режим',
  'settings.description.ui.compactMode':
    'Снято: компактный вид всегда включён и в TUI, и в Web Shell. Ключ сохранён, чтобы старые файлы настроек не предупреждали.',
  'settings.label.ui.shellOutputMaxLines': 'Максимум строк вывода Shell',
  'settings.description.ui.shellOutputMaxLines':
    'Максимум строк вывода shell, показываемых встроенно. 0 снимает лимит и показывает весь вывод; скрытые строки по-прежнему видны индикатором +N lines.',
  'settings.label.ui.disableWorkflowKeywordTrigger':
    'Отключить срабатывание Workflow по ключевым словам',
  'settings.description.ui.disableWorkflowKeywordTrigger':
    'Если настройка включена, запросы от человека с ключевыми словами `workflow` или `ultracode` больше не подсказывают модели использовать инструмент Workflow в текущем ходе. При включённой поддержке Workflow это действует в терминале, IDE, веб-интерфейсе и для сообщений SDK, явно помеченных как отправленные человеком. Обычные запросы в неинтерактивном режиме и автоматические сообщения не вызывают эту подсказку.',
  'settings.label.ui.showStatusInTitle': 'Статус в заголовке окна',
  'settings.description.ui.showStatusInTitle':
    'Показывать имя и статус сессии Qwen Code в заголовке окна терминала.',
  'settings.label.ui.showResponseTokensPerSecond':
    'Показывать токены/сек ответа',
  'settings.description.ui.showResponseTokensPerSecond':
    'Пока модель стримит, рядом со счётчиком токенов ответа показывать оценку tokens/сек. Вступает в силу со следующей сессии.',
  'settings.label.ui.sidebar.showPrWatches':
    'Показывать пункт «Наблюдение за PR»',
  'settings.description.ui.sidebar.showPrWatches':
    'Показывать пункт «Наблюдение за PR» в боковой панели Web Shell. Выключение скрывает только кнопку — наблюдения продолжаются, а /autofix-pr по-прежнему открывает страницу.',
  'settings.label.ui.sidebar.showGoals': 'Показывать пункт «Цели»',
  'settings.description.ui.sidebar.showGoals':
    'Показывать пункт «Цели» в боковой панели Web Shell. Выключение скрывает только кнопку — цели продолжают выполняться, а /goal по-прежнему открывает страницу.',
  'settings.label.ui.sidebar.showArtifacts': 'Показывать пункт «Артефакты»',
  'settings.description.ui.sidebar.showArtifacts':
    'Показывать пункт «Артефакты» в боковой панели Web Shell. Выключение скрывает только кнопку библиотеки артефактов рабочей области — панель артефактов самой сессии не затрагивается.',
  'settings.label.ui.sidebar.showResourceStrip':
    'Полоса ресурсов в боковой панели',
  'settings.description.ui.sidebar.showResourceStrip':
    'Закреплять компактную полосу нагрузки, памяти и диска daemon в верхней части боковой панели Web Shell даже при нормальной работе.',
  'settings.label.ui.showModelHealth': 'Показывать состояние моделей',
  'settings.description.ui.showModelHealth':
    'Показывать недавние показатели работы моделей в списке выбора модели Web Shell.',
  'settings.label.ui.showModelChannels': 'Показывать каналы моделей',
  'settings.description.ui.showModelChannels':
    'Показывать отпечатки каналов, локальные псевдонимы и недавние наблюдения в списке выбора модели Web Shell.',
  'settings.label.ui.showToolCallDetails':
    'Показывать детали вызовов инструментов',
  'settings.description.ui.showToolCallDetails':
    'Показывать параметры и результаты инструментов встроенно. Если выключить, обычные вызовы сворачиваются в одну строку; в виртуализированной истории детали раскрываются кликом по сводке или Ctrl+O. Запросы одобрения, команды shell от пользователя и сфокусированный интерактивный shell остаются раскрытыми.',
  'settings.label.privacy.usageStatisticsEnabled':
    'Включить статистику использования',
  'settings.description.privacy.usageStatisticsEnabled':
    'Включить сбор статистики использования. Отключение этой настройки также останавливает обновление каталога models.dev.',
  'settings.label.fastModel': 'Быстрая модель',
  'settings.description.fastModel':
    'Модель для подсказок ввода и спекулятивного исполнения. Оставьте пустым, чтобы использовать основную. Более маленькая/быстрая модель (например qwen3-coder-flash) снижает задержку и стоимость.',
  'settings.label.visionBridgeTimeoutMs': 'Тайм-аут визуального моста (мс)',
  'settings.description.visionBridgeTimeoutMs':
    'Тайм-аут одной попытки в миллисекундах для вызова транскрипции изображений визуального моста (положительное целое до 2147483647). Без значения используются встроенные 30 с. Увеличьте для медленных или проксируемых vision-эндпоинтов. Задаётся через /model --vision --timeout <секунды>.',
  'settings.label.modelFallbacks': 'Резервные модели',
  'settings.description.modelFallbacks':
    'Список ID резервных моделей (через запятую, до 3), которые пробуются по порядку при ошибках ёмкости основной (429/503/529). Например «qwen-plus,qwen-turbo». Можно задать CLI --fallback-model.',
  'settings.label.model.reasoningEffort': 'Глубина рассуждений по умолчанию',
  'settings.description.model.reasoningEffort':
    'Для моделей без сохранённого уровня. Провайдер сопоставляет значение с поддерживаемым уровнем. Если не задано, используется значение по умолчанию для модели или провайдера.',
  'settings.option.model.reasoningEffort.low': 'Низкая',
  'settings.option.model.reasoningEffort.medium': 'Средняя',
  'settings.option.model.reasoningEffort.high': 'Высокая',
  'settings.option.model.reasoningEffort.xhigh': 'Очень высокая',
  'settings.option.model.reasoningEffort.max': 'Максимум',
  'settings.label.mcpServers': 'MCP-серверы',
  'settings.description.mcpServers': 'Конфигурация MCP-серверов.',
  'settings.label.advisorMaxUses': 'Лимит вызовов Advisor за сессию',
  'settings.description.advisorMaxUses':
    'Максимум нативных запросов Advisor за сессию, общий для исполнителя и его субагентов. Неудачные запросы тоже считаются. 0 — без лимита. Каждый запрос отправляет содержимое сессии выбранному провайдеру и тратит дополнительные токены. Действуют только настройки областей user и system.',
  'settings.label.context.autoCompactThreshold': 'Порог автоматического сжатия',
  'settings.description.context.autoCompactThreshold':
    'Порог автоматического сжатия контекста можно задать от 1% (0.01) до 100% (1). По умолчанию он равен 85% (0.85). При небольшом окне контекста сжатие может начаться раньше, чтобы осталось место для резюме.',
  'settings.label.context.fileFiltering.respectGitIgnore':
    'Соблюдать .gitignore',
  'settings.description.context.fileFiltering.respectGitIgnore':
    'При поиске соблюдать файлы .gitignore.',
  'settings.label.context.fileFiltering.respectQwenIgnore':
    'Соблюдать .qwenignore',
  'settings.description.context.fileFiltering.respectQwenIgnore':
    'При поиске соблюдать файлы .qwenignore.',
  'settings.label.context.fileFiltering.enableFuzzySearch':
    'Включить нечёткий поиск',
  'settings.description.context.fileFiltering.enableFuzzySearch':
    'Включить нечёткий поиск при поиске файлов.',
  'settings.label.tools.toolSearch.enabled': 'Включить ToolSearch',
  'settings.description.tools.toolSearch.enabled':
    'Если включено, отложенные инструменты сначала проверяют schema через ToolSearch, затем вызываются через ToolCall. Мост просмотра и вызова держит список объявленных инструментов стабильным — мост не переобъявляет раскрытые инструменты — и уменьшает размер промпта, не трогая префикс prompt-cache. Список объявлений всё же не неизменен: сессия переобъявляет при восстановлении; при обновлении набора инструментов (обнаружение MCP, первый вход в режим плана в живой истории, смена определений субагентов), если в живой истории есть прямой вызов всё ещё скрытого отложенного инструмента; когда смена определений субагентов переписывает описание самого инструмента agent; и когда MCP-сервер регистрируется в сессии с alwaysLoadTools: true.',
  'settings.label.tools.toolSearch.threshold':
    'Порог предзагрузки отложенных инструментов (%)',
  'settings.description.tools.toolSearch.threshold':
    'Процент окна контекста, отведённый на предзагрузку обычных отложенных инструментов при запуске сессии, включая встроенные и MCP-инструменты. По умолчанию 0, поэтому предзагрузка по порогу отключена. Такие инструменты обычно доступны через стабильный мост ToolSearch + ToolCall, поэтому перед первым использованием требуется дополнительный вызов tool_search. Если задано N и схемы всех подходящих отложенных инструментов укладываются в N% окна контекста, инструменты объявляются сразу и доступны для прямых вызовов без обращения к мосту. В противном случае они остаются доступны через мост, пока оба его инструмента зарегистрированы. Инструменты, переведённые в отложенные через tools.eager, не участвуют в предзагрузке и остаются доступны по запросу, пока мост зарегистрирован. Если один из инструментов моста не зарегистрирован (значение false для tools.toolSearch.enabled отключает оба, а правило запрета tool_search или tool_call отключает один), модель не видит оставшиеся скрытыми инструменты и не может вызвать их через мост в этой сессии. В журнал записывается предупреждение. Эти правила работы моста и выдачи предупреждений относятся к режиму прямого вызова. В режиме CodeModeOnly схемы отложенных инструментов ищутся через tool_search верхнего уровня, а вызовы выполняются через exec. Предзагрузка отложенных инструментов и стартовые каталоги пропускаются. Настройка tools.eager также сокращает начальное описание exec. Если поиск недоступен в текущей области, описание exec включает сигнатуры всех разрешённых инструментов. В режиме прямого вызова инструменты остаются зарегистрированными, поэтому вызов по имени проходит обычную проверку и согласование. Даже при пороге 0 отложенные инструменты могут объявляться через tools.visible, проверку истории при каждом обновлении набора инструментов (включая возобновление сессии, обнаружение MCP, первый вход в режим планирования и изменение определений субагентов), резервную немедленную загрузку при неполном мосте. Поздняя регистрация ACP в демоне оставляет инструменты подсессий отложенными.',
  'settings.label.tools.webSearch.enabled': 'Включить WebSearch',
  'settings.description.tools.webSearch.enabled':
    'false отключает встроенный инструмент web_search. Автозапуск при старте требует, чтобы enabled, model и бэкенд только из переменных окружения оставались незаданными; при true автовывод разрешён, только если бэкенд только из переменных окружения тоже не задан, иначе модель нужно указать. Переопределение: ENABLE_WEB_SEARCH.',
  'settings.label.tools.webSearch.model': 'Модель поиска',
  'settings.description.tools.webSearch.model':
    'Селектор модели явного пути поиска («modelId» или «authType:modelId»). Если задан WEB_SEARCH_BASE_URL, это чистый ID модели этой точки; иначе должна совпасть запись modelProviders с envKey, совместимая с DashScope. Автопуть использует qwen3.8-flash. Переопределение: WEB_SEARCH_MODEL.',
  'settings.label.tools.webSearch.webExtractor':
    'Открывать страницы результатов',
  'settings.description.tools.webSearch.webExtractor':
    'Разрешить поисковому агенту открывать и читать страницы результатов (DashScope web_extractor), чтобы ответы были обоснованнее. DashScope тарифицирует это отдельно. Переопределение: WEB_SEARCH_EXTRACTOR.',
  'settings.label.tools.webSearch.timeoutMs': 'Тайм-аут поиска (мс)',
  'settings.description.tools.webSearch.timeoutMs':
    'Общий бюджет времени одного вызова web_search в миллисекундах (по умолчанию 120000, максимум 600000; остальные значения откатываются к умолчанию). Поисковый агент делает несколько запросов и может открывать страницы; если бюджет исчерпан после хотя бы одного завершённого поиска, возвращаются частичные результаты — если бюджет кончился до первого поиска, инструмент сообщает ошибку тайм-аута, потому что рассказ без выполненного поиска не является аудируемым доказательством. Более низкий лимит одного инструмента (QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS) сработает раньше и отбросит частичные результаты; держите его выше этого бюджета. Переопределение: WEB_SEARCH_TIMEOUT_MS.',
  'settings.label.tools.webSearch.maxPerSession': 'Максимум поисков за сессию',
  'settings.description.tools.webSearch.maxPerSession':
    'Максимум вызовов web_search в одной сессии (по умолчанию 200, максимум 10000; остальные значения откатываются к умолчанию). Счётчик общий с субагентами и сбрасывается при смене сессии (/clear, /resume, ветка). По достижении лимита дальнейшие поиски пропускаются, модели предлагается продолжить с уже собранным. Переопределение: WEB_SEARCH_MAX_PER_SESSION.',
  'settings.label.tools.listDirectory.enabled': 'Включить ListDirectory',
  'settings.description.tools.listDirectory.enabled':
    'Включить встроенный инструмент list_directory. По умолчанию выключен; включается автоматически, если явно в белом списке coreTools (--core-tools / tools.core).',
  'settings.label.tools.mode': 'Режим вызова инструментов',
  'settings.description.tools.mode':
    'Прямой вызов, отдельная песочница на exec или REPL основного сеанса. Безопасный и минимальный режимы используют прямой вызов.',
  'settings.option.tools.mode.direct': 'Прямой вызов',
  'settings.option.tools.mode.code_mode': 'Режим кода',
  'settings.option.tools.mode.repl': 'REPL с сохранением состояния',
  'settings.label.tools.todoWrite.enabled': 'Включить Todo Write',
  'settings.description.tools.todoWrite.enabled':
    'Включить встроенный инструмент todo_write и его подсказку в системном промпте.',
  'settings.label.tools.workflowsEnabled': 'Динамический Workflow',
  'settings.description.tools.workflowsEnabled':
    'Включить инструмент Workflow: модель может писать и запускать скрипт, оркестрирующий несколько субагентов параллельно. По умолчанию выключено; один запуск может породить много субагентов и токенов. QWEN_CODE_ENABLE_WORKFLOWS=1 и QWEN_CODE_DISABLE_WORKFLOWS=1 перекрывают настройку (запрет важнее). Не связано с видом «план и ревью» Session Workflow. Чтобы ключевые слова не направляли диалог, см. «Отключить срабатывание Workflow по ключевым словам».',
  'settings.label.tools.lspEnabled': 'LSP-интеллект кода',
  'settings.description.tools.lspEnabled':
    'Экспериментально. Включает LSP без `--experimental-lsp`: переход к определению, поиск ссылок, подсказки, символы, диагностика и code action. По умолчанию выключено. Серверы берутся из `.lsp.json` рабочей области или включённых расширений и работают с вашими правами; серверы из рабочей области требуют явного доверия к папке — включите `security.folderTrust.enabled` и доверьтесь папке либо пусть IDE сообщит, что рабочая область доверенная — иначе они пропускаются. При `tools.executionSandbox` запуск отклоняется; `--safe-mode`, `QWEN_CODE_SAFE_MODE=1` и `--bare` стартуют без LSP. QWEN_CODE_ENABLE_LSP=1 / QWEN_CODE_DISABLE_LSP=1 перекрывают настройку (запрет важнее); проектные `.env` и `settings.env` их задать не могут.',
  'settings.label.tools.workflowSizeGuideline':
    'Масштаб динамического Workflow',
  'settings.description.tools.workflowSizeGuideline':
    'Рекомендуемый масштаб динамического workflow, который пишет модель: «small» — меньше 5 агентов, «medium» (по умолчанию) — меньше 15, «large» — меньше 50, «unrestricted» — без указания. Это совет, а не жёсткий лимит. От него же зависит, с какого числа агентов работающий workflow помечается как крупный (порог можно перекрыть QWEN_CODE_WORKFLOW_SIZE_WARNING_AGENTS). Изменение действует со следующего сообщения.',
  'settings.option.tools.workflowSizeGuideline.small':
    'Малый (меньше 5 агентов)',
  'settings.option.tools.workflowSizeGuideline.medium':
    'Средний (меньше 15 агентов)',
  'settings.option.tools.workflowSizeGuideline.large':
    'Крупный (меньше 50 агентов)',
  'settings.option.tools.workflowSizeGuideline.unrestricted':
    'Без ограничений (без указания)',
  'settings.label.tools.workflowNameOnly': 'Только именованные Workflow',
  'settings.description.tools.workflowNameOnly':
    'Модель может запускать только именованные workflow: сохранённые и из расширений, по имени. Нельзя запускать встроенные скрипты или пути, и выполняющийся скрипт не может вкладывать скрипты по пути, поэтому каждый запуск модели можно сопоставить правилу прав Workflow(name:...). Это не замена политике одобрения: модель всё ещё может сохранить новый файл workflow и запустить его по имени, а правила на конкретное имя или сводку скрипта по-прежнему спрашивают. Запуски хоста через ACP (run-saved, run-script, retry, rerun) не ограничиваются. QWEN_CODE_WORKFLOW_NAME_ONLY=1 тоже включает. Workspace может задать только true.',
  'settings.label.tools.shell.enableInteractiveShell':
    'Интерактивный Shell (PTY)',
  'settings.description.tools.shell.enableInteractiveShell':
    'Использовать node-pty для интерактивного shell. Если не задано, явный одноразовый prompt по умолчанию идёт через child_process; интерактивный и ввод-ориентированный режимы — через PTY.',
  'settings.label.policy.permissionStrategy': 'Стратегия согласования прав',
  'settings.description.policy.permissionStrategy':
    'Определяет, как обрабатываются запросы разрешений при нескольких подключённых клиентах. В режиме `first-responder` (по умолчанию) ответить может любой клиент, и учитывается первый ответ. В режиме `designated` решение принимает только клиент, отправивший исходный запрос. Если он анонимен, действует `first-responder`. Идентификатор клиента берётся из указанного самим клиентом заголовка `X-Qwen-Client-Id` без подтверждения владения (аутентификация по токену сопряжения пока не реализована). Поэтому видимый в SSE идентификатор `originatorClientId` не защищает от подмены инициатора другим клиентом с тем же идентификатором. В режиме `consensus` должны согласиться N из M голосующих. По умолчанию N=floor(M/2)+1. При M=2 нужно единогласие, а при большем чётном M требуется квалифицированное большинство (M=4 → 3, M=6 → 4). При M=2 и расхождении голосов запрос завершается только по заданному тайм-ауту, при отмене одним из голосующих или при отмене сессии. В режиме `local-only` принимать решение могут только клиенты с loopback-адресов. Удалённые клиенты по-прежнему могут отменить ожидающий запрос через специальный ответ `({outcome:"cancelled"})`. Отмена доступна при любой стратегии. Чтобы ограничить и отмену, запустите отдельный демон, привязанный к loopback-адресу. Настройка считывается при запуске демона и требует его перезапуска.',
  'settings.option.policy.permissionStrategy.first-responder':
    'Первый ответивший',
  'settings.option.policy.permissionStrategy.designated':
    'Назначенный инициатор',
  'settings.option.policy.permissionStrategy.consensus': 'Кворум согласия',
  'settings.option.policy.permissionStrategy.local-only': 'Только локально',
  'settings.label.serve.maxSessions': 'Максимум одновременных сессий',
  'settings.description.serve.maxSessions':
    'Верхняя граница одновременно живых сессий одной рабочей области; лишние новые запросы получают 503, подключение к уже существующим не затрагивается. 0 — без лимита. Действует только в областях пользователя, системы и системных умолчаний; если передан qwen serve --max-sessions, действует аргумент. После изменения нужен перезапуск daemon.',
  'settings.label.experimental.cron': 'Включить инструменты Cron/Loop',
  'settings.description.experimental.cron':
    'Включить внутрисессионные инструменты cron/loop. Тогда модель может создавать периодические подсказки через cron_create, cron_list и cron_delete. Можно отключить переменной QWEN_CODE_DISABLE_CRON=1.',
  'settings.label.experimental.sessionWorkflow':
    'Session Workflow: план и ревью',
  'settings.description.experimental.sessionWorkflow':
    'Включить граф зависимостей (DAG) Session Workflow в Web Shell демона и показывать режим Plan как «план и ревью». По умолчанию выключено. Метки Workflow, этапы подтверждения и визуализация доступны после включения. При обновлении списка дел ранее заданные активные зависимости сохраняются в любом режиме, даже если их нет в обновлении.',
  'settings.label.experimental.emitToolUseSummaries':
    'Сводки использования инструментов',
  'settings.description.experimental.emitToolUseSummaries':
    'После завершения каждой группы вызовов инструментов модель генерирует краткую метку. Для завершённой группы она заменяет заголовок `Tool × N`, а при принудительном раскрытии группы отображается под ней приглушённой строкой `● <label>`. Требуется настроенная быстрая модель. Метка генерируется параллельно со следующим вызовом API, чтобы скрыть задержку. Сейчас настройка влияет только на отображение в интерактивном CLI. Отправка сообщения `tool_use_summary` через SDK и в неинтерактивном режиме пока не подключена. Фабрика сообщений уже экспортируется. Настройку можно переопределить переменной окружения `QWEN_CODE_EMIT_TOOL_USE_SUMMARIES=0` или `QWEN_CODE_EMIT_TOOL_USE_SUMMARIES=1`.',
  'settings.label.experimental.sessionWriterLease':
    'Включить аренду записи сессии ACP',
  'settings.description.experimental.sessionWriterLease':
    'Включить межпроцессный барьер записи для устойчивых сессий ACP и daemon. Действующее значение замораживается при старте процесса ACP или daemon. Каждый параллельный писатель ACP или daemon должен включить это; интерактивные и headless-писатели в протоколе не участвуют.',
  'settings.label.experimental.agentTeam': 'Включить Agent Team',
  'settings.description.experimental.agentTeam':
    'Включить инструменты командной работы агентов (экспериментально). Тогда модель может создавать команды агентов и координировать работу через team_create, team_delete, send_message, task_create, task_update и task_list. Также включается QWEN_CODE_ENABLE_AGENT_TEAM=1.',
  'settings.label.experimental.agentCollaboration':
    'Включить сотрудничество агентов',
  'settings.description.experimental.agentCollaboration':
    'Включить сотрудничество устойчивых агентов рабочей области в общих потоках задач (экспериментально). Независимо от Agent Team: ни один переключатель не подразумевает другой. Включение только разрешает сотрудничество; открытие агента внешним вызывающим, доверие к соединению и регистрация host по-прежнему требуют явной настройки. Также включается QWEN_CODE_ENABLE_AGENT_COLLABORATION=1.',
  'settings.label.experimental.streamingToolDispatch':
    'Потоковая диспетчеризация инструментов',
  'settings.description.experimental.streamingToolDispatch':
    'Запускать подходящие локальные инструменты только для чтения (read_file, grep_search, glob, list_directory) на ядре шины событий сразу после завершения отдельного вызова OpenAI Responses (response.output_item.done), не дожидаясь окончания всего потока модели. Отключается при наличии хуков жизненного цикла инструментов, Mod-хуков, удалённого managed-выполнения или конечного бюджета вызовов в headless. Перекрывается через QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH=1 или =0; проектные `.env` и `settings.env` не могут задавать переменную.',
  'settings.label.experimental.artifact': 'Включить Artifacts',
  'settings.description.experimental.artifact':
    'Включить инструменты artifact, по умолчанию включены. В интерактивных не-SDK сессиях модель может публиковать самодостаточные HTML-страницы как интерактивный Artifact и открывать их в браузере; не-SDK сессии daemon могут использовать record_artifact, который пишет только метаданные. false или QWEN_CODE_DISABLE_ARTIFACT=1 отключают оба.',
  'settings.label.experimental.modelAvailabilityTracking':
    'Отслеживание доступности моделей',
  'settings.description.experimental.modelAvailabilityTracking':
    'Запоминать состояние моделей между запросами в одном сеансе (экспериментально). Если резервная модель исчерпала попытки из-за временной перегрузки (429/503/529), цепочка пропускает её до конца текущего хода и проверяет один раз в следующем ходе. Повтор запроса вручную также проверяет пропущенные модели. Основная модель по-прежнему вызывается при каждом запросе. Окончательное исчерпание квоты сразу приводит к ошибке и не считается временной перегрузкой. При отключении цепочка резервных моделей работает как раньше.',
  'settings.label.experimental.liveVoice.enabled': 'Live Voice: живой голос',
  'settings.description.experimental.liveVoice.enabled':
    'Включить экспериментальный голосовой диалог в реальном времени в Web Shell на macOS.',
  'settings.label.experimental.liveVoice.shortcut':
    'Глобальная горячая клавиша Live Voice',
  'settings.description.experimental.liveVoice.shortcut':
    'Electron accelerator, который глобально регистрирует Qwen Live Host.',
  'settings.label.goals.modelProposed': 'Goal, предложенная моделью',
  'settings.description.goals.modelProposed':
    'Управляет инструментом propose_goal: модель может предложить Goal сессии на ваше одобрение. «alwaysAsk» (по умолчанию) показывает каждое предложение в диалоге, пока вы не примете, Goal не ставится; «disabled» убирает инструмент. Вручную введённый /goal не затрагивается. Это подтверждение полномочий, действует только из областей User, System, SystemDefaults; значение Workspace игнорируется.',
  'settings.option.goals.modelProposed.alwaysAsk': 'Всегда спрашивать',
  'settings.option.goals.modelProposed.disabled': 'Отключено',
  'settings.label.omni.enabled': 'Включить доставку медиа Omni',
  'settings.description.omni.enabled':
    'Включить медиаконвейер omni. Медиафайлы по @ (видео, изображения, аудио) и медиа по URL @https:// распознаются (ffprobe), хранятся адресно по содержимому в .qwen/omni/objects/, загружаются через временный канал DashScope и доставляются как oss:// URL, а не inline base64. Действует только для совместимых с DashScope точек. Также включается QWEN_CODE_ENABLE_OMNI=1.',
  'settings.label.agents.arena.preserveArtifacts': 'Сохранять артефакты Arena',
  'settings.description.agents.arena.preserveArtifacts':
    'Если включено, worktree Arena и файлы состояния сессии сохраняются после конца сессии или выхода главного агента.',
  'settings.label.worktree.defaultForNewSessions':
    'Новые сессии по умолчанию в Worktree',
  'settings.description.worktree.defaultForNewSessions':
    'В доверенных рабочих областях Git при отправке первого сообщения Web Shell по умолчанию создаёт отдельное рабочее дерево. Отключите, чтобы по умолчанию использовать текущую ветку. Не влияет на ручной выбор режима и API демона.',
  'settings.label.worktree.root': 'Корневой каталог worktree',
  'settings.description.worktree.root':
    'Относительный каталог внутри репозитория для общих worktree CLI и сессионных worktree Web Shell (по умолчанию .qwen/worktrees). Должен оставаться внутри репозитория: абсолютные пути, .., .git и напрямую .qwen отклоняются. Не влияет на Arena (agents.arena.worktreeBaseDir).',
  'settings.label.worktree.maxRetained': 'Лимит сохраняемых worktree',
  'settings.description.worktree.maxRetained':
    'Для каждого управляемого корня с уникальным владельцем сохраняйте до N самых недавних worktree для сеансов (по умолчанию N = 15). Активные и закреплённые сессии не входят в квоту на удаление. Значение 0 отключает только автоматическую очистку, но не явное восстановление снимков. При неясном владельце, перекрывающихся корнях или нечитаемой конфигурации состояние сохраняется. Сиротские снимки не удаляются. Рабочие деревья инструментов и агентов не затрагиваются.',
  'settings.label.worktree.cleanArchived': 'Очищать worktree архивных сессий',
  'settings.description.worktree.cleanArchived':
    'Если включено и worktree.maxRetained равен 0, автоматическая очистка всё равно удаляет подходящие worktree архивных сессий. Закреплённые сессии, сессии с cron-привязкой и сессии с открытым PR (не ревью) остаются защищёнными. При worktree.maxRetained = 0 worktree активных сессий не затрагиваются. Не влияет при worktree.maxRetained > 0, где архивные worktree уже освобождаются.',
  'settings.label.serve.autofixPr': 'Оркестрация PR Autofix',
  'settings.description.serve.autofixPr':
    'Центральный планировщик PR Autofix демона, лимит параллельных раундов, закрытие после слияния и маршрутизация моделей (только уровень User, требуется перезапуск).',
  'settings.label.autofixPr': 'Профиль раундов PR Autofix',
  'settings.description.autofixPr':
    'Параметры по умолчанию для циклов /autofix-pr: инструкции, аудит при старте, лимит push и авто-сжатие (только уровень User, применяется сразу).',
  'settings.label.autofixPr.defaultInstructions':
    'Инструкции PR Autofix по умолчанию',
  'settings.description.autofixPr.defaultInstructions':
    'Инструкции по умолчанию для раундов /autofix-pr, если явные инструкции не переданы.',
  'settings.label.autofixPr.auditOnStart': 'Аудит при запуске',
  'settings.description.autofixPr.auditOnStart':
    'Запускать упреждающий первый раунд аудита даже при отсутствии внешних блокеров.',
  'settings.label.autofixPr.maxPushes': 'Максимум авто-push',
  'settings.description.autofixPr.maxPushes':
    'Максимальное число автоматических push за один цикл /autofix-pr (1–100).',
  'settings.label.autofixPr.autoCompressBeforeRound':
    'Авто-сжатие перед раундом',
  'settings.description.autofixPr.autoCompressBeforeRound':
    'Автоматически сжимать контекст простаивающей сессии перед новым раундом PR Autofix при достижении порога.',
  'settings.label.autofixPr.autoCompressContextRatio':
    'Порог авто-сжатия контекста',
  'settings.description.autofixPr.autoCompressContextRatio':
    'Доля заполнения контекста (0.20–0.95), при которой запускается сжатие перед раундом.',
};

export const SETTINGS_MESSAGES_AR: Record<string, SettingsMessage> = {
  'appearance.title': 'المظهر',
  'appearance.shared': 'نمط ألوان سطر الأوامر',
  'appearance.sharedHint':
    'ينطبق على الطرفية. يحفظ هذا المتصفح نمط الألوان بشكل مستقل.',
  'appearance.mode': 'نمط الألوان',
  'appearance.system': 'حسب النظام',
  'appearance.light': 'فاتح',
  'appearance.dark': 'داكن',
  'appearance.inherited': 'حسب النظام',
  'appearance.current': 'النمط الحالي',
  'appearance.theme': 'السمة',
  'appearance.themeHint': 'اختر سمة ثم عدّل الألوان والخط.',
  'appearance.graphite-light': 'غرافيت ناعم',
  'appearance.classic-light': 'أبيض كلاسيكي',
  'appearance.qwen-dark': 'Qwen الداكنة',
  'appearance.ink-dark': 'أزرق حبري',
  'appearance.accent': 'لون التمييز',
  'appearance.accentHint': 'للعناصر المحددة وموضع تركيز لوحة المفاتيح.',
  'appearance.default': 'افتراضي',
  'appearance.blue': 'أزرق',
  'appearance.green': 'أخضر',
  'appearance.violet': 'بنفسجي',
  'appearance.amber': 'كهرماني',
  'appearance.background': 'الخلفية',
  'appearance.backgroundHint': 'لون خلفية المحادثة.',
  'appearance.foreground': 'المقدمة',
  'appearance.foregroundHint': 'لون النص الرئيسي.',
  'appearance.colorFormat': 'أدخل لونًا بست خانات مثل ‎#336699.',
  'appearance.contrastLight': 'اختر خلفية أفتح أو نصًا أغمق لسهولة القراءة.',
  'appearance.contrastDark': 'اختر خلفية أغمق أو نصًا أفتح لسهولة القراءة.',
  'appearance.font': 'الخط',
  'appearance.fontHint': 'خط القوائم وعناصر التحكم.',
  'appearance.sans': 'خط النظام',
  'appearance.serif': 'مذيّل',
  'appearance.mono': 'ثابت العرض',
  'appearance.advanced': 'متقدم',
  'appearance.reset': 'استعادة السمة الحالية',
  'appearance.inherit': 'استعادة وضع النظام',
  'appearance.care': 'يعزّز وضع العناية التباين مؤقتًا.',
  'settings.label.experimental.generatedUi': 'الواجهة المولّدة (Generated UI)',
  'settings.description.experimental.generatedUi':
    'عرض الواجهات التفاعلية من Generated UI المدمجة في الجلسات المحلية المدعومة مثل Web Shell. مفعّل افتراضياً. يسري إيقاف الميزة فورًا على الجلسات الجارية. إذا بدأت الجلسة والميزة موقوفة، فأعد إنشاء الجلسة لتفعيلها.',
  'settings.models.editWindow': 'حد نافذة السياق لدى المزوّد',
  'settings.modelPreferences.contextWindow': 'نافذة السياق',
  'settings.modelPreferences.tokens': 'رمزًا',
  'settings.modelPreferences.invalidWindow': (v) =>
    `أدخل عددًا صحيحًا بين 1 و${v?.tokens ?? ''}.`,
  'settings.modelPreferences.alwaysOn': 'مفعّل دائمًا',
  'settings.modelPreferences.providerDefault': 'الإعداد الافتراضي للنموذج',
  'settings.modelPreferences.inherit': 'استعادة القيمة الموروثة',
  'settings.modelPreferences.source.system': 'السياسة',
  'settings.modelPreferences.source.user': 'المستخدم',
  'settings.modelPreferences.source.workspace': 'مساحة العمل',
  'settings.modelPreferences.appliesNextTurn':
    'تسري التغييرات بدءًا من الجولة التالية في كل مهمة تتبع الإعدادات الافتراضية، بما فيها المهام الحالية.',
  'settings.modelPreferences.saveFailed': 'تعذّر حفظ تفضيلات النماذج',
  'settings.modelPreferences.retry': 'إعادة المحاولة',
  'settings.modelPreferences.catalogChanged':
    'تغيّرت قائمة النماذج. أعد تحميلها لمراجعة تعديلاتك.',
  'settings.modelPreferences.reload': 'إعادة تحميل النماذج',
  'settings.modelPreferences.unsavedIndicator': 'تغييرات غير محفوظة',
  'settings.modelPreferences.unsavedDialogTitle':
    'تغييرات غير محفوظة في إعدادات النماذج الافتراضية',
  'settings.modelPreferences.unsavedDialogDescription':
    'لديك تغييرات غير محفوظة في إعدادات النماذج الافتراضية. ستُفقد هذه التغييرات إذا غادرت الآن.',
  'settings.modelPreferences.continueEditing': 'متابعة التعديل',
  'settings.modelPreferences.discardChanges': 'تجاهل التغييرات',
  'settings.models.windowHint':
    'اتركه فارغاً للاستنتاج من معرّف النموذج. تحتاج الجلسات الحالية إلى إعادة تشغيل لاستخدام الحد الجديد.',
  'settings.models.windowSaved':
    'تم الحفظ. أعد تشغيل الجلسات الحالية لتطبيق التغيير.',
  'settings.models.externalChangeNotice':
    'تم تحديث هذا الإعداد في مكان آخر. تم الاحتفاظ بتعديلاتك — راجعها قبل الحفظ.',
  'settings.models.saved': 'تم الحفظ',
  'model.setCompaction': 'تعيين نموذج الضغط',
  'settings.label.advisorModel': 'نموذج المستشار',
  'settings.label.serve.newSessionModel': 'نموذج الجلسة الجديدة',
  'settings.description.serve.newSessionModel':
    'لجلسات Web Shell الجديدة دون اختيار صريح. لا تتغير الجلسات الحالية.',
  'settings.label.serve.subSessionModel': 'نموذج الجلسة الفرعية',
  'settings.description.serve.subSessionModel':
    'اختر قناة ثابتة أو نموذج الجلسة الأم الفعلي. للاختيار الصريح الأولوية.',
  'settings.option.serve.newSessionModel.default': 'النموذج الافتراضي للوكيل',
  'settings.option.serve.newSessionModel.last-used': 'آخر مستخدم',
  'settings.option.serve.newSessionModel.inherit': 'الجلسة الحالية',
  'settings.option.serve.subSessionModel.default': 'النموذج الافتراضي للوكيل',
  'settings.option.serve.subSessionModel.inherit': 'نموذج الجلسة الأم الحالي',
  'settings.option.serve.newSessionModel.unavailable':
    'القناة غير متاحة، اختر أخرى',
  'settings.option.serve.subSessionModel.unavailable':
    'القناة غير متاحة، اختر أخرى',
  'settings.label.serve.newSessionEffort': 'جهد استدلال الجلسة الجديدة',
  'settings.description.serve.newSessionEffort':
    'لجلسات Web Shell الجديدة دون اختيار صريح لجهد الاستدلال. تُضبط المستويات غير المدعومة وفق قدرات النموذج الهدف.',
  'settings.option.serve.newSessionEffort.default': 'افتراضي النموذج',
  'settings.option.serve.newSessionEffort.last-used': 'آخر مستخدم',
  'settings.option.serve.newSessionEffort.inherit': 'الجلسة الحالية',
  'settings.option.serve.newSessionEffort.lowest': 'الأدنى (إيقاف إن أمكن)',
  'settings.option.serve.newSessionEffort.balanced': 'متوازن',
  'settings.option.serve.newSessionEffort.highest': 'الأعلى المتاح',
  'settings.option.serve.newSessionEffort.none': 'إيقاف',
  'settings.option.serve.newSessionEffort.low': 'منخفض',
  'settings.option.serve.newSessionEffort.medium': 'متوسط',
  'settings.option.serve.newSessionEffort.high': 'مرتفع',
  'settings.option.serve.newSessionEffort.xhigh': 'مرتفع جداً',
  'settings.option.serve.newSessionEffort.max': 'الأقصى',
  'settings.label.serve.subSessionEffort': 'جهد استدلال الجلسة الفرعية',
  'settings.description.serve.subSessionEffort':
    'جهد الاستدلال الافتراضي للجلسات الفرعية المفوضة. تُضبط المستويات غير المدعومة وفق قدرات النموذج الهدف.',
  'settings.option.serve.subSessionEffort.default': 'افتراضي (يرث محلياً)',
  'settings.option.serve.subSessionEffort.model-default': 'افتراضي النموذج',
  'settings.option.serve.subSessionEffort.inherit': 'جهد الجلسة الأم الحالي',
  'settings.option.serve.subSessionEffort.lowest': 'الأدنى (إيقاف إن أمكن)',
  'settings.option.serve.subSessionEffort.balanced': 'متوازن',
  'settings.option.serve.subSessionEffort.highest': 'الأعلى المتاح',
  'settings.option.serve.subSessionEffort.none': 'إيقاف',
  'settings.option.serve.subSessionEffort.low': 'منخفض',
  'settings.option.serve.subSessionEffort.medium': 'متوسط',
  'settings.option.serve.subSessionEffort.high': 'مرتفع',
  'settings.option.serve.subSessionEffort.xhigh': 'مرتفع جداً',
  'settings.option.serve.subSessionEffort.max': 'الأقصى',
  'settings.label.compactionModel': 'نموذج الضغط',
  'settings.label.videoModel': 'نموذج الفيديو',
  'settings.description.videoModel':
    'اختر نموذج توليد فيديو له بروتوكول ومفتاح API.',
  'settings.label.imageModel': 'نموذج الصور',
  'settings.label.voiceModel': 'نموذج الصوت',
  'settings.description.advisorModel':
    'النموذج المستخدم لمراجعة تقدم المحادثة الأخيرة. اتركه فارغاً لاستخدام النموذج الرئيسي.',
  'settings.description.compactionModel':
    'النموذج المستخدم لضغط سياق المحادثة. اتركه فارغاً لاستخدام النموذج الرئيسي (موصى به لمشاركة ذاكرة التخزين المؤقت).',
  'settings.description.imageModel':
    'النموذج المستخدم لتوليد الصور. أضف نموذجاً مخصصاً بغرض توليد الصور، ثم اختره هنا.',
  'settings.description.voiceModel':
    'النموذج المستخدم لنسخ الصوت. أضف نموذجاً مخصصاً بغرض نسخ الصوت، ثم اختره هنا.',
  'settings.title': 'الإعدادات',
  'settings.loading': 'جارٍ تحميل الإعدادات...',
  'settings.empty': 'لا توجد إعدادات متاحة.',
  'settings.footer':
    '↑↓ للتنقل  Enter للتبديل  Tab للنطاق  r للتحديث  ESC للإغلاق',
  'settings.footer.edit': 'Enter للحفظ  ESC للإلغاء',
  'settings.footer.theme': '↑↓ للتنقل  Enter للاختيار  ESC للرجوع',
  'settings.scope.user': 'المستخدم',
  'settings.scope.workspace': 'مساحة العمل',
  'settings.scope.browser': 'هذا المتصفح',
  'settings.scope.daemon': 'الخادم الخفي',
  'settings.scope.desktop': 'تطبيق سطح المكتب',
  'settings.scope.workspaceFileHint':
    'يُحفظ في مساحة العمل هذه (.qwen/settings.json).',
  'settings.scope.userFileHint':
    'يُحفظ بشكل عام لجميع مساحات العمل (~/.qwen/settings.json).',
  'settings.scope.noWorkspaceSettingsInCategory':
    'لا تتوفر إعدادات هذه الفئة إلا في نطاق المستخدم.',
  'settings.scope.noSettingsInCategory':
    'لا توجد إعدادات قابلة للتعديل في هذه الفئة.',
  'settings.scope.switchToUser': 'التبديل إلى إعدادات المستخدم',
  'settings.search.placeholder': 'ابحث في الإعدادات…',
  'settings.search.ariaLabel': 'البحث في الإعدادات',
  'settings.search.clear': 'مسح البحث',
  'settings.search.clearFilters': 'مسح الفلاتر',
  'settings.search.resultsCount': (v) =>
    `تم العثور على ${v?.count ?? 0} إعدادات مطابقة`,
  'settings.search.noResults': 'لا توجد إعدادات تطابق البحث أو الفلتر الحالي.',
  'settings.filter.modifiedOnly': 'المعدّلة فقط',
  'settings.filter.noModified': (v) =>
    `لا توجد إعدادات مخصّصة في نطاق ${v?.scope ?? ''}.`,
  'settings.value.on': 'مفعّل',
  'settings.value.off': 'معطّل',
  'settings.value.unset': 'غير معيّن',
  'settings.action.edit': 'تعديل',
  'settings.action.select': 'اختيار',
  'settings.action.save': 'حفظ',
  'settings.action.reset': 'إعادة تعيين',
  'settings.reset.ariaLabel': (v) => `إعادة تعيين تخصيص ${v?.label ?? ''}`,
  'settings.reset.unsupported':
    'تتطلب إعادة تعيين التخصيصات إصداراً أحدث من الخادم الخفي.',
  'settings.source.default': 'افتراضي',
  'settings.source.inherited': (v) => `موروث من ${v?.scope ?? ''}`,
  'settings.source.overriddenIn': (v) => `مخصّص في ${v?.scope ?? ''}`,
  'settings.defaultValue': (v) => `الافتراضي: ${v?.value ?? ''}`,
  'settings.modifiedIn': (v) => `(معدّل في ${v?.scope ?? ''})`,
  'settings.alsoModifiedIn': (v) => `(معدّل أيضاً في ${v?.scope ?? ''})`,
  'settings.invalidNumber': 'رقم غير صالح',
  'settings.autoCompactThreshold.invalid': (v) =>
    `أدخل نسبة مئوية بين ${v?.min ?? ''} و${v?.max ?? ''}.`,
  'settings.invalidInteger': 'يجب أن تكون القيمة عدداً صحيحاً.',
  'settings.numberOutOfRange': (v) =>
    `يجب أن تكون القيمة بين ${v?.min ?? ''} و ${v?.max ?? ''}.`,
  'settings.numberTooSmall': (v) => `يجب ألا تقل القيمة عن ${v?.min ?? ''}.`,
  'settings.numberTooLarge': (v) => `يجب ألا تزيد القيمة عن ${v?.max ?? ''}.`,
  'settings.tightenOnlyHint':
    'يمكن لمساحة العمل تشديد إعداد المستخدم فقط، لا تخفيفه.',
  'settings.requiresRestart': 'يتطلب هذا التغيير إعادة التشغيل لتفعيله.',
  'settings.requiresRestartHint': 'يتطلب إعادة تشغيل',
  'settings.requiresRestartItems': (v) =>
    `بانتظار إعادة التشغيل: ${v?.items ?? ''}`,
  'settings.localControl.title': 'التحكم المحلي',
  'settings.localControl.description':
    'تابع جلسة Qwen Code هذه من هاتف على نفس الشبكة الموثوقة.',
  'settings.localControl.on': 'مفعّل',
  'settings.localControl.off': 'معطّل',
  'settings.localControl.network': 'الشبكة المحلية',
  'settings.localControl.selectNetwork': 'اختر شبكة',
  'settings.localControl.qr': 'رمز QR للتحكم المحلي',
  'settings.localControl.enable': 'تشغيل التحكم المحلي',
  'settings.localControl.disable': 'قطع وصول الهاتف',
  'settings.localControl.explicitPick': 'محدّد عند بدء الخادم الخفي',
  'settings.localControl.encrypted': 'مشفّر',
  'settings.localControl.unencrypted':
    'غير مشفّر — للشبكات الموثوقة فقط؛ أعد التفعيل بعد تغيّر الشبكة',
  'settings.localControl.awake': 'سيبقى جهاز Mac هذا مستيقظاً',
  'settings.localControl.maySleep': 'قد يدخل جهاز Mac هذا في وضع السكون',
  'settings.localControl.urlRedacted':
    'لا يُعرض رابط الاقتران هنا لأن هذا الخادم الخفي لا يملك bearer token. تم طباعته في الطرفية التي يعمل بها الخادم الخفي — أتمّ الاقتران من هناك.',
  'settings.localControl.openDaemonStatus': 'حالة الخادم الخفي',
  'settings.localControl.openConnections': 'الوصول عن بُعد والاتصالات',
  'settings.localControl.openInSettings': 'فتح التحكم المحلي في الإعدادات',
  'settings.models.title': 'النماذج',
  'settings.models.sessionDefaults': 'النماذج الافتراضية للجلسات',
  'settings.models.auxiliary': 'النماذج المساعدة',
  'settings.models.media': 'الوسائط المتعددة',
  'settings.models.advanced': 'إعدادات متقدمة',
  'settings.models.refresh': 'تحديث',
  'settings.models.refreshModels': 'تحديث قائمة النماذج',
  'settings.models.count': (v) => `عدد النماذج: ${v?.count ?? 0}`,
  'settings.models.current': 'الحالي',
  'settings.models.currentSummary': (v) => `الحالي: ${v?.model ?? ''}`,
  'settings.models.switchBlocked':
    'تبديل النموذج غير متاح مؤقتًا أثناء تحميل الجلسة أو مزامنتها.',
  'settings.models.switchOtherWorkspace':
    'ينطبق تبديل النموذج على مساحة عمل الجلسة النشطة. افتح جلسة في مساحة العمل هذه لتبديل نموذجها.',
  'settings.models.welcomePreselectHint':
    'يحدد النموذج مسبقًا للجلسة الجديدة التالية؛ ولا يتم تحديث settings.json حتى تبدأ الجلسة.',
  'settings.models.filter': 'تصفية النماذج',
  'settings.models.noMatches': 'لا توجد نماذج مطابقة للتصفية.',
  'settings.models.actions': 'إجراءات النموذج',
  'settings.models.otherWorkspaceNotice':
    'يُعرض هنا نماذج مساحة العمل المحددة. تنطبق إضافة النماذج وحذفها وتعديل حد نافذة المزوّد والإعدادات الافتراضية لكل نموذج أدناه على مساحة العمل المحددة؛ أما اختيار النموذج الحالي للمحادثة فيبقى مقتصراً على مساحة العمل النشطة.',
  'settings.models.deleteTitle': (v) => `حذف ${v?.model ?? ''}؟`,
  'settings.models.deleteDescription':
    'ستتم إزالة النموذج من الإعدادات ولن يعود متاحًا للاختيار.',
  'settings.models.deleteScopeFile': 'ملف الإعدادات',
  'settings.models.deleteImpactTitle':
    'سيتم أيضًا مسح أو تحديث المراجع التالية عند الحذف:',
  'settings.models.deleteImpactActiveModel':
    'النموذج النشط الحالي (سيتم مسح الاختيار)',
  'settings.models.deleteImpactFallbacks': (v) =>
    `${v?.label ?? ''} (ستتم إزالته من قائمة الاحتياط)`,
  'settings.models.defaults': 'إعدادات النماذج الافتراضية',
  'settings.models.name': 'اسم النموذج',
  'settings.models.thinking': 'التفكير',
  'settings.models.modified': (v) => `عدد النماذج المعدّلة: ${v?.count ?? 0}`,
  'settings.models.contextShort': (v) => `السياق ${v?.tokens ?? ''}`,
  'settings.models.endpoint': 'نقطة النهاية',
  'settings.models.edit': 'تعديل',
  'settings.models.save': 'حفظ الإعدادات',
  'settings.modelPreferences.windowHint': (v) =>
    `اترك الحقل فارغًا للوراثة. الحد الأقصى ${v?.tokens ?? ''} رمزًا.`,
  'settings.models.credentialEnv': 'متغير بيئة المفتاح',
  'settings.models.add': '+ إضافة نموذج',
  'settings.models.addRole': (v) => `إضافة نموذج · ${v?.role ?? ''}`,
  'settings.models.saveAndUse': 'حفظ واستخدام',
  'settings.models.chooseSaved': 'تم الحفظ. اختر نموذجًا من القائمة.',
  'settings.models.addDisabled': 'أوقف المضيف إضافة النماذج.',
  'settings.models.providerConfiguration': 'إعدادات المزوّد',
  'settings.models.providerWarningsTitle': 'تحذيرات إعدادات المزوّد',
  'settings.models.editConfiguration': 'تعديل الإعدادات',
  'settings.models.displayName': 'الاسم المعروض',
  'settings.models.wireApi': 'بروتوكول الواجهة',
  'settings.models.wireApi.chatCompletions': 'Chat Completions',
  'settings.models.wireApi.responses': 'Responses API',
  'settings.models.purpose': 'الغرض',
  'settings.models.purpose.fast': 'سريع',
  'settings.models.purpose.vision': 'رؤية',
  'settings.models.purpose.realtime': 'الوقت الفعلي',
  'settings.models.badge.fast': 'سريع',
  'settings.models.badge.vision': 'رؤية',
  'settings.models.badge.image': 'صور',
  'settings.models.badge.voice': 'صوت',
  'settings.models.badge.realtime': 'صوت مباشر',
  'settings.models.visionCapableHint': 'يدعم إدخال الصور',
  'settings.models.purposeNotSelectable': (v) =>
    `مخصص لـ ${v?.purpose ?? ''} فقط — لا يمكن اختياره كنموذج المحادثة الحالي.`,
  'settings.models.scope': 'النطاق',
  'settings.models.invalidBaseUrl':
    'أدخل عنوان http(s) بدون بيانات اعتماد أو معلمات استعلام أو أجزاء.',
  'settings.models.envKeyTooLong': 'يجب ألا يتجاوز اسم متغير البيئة 128 حرفًا.',
  'settings.models.savedReference': 'استخدام مرجع المفتاح المحفوظ',
  'settings.models.workspaceEndpoint': 'أضف معرّف مساحة العمل قبل المنطقة.',
  'settings.models.invalidEnvKey':
    'استخدم اسم متغير بيئة يبدأ بحرف أو شرطة سفلية (A-Z، 0-9، _).',
  'settings.models.invalidVoiceWireApi':
    'يتطلب تحويل الصوت إلى نص بروتوكول OpenAI Chat Completions.',
  'settings.models.saveFailed': 'فشل حفظ إعدادات النموذج',
  'settings.models.testConnection': 'اختبار الاتصال',
  'settings.models.testingConnection': 'جارٍ الاختبار…',
  'settings.models.testSaveFirst': 'احفظ التغييرات قبل اختبار الاتصال.',
  'settings.models.testConnected': (v) =>
    v?.latencyMs !== undefined ? `متصل (${v.latencyMs} مللي ثانية)` : 'متصل',
  'settings.models.testFailed': 'فشل اختبار الاتصال',
  'settings.models.runtime': 'بيئة التشغيل',
  'settings.models.savedConfiguration': 'تهيئة محفوظة',
  'settings.models.ambiguousWindow':
    'تتشارك عدة تهيئات في هذا المسار. لا يمكن تعديل نافذة السياق هنا.',
  'settings.models.delete': 'حذف',
  'settings.models.cancel': 'إلغاء',
  'settings.models.empty': 'لا توجد نماذج مهيأة بعد.',
  'settings.models.loading': 'جارٍ تحميل النماذج…',
  'settings.models.deleteFailed': 'فشل حذف النموذج',
  'settings.models.runtimeSyncFailed':
    'تم حفظ التغيير، لكن تعذر تحديث الجلسات الجارية. أعد تشغيل qwen serve قبل استخدام قائمة النماذج المحدثة.',
  'model.autoVision': 'تحديد تلقائي',
  'model.capability.vision': 'رؤية',
  'model.capability.audio': 'صوت',
  'settings.models.fallbacks.title': 'نماذج الاحتياط',
  'settings.models.fallbacks.hint': (v) =>
    `اختر حتى ${v?.max ?? 3}؛ تُجرَّب بالترتيب عند بلوغ النموذج الرئيسي حد السعة.`,
  'settings.models.fallbacks.confirm': 'تأكيد',
  'settings.models.fallbacks.empty': 'لا توجد نماذج قابلة للاختيار.',
  'settings.models.fallbacks.saveFailed': 'فشل حفظ نماذج الاحتياط',
  'settings.models.fallbacks.limitReached': (v) =>
    `تم اختيار الحد الأقصى وهو ${v?.max ?? 3} نماذج احتياط؛ ألغِ تحديد أحدها لاختيار آخر.`,
  'settings.models.fallbacks.selectedOrder': 'ترتيب نماذج الاحتياط المحددة',
  'settings.models.fallbacks.moveUp': (v) => `تحريك ${v?.model ?? ''} لأعلى`,
  'settings.models.fallbacks.moveDown': (v) => `تحريك ${v?.model ?? ''} لأسفل`,
  'settings.models.fallbacks.remove': (v) => `إزالة ${v?.model ?? ''}`,
  'settings.corrupted': (v) =>
    `ملف الإعدادات تالف${v?.recovered === 'true' ? ' (تمت استعادته من النسخة الاحتياطية)' : ''}`,
  'settings.label.ui.chatWidth': 'عرض المحادثة',
  'settings.description.ui.chatWidth':
    'إعداد واجهة أمامية فقط لعرض محتوى المحادثة. محفوظ في هذا المتصفح.',
  'settings.option.ui.chatWidth.1000': 'عادي',
  'settings.option.ui.chatWidth.wide': 'عريض جداً',
  'settings.category.General': 'عام',
  'settings.category.Review': 'المراجعة',
  'settings.category.UI': 'الواجهة',
  'settings.category.Privacy': 'الخصوصية',
  'settings.category.Model': 'النموذج',
  'settings.category.Context': 'السياق',
  'settings.category.Tools': 'الأدوات',
  'settings.category.Daemon': 'الخادم الخفي',
  'settings.category.Connections': 'الاتصالات',
  'settings.category.Archived': 'المحادثات المؤرشفة',
  'settings.category.Desktop': 'سطح المكتب',
  'desktopConversations.title': 'مجلد المحادثات',
  'desktopConversations.description':
    'مكان حفظ ملفات عمل المحادثات المستقلة. اختر مجلداً محلياً خارج iCloud لإبقاء هذه الملفات بعيداً عن تخزين iCloud. عند عدم اختيار مجلد، يُطبَّق الافتراضي الخاص بالخادم الخفي.',
  'desktopConversations.warning':
    'تغيير المجلد يعيد تشغيل Qwen Code. تبقى المحادثات الحالية في المجلد القديم — لا يُنقل أو يُحذف أي شيء — وتستخدم المحادثات الجديدة فقط المجلد الجديد.',
  'desktopConversations.daemonDefault': 'الافتراضي للخادم الخفي',
  'desktopConversations.default': 'افتراضي',
  'desktopConversations.choose': 'اختيار مجلد…',
  'desktopConversations.reset': 'استخدام الافتراضي',
  'desktopConversations.loading': 'جارٍ التحميل…',
  'desktopConversations.loadFailed': 'تعذّرت قراءة إعداد مجلد المحادثات.',
  'desktopConversations.restarting':
    'تم الحفظ. يعاد تشغيل Qwen Code بالمجلد الجديد.',
  'desktopConversations.changeFailed': 'تعذّر تغيير المجلد',
  'settings.category.Experimental': 'تجريبي',
  'settings.category.Advanced': 'متقدم',
  'settings.label.general.enableAutoUpdate': 'تفعيل التحديث التلقائي',
  'settings.description.general.enableAutoUpdate':
    'التحقق التلقائي من التحديثات وتثبيتها عند بدء التشغيل.',
  'settings.label.general.showSessionRecap': 'إظهار ملخص الجلسة',
  'settings.description.general.showSessionRecap':
    'إظهار ملخص قابل للتوسيع من سطرين حول «أين توقفت» أعلى حقل الإدخال عند العودة بعد الابتعاد لفترة. معطّل افتراضياً. ويمكن تشغيله يدوياً في أي وقت عبر /recap.',
  'settings.label.general.sessionRecapAwayThresholdMinutes':
    'عتبة الغياب لملخص الجلسة (بالدقائق)',
  'settings.description.general.sessionRecapAwayThresholdMinutes':
    'عدد الدقائق بعد فقدان التركيز قبل تشغيل الملخص التلقائي عند العودة. الافتراضي 5 دقائق؛ يمكنك زيادتها إذا كنت تبدّل النوافذ لفترات قصيرة.',
  'settings.label.general.cleanupPeriodDays': 'فترة التنظيف (أيام)',
  'settings.description.general.cleanupPeriodDays':
    'عدد أيام الاحتفاظ بنسخ الجلسات الاحتياطية في ~/.qwen/file-history/ للأمر /rewind وسجلات التصحيح في مجلد runtime debug/. يعمل التنظيف في الخلفية مرة واحدة يومياً على الأكثر. القيمة 0 تعني أقل مدة احتفاظ (ساعة واحدة تقريباً)، مع حماية الجلسات النشطة.',
  'settings.label.general.gitCoAuthor.commit': 'الإسناد: الإيداعات',
  'settings.description.general.gitCoAuthor.commit':
    'إضافة سطر Co-authored-by وملاحظة git لنسبة الذكاء الاصطناعي لكل ملف عند إنشاء إيداعات Git بواسطة Qwen Code.',
  'settings.label.general.gitCoAuthor.pr': 'الإسناد: طلبات السحب',
  'settings.description.general.gitCoAuthor.pr':
    'إضافة سطر نسبة Qwen Code إلى وصف طلب السحب عند إنشاء PR عبر gh pr create.',
  'settings.label.general.language': 'اللغة: الواجهة',
  'settings.description.general.language':
    'لغة واجهة المستخدم. استخدم "auto" للاكتشاف التلقائي من إعدادات النظام، أو ضع ملفات لغة مخصصة في ~/.qwen/locales/.',
  'settings.label.general.outputLanguage': 'اللغة: مخرجات النموذج',
  'settings.description.general.outputLanguage':
    'اللغة التي يرد بها النموذج. اتركه فارغاً لاتباع لغة إدخالك (auto). تعيد التغييرات كتابة output-language.md وتنطبق على الجلسة الجارية.',
  'settings.placeholder.general.outputLanguage': 'تلقائي (متابعة الإدخال)',
  'settings.option.general.outputLanguage.useCustom': (v) =>
    `استخدام "${v?.value ?? ''}"`,
  'settings.label.general.preventSystemSleep': 'منع سكون النظام أثناء التشغيل',
  'settings.description.general.preventSystemSleep':
    'منع سكون النظام أثناء بث ردود النموذج أو تنفيذ الأدوات في Qwen Code.',
  'settings.label.review.attribution': 'الإسناد: المراجعة',
  'settings.description.review.attribution':
    'تذييل الردود والتعليقات المنشورة على GitHub ببيان النموذج وإصدار CLI عند تشغيل /review. ينطبق في نطاقات User وSystem وSystemDefaults فقط.',
  'settings.label.review.effort': 'الجهد الافتراضي: المراجعة',
  'settings.description.review.effort':
    'مستوى الجهد الافتراضي للأمر /review عند عدم تحديد --effort. القيمة "auto" تستخدم high لطلبات السحب وmedium للتغييرات المحلية.',
  'settings.option.review.effort.auto':
    'تلقائي (high لطلبات السحب، medium للمحلي)',
  'settings.option.review.effort.low': 'منخفض',
  'settings.option.review.effort.medium': 'متوسط',
  'settings.option.review.effort.high': 'مرتفع',
  'settings.label.review.comment': 'نشر التعليقات افتراضياً: المراجعة',
  'settings.description.review.comment':
    'التعامل مع كل /review لطلب سحب كما لو أن --comment محدد ونشر النتائج تلقائياً.',
  'settings.label.review.severityFloor': 'الحد الأدنى لخطورة النشر: المراجعة',
  'settings.description.review.severityFloor':
    'أدنى مستوى خطورة يُنشر على GitHub عند تشغيل /review دون --severity-floor.',
  'settings.option.review.severityFloor.auto':
    'تلقائي (Critical فقط بعد الجولة 6)',
  'settings.option.review.severityFloor.critical': 'Critical فقط (كل جولة)',
  'settings.option.review.severityFloor.suggestion': 'Suggestion و Critical',
  'settings.label.review.reverseAuditRounds':
    'الحد الأقصى لجولات التدقيق العكسي: المراجعة',
  'settings.description.review.reverseAuditRounds':
    'تخفيض الحد الأقصى لجولات حلقة التدقيق العكسي في المراجعات عالية الجهد.',
  'settings.label.output.showTimestamps': 'إظهار الطوابع الزمنية',
  'settings.description.output.showTimestamps':
    'عرض الطابع الزمني [HH:MM:SS] قبل كل رد من المساعد.',
  'settings.label.review.sandbox': 'عزل الكود المُراجَع في بيئة عزل: المراجعة',
  'settings.description.review.sandbox':
    'تشغيل أوامر المستودع أثناء المراجعة داخل حاوية أو Linux `bwrap` (جلب الحزم عبر الشبكة مع `--ignore-scripts` ثم تشغيل سكربتات التثبيت دون اتصال) بدلاً من بيئتك المباشرة التي تورّث بيانات اعتماد النموذج وGitHub.',
  'settings.option.review.sandbox.off': 'معطّل (تشغيل الكود مباشرة)',
  'settings.option.review.sandbox.auto':
    'تلقائي (حاوية أو Linux bwrap عند توفرهما)',
  'settings.option.review.sandbox.required':
    'إلزامي (عدم التشغيل خارج بيئة العزل)',
  'settings.label.review.approachRounds': 'عتبة جولات تلميح النهج: المراجعة',
  'settings.description.review.approachRounds':
    'عدد جولات المراجعة قبل السماح بإضافة ملاحظة حول اتجاه التغيير نفسه بدلاً من الرقعة الحالية.',
  'settings.label.ui.theme': 'السمة',
  'settings.description.ui.theme': 'سمة الألوان لواجهة المستخدم.',
  'settings.invalidBrandName': 'الحد الأقصى 80 حرفًا.',
  'settings.invalidBrandLogoPath':
    'استخدم تنسيق brand/team.svg. ابدأ اسم الملف بحرف لاتيني أو رقم، واستخدم فقط A–Z وa–z و0–9 و- و_.',
  'settings.label.ui.brand.name': 'اسم العلامة التجارية',
  'settings.description.ui.brand.name':
    'الاسم المعروض في Web Shell (حتى 80 حرفًا). أفرغ الحقل لاستعادة الاسم الافتراضي.',
  'settings.label.ui.brand.logoPath': 'شعار العلامة التجارية',
  'settings.description.ui.brand.logoPath':
    'أدخل مسارًا مثل brand/team.svg. يجب أن يكون ملف SVG بحجم لا يتجاوز 32 KiB وأن يوضع مباشرة في مجلد brand/ بجوار ملف إعدادات المستخدم على الخادم. أفرغ الحقل لاستعادة الشعار الافتراضي.',
  'settings.label.ui.allowedApprovalModes': 'أوضاع الموافقة في Web Shell',
  'settings.description.ui.allowedApprovalModes':
    'يعرض Web Shell افتراضيًا الأوضاع default وauto-edit وauto وyolo. تخفي القائمة الفارغة ([]) كل الخيارات. لإعدادات المضيف الأولوية وتُتجاهل إعدادات مساحة العمل. يقتصر التأثير على الخيارات المعروضة ولا يتغير الوضع الحالي أو صلاحيات الخادم.',
  'settings.label.worktree.defaultForNewSessions':
    'استخدام شجرة عمل افتراضيًا للجلسات الجديدة',
  'settings.description.worktree.defaultForNewSessions':
    'في مساحات عمل Git الموثوقة، ينشئ Web Shell افتراضيًا شجرة عمل معزولة عند إرسال الرسالة الأولى. عطّل هذا الخيار لاستخدام الفرع الحالي افتراضيًا. لا يؤثر ذلك في اختيار الوضع يدويًا أو في واجهة برمجة تطبيقات الخدمة الخلفية.',
  'settings.label.ui.hideTips': 'إخفاء النصائح',
  'settings.description.ui.hideTips': 'إخفاء تلميحات المساعدة من الواجهة.',
  'settings.label.ui.enableWelcomeBack': 'إظهار نافذة الترحيب بالعودة',
  'settings.description.ui.enableWelcomeBack':
    'إظهار نافذة الترحيب بالعودة عند الرجوع إلى مشروع له سجل محادثات.',
  'settings.label.ui.enableUserFeedback': 'تفعيل ملاحظات المستخدم',
  'settings.description.ui.enableUserFeedback':
    'عرض نموذج تقييم اختياري بعد الردود للمساعدة في تحسين Qwen Code.',
  'settings.label.ui.enableFollowupSuggestions': 'تفعيل اقتراحات المتابعة',
  'settings.description.ui.enableFollowupSuggestions':
    followupRecapMessages.ar.enabled,
  'settings.label.ui.followupSuggestionCount': 'عدد اقتراحات المتابعة',
  'settings.description.ui.followupSuggestionCount':
    followupRecapMessages.ar.count,
  'settings.label.ui.compactMode': 'الوضع المضغوط',
  'settings.description.ui.compactMode':
    'مهجور: العرض المضغوط مفعّل دائماً في كل من TUI وWeb Shell.',
  'settings.label.ui.shellOutputMaxLines': 'الحد الأقصى لأسطر مخرجات الصدفة',
  'settings.description.ui.shellOutputMaxLines':
    'أقصى عدد أسطر لمخرجات الصدفة المعروضة مباشرة؛ 0 لعرض المخرجات كاملة.',
  'settings.label.ui.disableWorkflowKeywordTrigger':
    'تعطيل التشغيل التلقائي بكلمة workflow',
  'settings.description.ui.disableWorkflowKeywordTrigger':
    'عند التفعيل، لن يوجّه ذكر كلمة workflow في الموجه هذه الجولة تلقائياً نحو أداة Workflow.',
  'settings.label.ui.showStatusInTitle': 'إظهار الحالة في شريط العنوان',
  'settings.description.ui.showStatusInTitle':
    'عرض اسم جلسة Qwen Code وحالتها في عنوان نافذة الطرفية.',
  'settings.label.ui.showResponseTokensPerSecond':
    'إظهار الرموز/ثانية في الاستجابة',
  'settings.label.ui.accessibility.enableLoadingPhrases':
    'تفعيل عبارات التحميل',
  'settings.description.ui.accessibility.enableLoadingPhrases':
    'عرض عبارات التحميل الدوّارة. أوقفه لإخفاء العبارات المدمجة وعبارات المضيف.',
  'settings.description.ui.showResponseTokensPerSecond':
    'عرض تقدير مباشر لمعدل الرموز في الثانية بجانب عداد الرموز أثناء البث.',
  'settings.label.ui.showModelHealth': 'إظهار حالة النماذج',
  'settings.description.ui.showModelHealth':
    'عرض مؤشرات صحة النماذج الأخيرة في قائمة اختيار النموذج في Web Shell.',
  'settings.label.ui.showModelChannels': 'إظهار قنوات النماذج',
  'settings.description.ui.showModelChannels':
    'عرض بصمات القنوات والأسماء المستعارة المحلية والملاحظات الأخيرة في قائمة اختيار النموذج في Web Shell.',
  'settings.label.ui.showToolCallDetails': 'إظهار تفاصيل استدعاءات الأدوات',
  'settings.description.ui.showToolCallDetails':
    'عرض وسائط ونتائج الأدوات مضمّنة. عند إيقافه تظهر الاستدعاءات العادية كملخص من سطر واحد.',
  'settings.label.ui.sidebar.showResourceStrip':
    'شريط الموارد في الشريط الجانبي',
  'settings.description.ui.sidebar.showResourceStrip':
    'تثبيت شريط مدمج لحمل الخادم والذاكرة والقرص أعلى الشريط الجانبي حتى في الحالة السليمة.',
  'settings.label.privacy.usageStatisticsEnabled': 'تفعيل إحصائيات الاستخدام',
  'settings.description.privacy.usageStatisticsEnabled':
    'السماح بجمع إحصائيات الاستخدام.',
  'settings.label.fastModel': 'النموذج السريع',
  'settings.description.fastModel':
    'نموذج لتوليد الاقتراحات والتنفيذ التخميني. اتركه فارغاً لاستخدام النموذج الرئيسي.',
  'settings.label.visionModel': 'نموذج الرؤية',
  'settings.description.visionModel':
    'نموذج بقدرات صور يُستخدم لجسر الرؤية. اتركه فارغاً للاختيار التلقائي.',
  'settings.label.modelFallbacks': 'نماذج الاحتياط',
  'settings.description.modelFallbacks':
    'قائمة معرّفات النماذج الاحتياطية مفصولة بفواصل (حتى 3) عند مواجهة أخطاء السعة في النموذج الرئيسي.',
  'settings.label.model.reasoningEffort': 'جهد الاستدلال الافتراضي',
  'settings.description.model.reasoningEffort':
    'ينطبق على النماذج التي لم يُحفظ لها مستوى جهد خاص. يطابق كل مزوّد القيمة مع مستوى يدعمه. اتركه دون ضبط لاستخدام القيمة الافتراضية للنموذج أو المزوّد.',
  'settings.option.model.reasoningEffort.low': 'منخفض',
  'settings.option.model.reasoningEffort.medium': 'متوسط',
  'settings.option.model.reasoningEffort.high': 'مرتفع',
  'settings.option.model.reasoningEffort.xhigh': 'مرتفع جداً',
  'settings.option.model.reasoningEffort.max': 'الأقصى',
  'settings.label.mcpServers': 'خوادم MCP',
  'settings.description.mcpServers': 'تهيئة خوادم MCP.',
  'settings.label.advisorMaxUses': 'حد استدعاءات المستشار بالجلسة',
  'settings.description.advisorMaxUses':
    'أقصى عدد من طلبات المستشار الأصلية لكل جلسة (0 يعني بلا حد).',
  'settings.label.context.autoCompactThreshold': 'حد الضغط التلقائي',
  'settings.description.context.autoCompactThreshold':
    'الحد الأعلى لضغط السياق تلقائيًا، من 1٪ (0.01) إلى 100٪ (1). القيمة الافتراضية 85٪ (0.85). قد يبدأ الضغط مبكرًا في نوافذ السياق الصغيرة لترك مساحة للملخص.',
  'settings.label.context.fileFiltering.respectGitIgnore': 'احترام .gitignore',
  'settings.description.context.fileFiltering.respectGitIgnore':
    'احترام ملفات .gitignore أثناء البحث.',
  'settings.label.context.fileFiltering.respectQwenIgnore':
    'احترام .qwenignore',
  'settings.description.context.fileFiltering.respectQwenIgnore':
    'احترام ملفات .qwenignore أثناء البحث.',
  'settings.label.context.fileFiltering.enableFuzzySearch':
    'تفعيل البحث الضبابي',
  'settings.description.context.fileFiltering.enableFuzzySearch':
    'استخدام البحث الضبابي عند البحث عن الملفات.',
  'settings.label.tools.toolSearch.enabled': 'تفعيل ToolSearch',
  'settings.description.tools.toolSearch.enabled':
    'عند التفعيل، تفحص الأدوات المؤجلة مخططها عبر ToolSearch قبل استدعائها عبر ToolCall للحفاظ على استقرار قائمة الأدوات وذاكرة الموجه.',
  'settings.label.tools.toolSearch.threshold':
    'عتبة التحميل المسبق للأدوات المؤجلة (%)',
  'settings.description.tools.toolSearch.threshold':
    'نسبة نافذة السياق المخصصة للتحميل المسبق للأدوات المؤجلة عند بدء الجلسة.',
  'settings.label.tools.webSearch.enabled': 'تفعيل WebSearch',
  'settings.description.tools.webSearch.enabled':
    'تعطيل أو تفعيل أداة web_search المدمجة للبحث على الويب.',
  'settings.label.tools.webSearch.model': 'نموذج البحث',
  'settings.description.tools.webSearch.model':
    'محدّد نموذج مسار البحث الصريح ("modelId" أو "authType:modelId").',
  'settings.label.tools.webSearch.webExtractor': 'فتح صفحات نتائج البحث',
  'settings.description.tools.webSearch.webExtractor':
    'السماح لوكيل البحث بفتح صفحات النتائج وقراءتها لدعم الإجابات بالأدلة.',
  'settings.label.tools.webSearch.timeoutMs': 'مهلة البحث (مللي ثانية)',
  'settings.description.tools.webSearch.timeoutMs':
    'الميزانية الزمنية الإجمالية لاستدعاء web_search بالمللي ثانية (الافتراضي 120000، الحد الأقصى 600000).',
  'settings.label.tools.webSearch.maxPerSession':
    'الحد الأقصى لعمليات البحث في الجلسة',
  'settings.description.tools.webSearch.maxPerSession':
    'أقصى عدد استدعاءات web_search في جلسة واحدة (الافتراضي 200، الحد الأقصى 10000).',
  'settings.label.tools.listDirectory.enabled': 'تفعيل ListDirectory',
  'settings.description.tools.listDirectory.enabled':
    'تفعيل أداة list_directory المدمجة لسرد محتويات المجلدات.',
  'settings.label.tools.mode': 'وضع استدعاء الأدوات',
  'settings.description.tools.mode':
    'استدعاء مباشر، أو بيئة مستقلة لكل exec، أو REPL للجلسة الرئيسية. الوضعان الآمن والمجرّد يستخدمان الاستدعاء المباشر.',
  'settings.option.tools.mode.direct': 'استدعاء مباشر',
  'settings.option.tools.mode.code_mode': 'وضع الكود',
  'settings.option.tools.mode.repl': 'REPL مستمر',
  'settings.label.tools.todoWrite.enabled': 'تفعيل Todo Write',
  'settings.description.tools.todoWrite.enabled':
    'تفعيل أداة todo_write المدمجة وإرشاداتها في موجه النظام.',
  'settings.label.tools.workflowsEnabled': 'سير العمل الديناميكي',
  'settings.description.tools.workflowsEnabled':
    'تفعيل أداة Workflow التي تتيح للنموذج كتابة سكربتات لتنسيق عدة وكلاء فرعيين على التوازي.',
  'settings.label.tools.lspEnabled': 'ذكاء الكود LSP',
  'settings.description.tools.lspEnabled':
    'تجريبي. تفعيل خدمات ذكاء الكود LSP دون الراية ‎--experimental-lsp.',
  'settings.label.tools.workflowSizeGuideline':
    'إرشاد حجم سير العمل الديناميكي',
  'settings.description.tools.workflowSizeGuideline':
    'الإرشاد المقترح لعدد الوكلاء في مسارات العمل الديناميكية.',
  'settings.option.tools.workflowSizeGuideline.small': 'صغير (أقل من 5 وكلاء)',
  'settings.option.tools.workflowSizeGuideline.medium':
    'متوسط (أقل من 15 وكيلاً)',
  'settings.option.tools.workflowSizeGuideline.large':
    'كبير (أقل من 50 وكيلاً)',
  'settings.option.tools.workflowSizeGuideline.unrestricted': 'غير مقيّد',
  'settings.label.tools.workflowNameOnly': 'السماح بسير العمل المسمّى فقط',
  'settings.description.tools.workflowNameOnly':
    'تقييد النموذج بتشغيل مسارات العمل المحفوظة والموسّعة بالاسم فقط.',
  'settings.label.tools.shell.enableInteractiveShell': 'الصدفة التفاعلية (PTY)',
  'settings.description.tools.shell.enableInteractiveShell':
    'استخدام node-pty لتوفير تجربة صدفة تفاعلية.',
  'settings.label.policy.permissionStrategy': 'استراتيجية تنسيق الأذونات',
  'settings.description.policy.permissionStrategy':
    'كيفية حسم طلبات الأذونات عند اتصال عدة عملاء. يتطلب إعادة تشغيل الخادم الخفي.',
  'settings.option.policy.permissionStrategy.first-responder': 'أول مستجيب',
  'settings.option.policy.permissionStrategy.designated': 'العميل المعيّن',
  'settings.option.policy.permissionStrategy.consensus': 'نصاب التوافق',
  'settings.option.policy.permissionStrategy.local-only': 'المحلي فقط',
  'settings.label.serve.maxSessions': 'الحد الأقصى للجلسات المتزامنة',
  'settings.description.serve.maxSessions':
    'الحد الأقصى للجلسات النشطة معاً في مساحة العمل الواحدة (0 بلا حد).',
  'settings.label.experimental.cron': 'تفعيل أدوات Cron/Loop',
  'settings.description.experimental.cron':
    'تفعيل أدوات الجدولة داخل الجلسة (cron_create وcron_list وcron_delete).',
  'settings.label.experimental.sessionWorkflow':
    'سير عمل الجلسة: التخطيط والمراجعة',
  'settings.description.experimental.sessionWorkflow':
    'إظهار مخطط سير العمل في الجلسة وعرض وضع التخطيط كخطة ومراجعة.',
  'settings.label.experimental.emitToolUseSummaries': 'ملخصات استخدام الأدوات',
  'settings.description.experimental.emitToolUseSummaries':
    'توليد وسم مختصر بالذكاء الاصطناعي بعد كل دفعة أدوات. يتطلب تهيئة نموذج سريع.',
  'settings.label.experimental.sessionWriterLease':
    'تفعيل عقد الكتابة لجلسات ACP',
  'settings.description.experimental.sessionWriterLease':
    'تفعيل قفل الكتابة عبر العمليات لجلسات ACP والـ daemon المحفوظة.',
  'settings.label.experimental.agentTeam': 'تفعيل فريق الوكلاء',
  'settings.description.experimental.agentTeam':
    'تفعيل أدوات تعاون فرق الوكلاء التجريبية (team_create وsend_message وغيرها).',
  'settings.label.experimental.agentCollaboration': 'تفعيل تعاون الوكلاء',
  'settings.description.experimental.agentCollaboration':
    'تفعيل تعاون وكلاء مساحة العمل الدائمين عبر خيوط المهام المشتركة (تجريبي).',
  'settings.label.experimental.streamingToolDispatch':
    'إرسال الأدوات أثناء البث',
  'settings.description.experimental.streamingToolDispatch':
    'تشغيل أدوات القراءة المحلية المؤهلة على نواة ناقل الأحداث فور اكتمال كل استدعاء في OpenAI Responses (response.output_item.done) دون انتظار انتهاء بث النموذج بالكامل.',
  'settings.label.experimental.artifact': 'تفعيل المخرجات (Artifacts)',
  'settings.description.experimental.artifact':
    'تفعيل أداة نشر وعرض المخرجات التفاعلية في الجلسات.',
  'settings.label.experimental.liveVoice.enabled': 'الصوت المباشر Live Voice',
  'settings.description.experimental.liveVoice.enabled':
    'تفعيل محادثة الصوت المباشر التجريبية في Web Shell على macOS.',
  'settings.label.experimental.liveVoice.shortcut':
    'اختصار الصوت المباشر العام',
  'settings.description.experimental.liveVoice.shortcut':
    'مفتاح الاختصار العام المسجّل عبر Qwen Live Host.',
  'settings.label.goals.modelProposed': 'أهداف مقترحة من النموذج',
  'settings.description.goals.modelProposed':
    'التحكم بأداة propose_goal التي تتيح للنموذج اقتراح هدف جلسة لموافقتك.',
  'settings.option.goals.modelProposed.alwaysAsk': 'السؤال دائماً',
  'settings.option.goals.modelProposed.disabled': 'معطّل',
  'settings.label.omni.enabled': 'تفعيل تسليم وسائط Omni',
  'settings.description.omni.enabled':
    'تفعيل خط أنابيب وسائط Omni لرفع الوسائط وتمريرها عبر عناوين oss:// بدلاً من base64.',
  'settings.label.agents.arena.preserveArtifacts': 'الاحتفاظ بمخرجات الساحة',
  'settings.description.agents.arena.preserveArtifacts':
    'الاحتفاظ بأشجار العمل وملفات الحالة لجلسات Arena بعد انتهاء الجلسة.',
  'settings.label.worktree.cleanArchived': 'تنظيف أشجار عمل الجلسات المؤرشفة',
  'settings.description.worktree.cleanArchived':
    'عند التفعيل مع تعيين worktree.maxRetained إلى 0، تستمر عمليات التنظيف في إزالة أشجار العمل المؤهلة للجلسات المؤرشفة. تظل الجلسات المثبتة والمرتبطة بـ cron والجلسات التي تملك طلب سحب مفتوحًا (غير المراجعات) محمية. تبقى أشجار عمل الجلسات النشطة دون تغيير عندما يكون worktree.maxRetained = 0. لا تأثير له عندما يكون worktree.maxRetained أكبر من 0 حيث تُستعاد أشجار العمل المؤرشفة بالفعل.',
};
