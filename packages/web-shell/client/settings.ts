/** Stable presentation aliases; schema paths are private implementation details. */
export const OUTPUT_LANGUAGE_SETTING_KEY = 'general.outputLanguage';
export const PR_WATCH_ACTIONS_SETTING_KEY = 'serve.sessionPrWatch.actions';

const SETTING_KEYS = {
  'setting:auto-update': 'general.enableAutoUpdate',
  'setting:session-recap': 'general.showSessionRecap',
  'setting:session-recap-away-threshold':
    'general.sessionRecapAwayThresholdMinutes',
  'setting:cleanup-period': 'general.cleanupPeriodDays',
  'setting:git-commit-co-author': 'general.gitCoAuthor.commit',
  'setting:git-pr-co-author': 'general.gitCoAuthor.pr',
  'setting:language': 'general.language',
  'setting:output-language': 'general.outputLanguage',
  'setting:display-language': 'general.displayLanguage',
  'setting:prevent-system-sleep': 'general.preventSystemSleep',
  'setting:review-attribution': 'review.attribution',
  'setting:review-sandbox': 'review.sandbox',
  'setting:review-effort': 'review.effort',
  'setting:review-comment': 'review.comment',
  'setting:review-severity-floor': 'review.severityFloor',
  'setting:review-reverse-audit-rounds': 'review.reverseAuditRounds',
  'setting:review-approach-rounds': 'review.approachRounds',
  'setting:timestamps': 'output.showTimestamps',
  'setting:theme': 'ui.theme',
  'setting:brand-name': 'ui.brand.name',
  'setting:brand-logo-path': 'ui.brand.logoPath',
  'setting:hide-tips': 'ui.hideTips',
  'setting:allowed-approval-modes': 'ui.allowedApprovalModes',
  'setting:auto-stage1-model': 'permissions.autoMode.classifier.stage1Model',
  'setting:auto-stage2-model': 'permissions.autoMode.classifier.stage2Model',
  'setting:auto-stage1-timeout':
    'permissions.autoMode.classifier.timeouts.stage1Ms',
  'setting:auto-stage2-timeout':
    'permissions.autoMode.classifier.timeouts.stage2Ms',
  'setting:auto-allow-hints': 'permissions.autoMode.hints.allow',
  'setting:auto-soft-deny-hints': 'permissions.autoMode.hints.softDeny',
  'setting:auto-hard-deny-hints': 'permissions.autoMode.hints.hardDeny',
  'setting:reasoning-effort': 'model.reasoningEffort',
  'setting:worktree-default-for-new-sessions': 'worktree.defaultForNewSessions',
  'setting:workflow-keyword-trigger': 'ui.disableWorkflowKeywordTrigger',
  'setting:status-in-title': 'ui.showStatusInTitle',
  'setting:response-speed': 'ui.showResponseTokensPerSecond',
  'setting:followup-suggestions': 'ui.enableFollowupSuggestions',
  'setting:followup-suggestion-count': 'ui.followupSuggestionCount',
  'setting:tool-call-details': 'ui.showToolCallDetails',
  'setting:shell-output-limit': 'ui.shellOutputMaxLines',
  'setting:sidebar-pr-watches': 'ui.sidebar.showPrWatches',
  'setting:sidebar-goals': 'ui.sidebar.showGoals',
  'setting:sidebar-artifacts': 'ui.sidebar.showArtifacts',
  'setting:sidebar-resource-strip': 'ui.sidebar.showResourceStrip',
  'setting:model-health': 'ui.showModelHealth',
  'setting:model-channels': 'ui.showModelChannels',
  'setting:usage-statistics': 'privacy.usageStatisticsEnabled',
  'setting:new-session-model': 'serve.newSessionModel',
  'setting:sub-session-model': 'serve.subSessionModel',
  'setting:new-session-effort': 'serve.newSessionEffort',
  'setting:sub-session-effort': 'serve.subSessionEffort',
  'setting:fast-model': 'fastModel',
  'setting:compaction-model': 'compactionModel',
  'setting:advisor-model': 'advisorModel',
  'setting:advisor-session-call-limit': 'advisorMaxUses',
  'setting:vision-model': 'visionModel',
  'setting:vision-bridge-timeout': 'visionBridgeTimeoutMs',
  'setting:model-fallbacks': 'modelFallbacks',
  'setting:respect-git-ignore': 'context.fileFiltering.respectGitIgnore',
  'setting:respect-qwen-ignore': 'context.fileFiltering.respectQwenIgnore',
  'setting:fuzzy-file-search': 'context.fileFiltering.enableFuzzySearch',
  'setting:auto-compact-threshold': 'context.autoCompactThreshold',
  'setting:code-mode-only': 'tools.mode',
  'setting:web-search': 'tools.webSearch.enabled',
  'setting:web-search-model': 'tools.webSearch.model',
  'setting:web-extractor': 'tools.webSearch.webExtractor',
  'setting:web-search-timeout': 'tools.webSearch.timeoutMs',
  'setting:web-search-limit': 'tools.webSearch.maxPerSession',
  'setting:tool-search': 'tools.toolSearch.enabled',
  'setting:tool-search-threshold': 'tools.toolSearch.threshold',
  'setting:list-directory': 'tools.listDirectory.enabled',
  'setting:todo-write': 'tools.todoWrite.enabled',
  'setting:interactive-shell': 'tools.shell.enableInteractiveShell',
  'setting:workflows': 'tools.workflowsEnabled',
  'setting:lsp': 'tools.lspEnabled',
  'setting:workflow-size': 'tools.workflowSizeGuideline',
  'setting:workflow-name-only': 'tools.workflowNameOnly',
  'setting:permission-strategy': 'policy.permissionStrategy',
  'setting:max-sessions': 'serve.maxSessions',
  'setting:pr-watch-actions': 'serve.sessionPrWatch.actions',
  'setting:model-proposed-goals': 'goals.modelProposed',
  'setting:arena-artifacts': 'agents.arena.preserveArtifacts',
  'setting:worktree-root': 'worktree.root',
  'setting:worktree-retention': 'worktree.maxRetained',
  'setting:worktree-clean-archived': 'worktree.cleanArchived',
  'setting:session-workflow': 'experimental.sessionWorkflow',
  'setting:goal-stages': 'experimental.goalStages',
  'setting:generated-ui': 'experimental.generatedUi',
  'setting:scheduled-tasks': 'experimental.cron',
  'setting:session-writer-lease': 'experimental.sessionWriterLease',
  'setting:agent-team': 'experimental.agentTeam',
  'setting:swarm': 'experimental.swarm',
  'setting:agent-collaboration': 'experimental.agentCollaboration',
  'setting:omni-media-delivery': 'omni.enabled',
  'setting:artifacts': 'experimental.artifact',
  'setting:tool-use-summaries': 'experimental.emitToolUseSummaries',
  'setting:mods': 'experimental.mods',
  'setting:streaming-tool-dispatch': 'experimental.streamingToolDispatch',
  'setting:model-availability-tracking':
    'experimental.modelAvailabilityTracking',
  'setting:voice-model': 'voiceModel',
  'setting:dictation-enabled': 'general.voice.enabled',
  'setting:dictation-mode': 'general.voice.mode',
  'setting:dictation-language': 'general.voice.language',
  'setting:image-model': 'imageModel',
  'setting:video-model': 'videoModel',
} as const;

