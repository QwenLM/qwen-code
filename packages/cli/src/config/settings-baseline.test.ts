/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Baselines for moving the settings layer into its own package (#19476): the
// defaults of the settings that exist today, and the bytes of settings files
// the user already has. Both must hold unchanged across the move, so this file
// mocks nothing and imports only modules that move with it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSettings, saveSettings, SettingScope } from './settings.js';
import { getFlattenedSchema } from './settingsUtils.js';

describe('settings schema defaults', () => {
  // A setting added later needs no entry here; a deliberate change to a
  // recorded default or removal of a recorded setting updates its entry.
  it('keeps the default of every recorded setting', () => {
    const schema = getFlattenedSchema();
    const current = Object.fromEntries(
      Object.keys(RECORDED_DEFAULTS).map((key) => [
        key,
        key in schema ? schema[key].default : '(removed)',
      ]),
    );
    expect(current).toStrictEqual(RECORDED_DEFAULTS);
  });
});

// Written by hand, so that a writer that re-serializes the file changes it.
const USER_SETTINGS = [
  '{',
  '  // Comments, layout, key order and unknown keys belong to the user.',
  '  "$version": 4,',
  '  "ui": {',
  '      "theme": "Qwen Light",   // 主题',
  '    "hideTips": true',
  '  },',
  '  "model": { "name": "qwen3-coder-plus" },',
  '  "someUnknownKey": [1, 2,   3],',
  '  "general": {',
  '    "preferredEditor": "vim"',
  '  },',
  '  /* An MCP server */',
  '  "mcpServers": {',
  '    "local": { "command": "node", "args": ["server.js"] }',
  '  }',
  '}',
  '',
].join('\n');

// As Windows editors save it: a byte order mark, CRLF, no final newline.
const WORKSPACE_SETTINGS = [
  '\uFEFF{',
  '\t"$version": 4,',
  '\t"context": {"fileName": "AGENTS.md"},',
  '\t"tools": {',
  '\t\t"exclude": ["run_shell_command"]',
  '\t}',
  '}',
].join('\r\n');

describe('existing settings files', () => {
  let root: string;
  let workspace: string;
  let userFile: string;
  let workspaceFile: string;
  let processEnvironment: NodeJS.ProcessEnv;

  const readTree = (): Record<string, Buffer> => {
    const tree: Record<string, Buffer> = {};
    for (const entry of fs.readdirSync(root, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile()) {
        const file = path.join(entry.parentPath, entry.name);
        tree[path.relative(root, file)] = fs.readFileSync(file);
      }
    }
    return tree;
  };

  const load = () => {
    const settings = loadSettings(workspace);
    // Nothing below may write outside the temporary tree.
    expect(settings.user.path).toBe(userFile);
    expect(settings.workspace.path).toBe(workspaceFile);
    return settings;
  };

  beforeEach(() => {
    processEnvironment = { ...process.env };
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-settings-baseline-')),
    );
    workspace = path.join(root, 'workspace');
    const home = path.join(root, 'qwen-home');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    userFile = path.join(home, 'settings.json');
    workspaceFile = path.join(workspace, '.qwen', 'settings.json');
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(root, 'system', 'settings.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'system', 'system-defaults.json'),
    );
    vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
    vi.stubEnv('QWEN_CODE_SETTINGS_CORRUPTED_PATH', undefined);
    vi.stubEnv('QWEN_CODE_SETTINGS_WAS_RECOVERED', undefined);
    fs.writeFileSync(userFile, USER_SETTINGS);
    fs.writeFileSync(workspaceFile, WORKSPACE_SETTINGS);
  });

  // Loading settings sets process variables of its own; put them all back.
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of Object.keys(process.env)) {
      if (!(key in processEnvironment)) delete process.env[key];
    }
    Object.assign(process.env, processEnvironment);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes nothing when it loads them', () => {
    const before = readTree();

    const settings = load();

    expect(settings.merged.ui?.theme).toBe('Qwen Light');
    expect(settings.merged.context?.fileName).toBe('AGENTS.md');
    expect(readTree()).toEqual(before);
  });

  it('writes back the same bytes when it saves them unchanged', () => {
    const before = readTree();
    const settings = load();

    saveSettings(settings.forScope(SettingScope.User));
    saveSettings(settings.forScope(SettingScope.Workspace));

    expect(readTree()).toEqual(before);
  });

  it('writes back the same bytes when a setting is set to its current value', () => {
    const before = readTree();
    const settings = load();

    settings.setValue(SettingScope.User, 'ui.theme', 'Qwen Light');
    settings.setValue(SettingScope.Workspace, 'context.fileName', 'AGENTS.md');

    expect(readTree()).toEqual(before);
  });
});