export const SESSION_RECAP_SETTING_KEY = SETTING_KEYS['setting:session-recap'];

export const DICTATION_SETTINGS: ReadonlySet<string> = new Set([
  SETTING_KEYS['setting:dictation-enabled'],
  SETTING_KEYS['setting:dictation-mode'],
  SETTING_KEYS['setting:dictation-language'],
]);

const BUILTIN_IDS = [
  'builtin:chat-width',
  'builtin:chat-noise-mode',
  'builtin:font-size',
  'builtin:appearance',
  'builtin:care-mode',
  'builtin:arrow-key-history',
  'builtin:browser-notifications',
  'builtin:read-aloud',
  'builtin:markdown-selection-actions',
  'builtin:live-setup',
  'builtin:local-control',
  'builtin:connections',
  'builtin:archived-sessions',
  'builtin:workspace-directories',
  'builtin:desktop-conversations',
  'builtin:model-management',
] as const;

export type WebShellSettingItemId =
  | keyof typeof SETTING_KEYS
  | (typeof BUILTIN_IDS)[number];

export const WEB_SHELL_SETTING_ITEM_IDS: readonly WebShellSettingItemId[] = [
  ...(Object.keys(SETTING_KEYS) as Array<keyof typeof SETTING_KEYS>),
  ...BUILTIN_IDS,
];

export interface WebShellSettingsOptions {
  /** Show only these eligible native items; an empty list hides all. Presentation only. */
  includeItems?: readonly WebShellSettingItemId[];
  /** Hide native items, taking precedence over includeItems. Other commands/APIs remain available. */
  excludeItems?: readonly WebShellSettingItemId[];
}

// Predicates run once per rendered row, so each unknown id warns once. The
// library build folds import.meta.env.DEV to false, so gating on it would
// dead-code the diagnostic out of the only artifact hosts install.
const warnedUnknownItemIds = new Set<string>();

function warnUnknownItemIds(options?: WebShellSettingsOptions): void {
  if (!options) return;
  for (const id of [
    ...(options.includeItems ?? []),
    ...(options.excludeItems ?? []),
  ]) {
    if (WEB_SHELL_SETTING_ITEM_IDS.includes(id)) continue;
    if (warnedUnknownItemIds.has(id)) continue;
    warnedUnknownItemIds.add(id);
    console.warn(
      `[web-shell] settings presentation: "${id}" matches no published item id and is ignored; the published ids are exported as WEB_SHELL_SETTING_ITEM_IDS.`,
    );
  }
}

export function isItemVisible(
  id: WebShellSettingItemId,
  options?: WebShellSettingsOptions,
): boolean {
  warnUnknownItemIds(options);
  return (
    (options?.includeItems?.includes(id) ?? true) &&
    !options?.excludeItems?.includes(id)
  );
}

export function isSettingVisible(
  key: string,
  options?: WebShellSettingsOptions,
): boolean {
  warnUnknownItemIds(options);
  // Aliases stay stable across schema renames, so a key may gain a second
  // alias: match every alias, with exclusion winning over inclusion.
  const ids = (
    Object.keys(SETTING_KEYS) as Array<keyof typeof SETTING_KEYS>
  ).filter((id) => SETTING_KEYS[id] === key);
  if (ids.length === 0) return options?.includeItems === undefined;
  if (ids.some((id) => options?.excludeItems?.includes(id))) return false;
  const includeItems = options?.includeItems;
  if (includeItems === undefined) return true;
  return ids.some((id) => includeItems.includes(id));
}