// The default of every setting on 2026-12-11, by flattened key.
const RECORDED_DEFAULTS: Record<string, unknown> = {
  advanced: {},
  'advanced.autoConfigureMemory': false,
  'advanced.bugCommand': undefined,
  'advanced.dnsResolutionOrder': undefined,
  'advanced.excludedEnvVars': ['DEBUG', 'DEBUG_MODE'],
  'advanced.runtimeOutputDir': undefined,
  advisorMaxUses: 0,
  advisorModel: '',
  agents: {},
  'agents.allowedGrades': undefined,
  'agents.arena': {},
  'agents.arena.maxRoundsPerAgent': undefined,
  'agents.arena.preserveArtifacts': false,
  'agents.arena.timeoutSeconds': undefined,
  'agents.arena.worktreeBaseDir': undefined,
  'agents.builtin': {},
  'agents.builtin.exploreModel': 'inherit',
  'agents.crossSessionHeldExpiry': '5m',
  'agents.crossSessionInbound': undefined,
  'agents.crossSessionMessaging': true,
  'agents.defaultBackground': true,
  'agents.displayMode': undefined,
  'agents.maxParallelAgents': undefined,
  'agents.maxParallelAgentsByModel': undefined,
  'agents.modelGrades': undefined,
  'agents.swarm': {},
  'agents.team': {},
  artifact: {},
  'artifact.autoOpen': true,
  'artifact.host': {},
  'artifact.host.keyPrefix': 'artifacts',
  'artifact.host.uploadCommand': '',
  'artifact.host.urlTemplate': '',
  'artifact.oss': {},
  'artifact.oss.acl': 'public-read',
  'artifact.oss.bucket': '',
  'artifact.oss.endpoint': '',
  'artifact.oss.keyPrefix': 'artifacts',
  'artifact.oss.publicBaseUrl': '',
  'artifact.publisher': 'local',
  batch: {},
  'batch.authType': undefined,
  'batch.baseUrl': undefined,
  'batch.model': undefined,
  channels: {},
  compactionModel: '',
  context: {},
  'context.autoCompactTokenLimit': undefined,
  'context.autoCompactThreshold': undefined,
  'context.clearContextOnIdle': {},
  'context.clearContextOnIdle.toolResultsNumToKeep': 5,
  'context.clearContextOnIdle.toolResultsThresholdMinutes': 60,
  'context.clearContextOnIdle.toolResultsTotalCharsThreshold': 500000,
  'context.fileFiltering': {},
  'context.fileFiltering.customIgnoreFiles': ['.agentignore', '.aiignore'],
  'context.fileFiltering.enableFuzzySearch': true,
  'context.fileFiltering.enableRecursiveFileSearch': true,
  'context.fileFiltering.respectGitIgnore': true,
  'context.fileFiltering.respectQwenIgnore': true,
  'context.fileName': undefined,
  'context.importFormat': undefined,
  'context.includeDirectories': [],
  'context.loadFromIncludeDirectories': false,
  disableAllHooks: false,
  dualOutput: {},
  'dualOutput.inputFile': undefined,
  'dualOutput.jsonFile': undefined,
  enableDelegatedPromptHooks: false,
  env: {},
  experimental: {},
  'experimental.agentChainLimit': 0,
  'experimental.agentCollaboration': false,
  'experimental.agentTeam': false,
  'experimental.agentTokenBudget': 1000000,
  'experimental.artifact': true,
  'experimental.cron': true,
  'experimental.cronRecurringMaxAgeDays': 7,
  'experimental.emitToolUseSummaries': true,
  'experimental.eventBusAgentLoop': undefined,
  'experimental.generatedUi': true,
  'experimental.liveVoice': {},
  'experimental.liveVoice.apiKey': '',
  'experimental.liveVoice.enabled': false,
  'experimental.liveVoice.endpoint':
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  'experimental.liveVoice.model': 'qwen3.5-omni-plus-realtime',
  'experimental.liveVoice.shortcut': 'Command+E',
  'experimental.liveVoice.voice': 'Tina',
  'experimental.modelAvailabilityTracking': false,
  'experimental.mods': false,
  'experimental.sessionWorkflow': false,
  'experimental.sessionWriterLease': false,
  'experimental.streamingToolDispatch': false,
  'experimental.todoStopGuard': false,
  'experimental.unifiedAgentLoop': undefined,
  fastModel: '',
  general: {},
  'general.batchAutoCollect': true,
  'general.chatRecording': true,
  'general.cleanupPeriodDays': 30,
  'general.debugKeystrokeLogging': false,
  'general.defaultFileEncoding': 'utf-8',
  'general.displayLanguage': 'off',
  'general.enableAutoUpdate': true,
  'general.gitCoAuthor': {
    commit: true,
    pr: true,
  },
  'general.gitCoAuthor.commit': true,
  'general.gitCoAuthor.pr': true,
  'general.language': 'auto',
  'general.notificationMode': 'all',
  'general.outputLanguage': 'auto',
  'general.outputStyle': undefined,
  'general.preferredEditor': undefined,
  'general.preventSystemSleep': true,
  'general.sessionRecapAwayThresholdMinutes': 5,
  'general.showSessionRecap': false,
  'general.terminalBell': true,
  'general.vimMode': false,
  'general.voice': {},
  'general.voice.enabled': false,
  'general.voice.keytermsFile': '',
  'general.voice.language': '',
  'general.voice.mode': 'hold',
  'general.voice.refineTranscript': true,
  goals: {},
  'goals.modelProposed': 'alwaysAsk',
  hooks: {},
  'hooks.FileChanged': [],
  'hooks.InstructionsLoaded': [],
  'hooks.MessageDisplay': [],
  'hooks.Notification': [],
  'hooks.PermissionDenied': [],
  'hooks.PermissionRequest': [],
  'hooks.PostCompact': [],
  'hooks.PostToolBatch': [],
  'hooks.PostToolUse': [],
  'hooks.PostToolUseFailure': [],
  'hooks.PreCompact': [],
  'hooks.PreToolUse': [],
  'hooks.SessionDelete': [],
  'hooks.SessionEnd': [],
  'hooks.SessionStart': [],
  'hooks.Stop': [],
  'hooks.StopFailure': [],
  'hooks.SubagentStart': [],
  'hooks.SubagentStop': [],
  'hooks.TodoCompleted': [],
  'hooks.TodoCreated': [],
  'hooks.UserPromptExpansion': [],
  'hooks.UserPromptSubmit': [],
  ide: {},
  'ide.enabled': false,
  'ide.hasSeenNudge': false,
  imageModel: '',
  mcp: {},
  'mcp.allowed': undefined,
  'mcp.excluded': undefined,
  'mcp.serverCommand': undefined,
  'mcp.toolIdleTimeoutMs': 300000,
  mcpServers: {},
  memory: {},
  'memory.agentMaxTurns': undefined,
  'memory.agentTimeoutMinutes': undefined,
  'memory.autoSkillConfirm': true,
  'memory.enableAutoSkill': false,
  'memory.enableManagedAutoDream': true,
  'memory.enableManagedAutoMemory': true,
  'memory.enableStructuredRecall': false,
  'memory.enableTeamMemory': false,
  'memory.enableTeamMemorySync': false,
  'memory.mem0': undefined,
  model: {},
  'model.baseUrl': undefined,
  'model.catalogRefresh': true,
  'model.chatCompression': undefined,
  'model.enableOpenAILogging': false,
  'model.generationConfig': undefined,
  'model.generationConfig.cacheRetention': undefined,
  'model.generationConfig.cacheRetentionByBlock': undefined,
  'model.generationConfig.contextWindowSize': undefined,
  'model.generationConfig.enableCacheControl': true,
  'model.generationConfig.forceGlobalCacheScope': false,
  'model.generationConfig.imageDetail': undefined,
  'model.generationConfig.maxRetries': undefined,
  'model.generationConfig.retryInitialDelayMs': undefined,
  'model.generationConfig.retryMaxDelayMs': undefined,
  'model.generationConfig.schemaCompliance': 'auto',
  'model.generationConfig.splitToolMedia': true,
  'model.generationConfig.streamIdleTimeoutMs': undefined,
  'model.generationConfig.timeout': undefined,
  'model.generationConfig.toolResultContentFormat': 'parts',
  'model.goalCheckpointTimeoutSeconds': undefined,
  'model.goalMaxActiveMinutes': undefined,
  'model.goalMaxTurns': undefined,
  'model.goalTokenBudget': undefined,
  'model.maxSessionTurns': -1,
  'model.maxSubagentDepth': 5,
  'model.maxToolCalls': -1,
  'model.maxToolCallsPerTurn': undefined,
  'model.maxWallTimeSeconds': -1,
  'model.name': undefined,
  'model.openAILogRetentionDays': 7,
  'model.openAILoggingDir': undefined,
  'model.preferences': undefined,
  'model.reasoningEffort': undefined,
  'model.sessionTokenLimit': undefined,
  'model.skipNextSpeakerCheck': true,
  'model.skipStartupContext': false,
  'model.skipWorkflowUsageWarning': false,
  modelFallbacks: '',
  modelPricing: undefined,
  modelProviders: {},
  omni: {},
  'omni.delivery': {},
  'omni.delivery.upload': {},
  'omni.delivery.upload.apiKeyEnv': '',
  'omni.delivery.upload.baseUrl': '',
  'omni.delivery.upload.model': '',
  'omni.delivery.upload.urlTtlHours': 47,
  'omni.enabled': false,
  'omni.ingestion': {},
  'omni.ingestion.localization': {},
  'omni.ingestion.localization.url': {},
  'omni.ingestion.localization.url.maxFileBytes': 0,
  'omni.memory': {},
  'omni.memory.collection': {},
  'omni.memory.collection.maxInlineTextBytes': 65536,
  'omni.memory.recall': {},
  'omni.memory.recall.active': {},
  'omni.memory.recall.active.maxFilesPerCall': 8,
  'omni.memory.recall.includeHistoricalVersions': false,
  'omni.memory.recall.kinds': [
    'metadata',
    'derived_media',
    'policy_result',
    'execution',
  ],
  'omni.memory.recall.maxEntries': 12,
  'omni.memory.recall.maxTextChars': 24000,
  'omni.memory.recall.mode': 'active',
  'omni.memory.recall.sideQuery': {},
  'omni.memory.recall.sideQuery.maxAttempts': 1,
  'omni.memory.recall.sideQuery.maxCandidateEntries': 100,
  'omni.memory.recall.sideQuery.maxSelectedEntries': 12,
  'omni.memory.recall.sideQuery.model': undefined,
  'omni.memory.recall.sideQuery.timeoutMs': 30000,
  'omni.processing': {},
  'omni.processing.fixedPolicies': {},
  'omni.processing.limits': {},
  'omni.processing.limits.maxArtifactsPerRoot': 256,
  'omni.processing.limits.maxConcurrentResources': 1,
  'omni.processing.limits.maxDerivedBytesPerRoot': 1073741824,
  'omni.processing.limits.maxLineageDepth': 8,
  'omni.processing.limits.maxPolicyRunsPerRoot': 64,
  'omni.processing.limits.maxTransportPasses': 3,
  'omni.processing.limits.reservedOutputTokens': 8192,
  'omni.processing.policyTools': {},
  'omni.processing.transportGuard': {},
  'omni.processing.transportGuard.maxDurationSeconds': 0,
  'omni.processing.transportGuard.maxEstimatedTokens': 0,
  'omni.processing.transportGuard.maxUploadFileBytes': 1073741824,
  'omni.processing.transportGuard.policies': {},
  'omni.storage': {},
  'omni.storage.maxTotalBytes': 21474836480,
  'omni.storage.quarantine': {},
  'omni.storage.quarantine.maxBytes': 5368709120,
  'omni.storage.quarantine.retentionDays': 7,
  'omni.storage.retentionDays': 14,
  outboundCorrelation: undefined,
  output: {},
  'output.format': 'text',
  'output.showTimestamps': false,
  permissions: {},
  'permissions.allow': undefined,
  'permissions.ask': undefined,
  'permissions.autoMode': {},
  'permissions.autoMode.classifier': {},
  'permissions.autoMode.classifier.thinking': {},
  'permissions.autoMode.classifier.thinking.stage2Enabled': false,
  'permissions.autoMode.classifier.timeouts': {},
  'permissions.autoMode.classifier.timeouts.stage1Ms': undefined,
  'permissions.autoMode.classifier.timeouts.stage2Ms': undefined,
  'permissions.autoMode.classifyAllShell': false,
  'permissions.autoMode.environment': undefined,
  'permissions.autoMode.hints': {},
  'permissions.autoMode.hints.allow': undefined,
  'permissions.autoMode.hints.deny': undefined,
  'permissions.autoMode.hints.hardDeny': undefined,
  'permissions.autoMode.hints.softDeny': undefined,
  'permissions.autoMode.mcp': {},
  'permissions.autoMode.mcp.forwardArguments': true,
  'permissions.deny': undefined,
  plansDirectory: undefined,
  pluginConfigs: {},
  policy: {},
  'policy.consensusQuorum': undefined,
  'policy.permissionStrategy': 'first-responder',
  privacy: {},
  'privacy.usageStatisticsEnabled': true,
  providerProtocol: {},
  proxy: undefined,
  review: {},
  'review.approachRounds': 0,
  'review.attribution': true,
  'review.comment': false,
  'review.effort': 'auto',
  'review.reverseAuditRounds': 0,
  'review.sandbox': 'off',
  'review.severityFloor': 'auto',
  security: {},
  'security.allowPrivateNetworkHooks': false,
  'security.allowedHttpHookUrls': [],
  'security.allowedInsecureVoiceBaseUrls': [],
  'security.auth': {},
  'security.auth.apiKey': undefined,
  'security.auth.baseUrl': undefined,
  'security.auth.enforcedType': undefined,
  'security.auth.selectedType': undefined,
  'security.auth.useExternal': false,
  'security.folderTrust': {},
  'security.folderTrust.enabled': false,
  serve: {},
  'serve.channels': [],
  'serve.maxConcurrentSubSessionsPerCaller': 16,
  'serve.maxConcurrentSubSessionsTotal': 24,
  'serve.maxSessions': 128,
  'serve.maxSubSessionDepth': 1,
  'serve.sessionPrWatch': {},
  'serve.sessionPrWatch.actions': {},
  'serve.sessionPrWatch.events': [],
  'serve.sessionPrWatch.wakeDormant': true,
  'serve.tokenQr': false,
  skills: {},
  'skills.defaultDisabled': undefined,
  'skills.directories': undefined,
  'skills.disabled': undefined,
  'skills.disabledLevels': undefined,
  'skills.enabled': undefined,
  slashCommands: {},
  'slashCommands.disabled': undefined,
  stopHookBlockingCap: 8,
  telemetry: undefined,
  tools: {},
  'tools.allowed': undefined,
  'tools.approvalMode': 'auto',
  'tools.autoAccept': false,
  'tools.callCommand': undefined,
  'tools.core': undefined,
  'tools.disabled': undefined,
  'tools.discoveryCommand': undefined,
  'tools.eager': undefined,
  'tools.exclude': undefined,
  'tools.executionSandbox': undefined,
  'tools.freeform': false,
  'tools.listDirectory': {},
  'tools.listDirectory.enabled': false,
  'tools.lspEnabled': false,
  'tools.mode': 'direct',
  'tools.readFile': {},
  'tools.readFile.dedupUnchangedReads': true,
  'tools.sandbox': undefined,
  'tools.sandboxImage': undefined,
  'tools.shell': {},
  'tools.shell.defaultTimeoutMs': undefined,
  'tools.shell.enableInteractiveShell': undefined,
  'tools.shell.heartbeatIntervalMs': undefined,
  'tools.shell.pager': undefined,
  'tools.shell.showColor': false,
  'tools.todoWrite': {},
  'tools.todoWrite.enabled': false,
  'tools.toolOutputBatchBudget': 200000,
  'tools.toolSearch': {},
  'tools.toolSearch.enabled': true,
  'tools.toolSearch.threshold': 0,
  'tools.truncateToolOutputLines': 1000,
  'tools.truncateToolOutputThreshold': 25000,
  'tools.useBuiltinRipgrep': true,
  'tools.useRipgrep': true,
  'tools.visible': undefined,
  'tools.webSearch': {},
  'tools.webSearch.allowedHosts': undefined,
  'tools.webSearch.enabled': undefined,
  'tools.webSearch.maxPerSession': undefined,
  'tools.webSearch.model': undefined,
  'tools.webSearch.timeoutMs': undefined,
  'tools.webSearch.webExtractor': true,
  'tools.workflowNameOnly': false,
  'tools.workflowSizeGuideline': 'medium',
  'tools.workflowsEnabled': false,
  ui: {},
  'ui.accessibility': {},
  'ui.accessibility.enableLoadingPhrases': false,
  'ui.accessibility.screenReader': false,
  'ui.allowedApprovalModes': undefined,
  'ui.arrowKeysScrollTranscript': false,
  'ui.autoModeAcknowledged': false,
  'ui.brand': {},
  'ui.brand.logoPath': '',
  'ui.brand.name': '',
  'ui.compactMode': false,
  'ui.customAsciiArt': undefined,
  'ui.customBannerSubtitle': '',
  'ui.customBannerTitle': '',
  'ui.customThemes': {},
  'ui.customWittyPhrases': [],
  'ui.disableWorkflowKeywordTrigger': false,
  'ui.enableCacheSharing': true,
  'ui.enableFollowupSuggestions': true,
  'ui.enableSpeculation': false,
  'ui.enableUserFeedback': true,
  'ui.enableWelcomeBack': true,
  'ui.feedbackLastShownTimestamp': 0,
  'ui.followupSuggestionCount': 1,
  'ui.hideBanner': false,
  'ui.hideBuiltinWorktreeIndicator': false,
  'ui.hideTips': false,
  'ui.hideWindowTitle': false,
  'ui.history': {},
  'ui.history.collapseOnResume': false,
  'ui.history.collapsePreviewCount': 0,
  'ui.mouseTracking': true,
  'ui.renderMode': 'render',
  'ui.shellOutputMaxLines': 5,
  'ui.showCitations': false,
  'ui.showLineNumbers': true,
  'ui.showModelHealth': false,
  'ui.showResponseTokensPerSecond': false,
  'ui.showScrollbar': true,
  'ui.showStatusInTitle': true,
  'ui.showToolCallArgs': false,
  'ui.showToolCallDetails': true,
  'ui.sidebar': {},
  'ui.sidebar.showArtifacts': true,
  'ui.sidebar.showGoals': true,
  'ui.sidebar.showPrWatches': true,
  'ui.sidebar.showResourceStrip': false,
  'ui.statusLine': undefined,
  'ui.theme': 'Qwen Dark',
  'ui.useTerminalBuffer': true,
  verifyPr: {},
  'verifyPr.assetsBranch': undefined,
  'verifyPr.assetsRepo': undefined,
  visionBridgeTimeoutMs: undefined,
  visionModel: '',
  voiceModel: '',
  worktree: {},
  'worktree.defaultForNewSessions': true,
  'worktree.maxRetained': 15,
  'worktree.root': '.qwen/worktrees',
  'worktree.symlinkDirectories': undefined,
};
