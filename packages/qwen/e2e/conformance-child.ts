/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CHANNEL_STARTUP_PROFILE_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  GENERATED_UI_STATE_GET_METHOD,
  GENERATED_UI_STATE_SET_METHOD,
  MID_TURN_GOAL_HANDOFF_METHOD,
  MOD_LOG_NOTIFICATION,
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  PERMISSIONS_SET_RULES_METHOD,
  PUBLISH_VIDEO_ARTIFACT_METHOD,
  RESTRICTED_TURN_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SESSION_SOURCES_METHODS,
  TURN_SKILL_LEASE_METHOD,
  WORKFLOW_ANCESTOR_TRUST_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { ChildUnderTest } from '@qwen-code/acp-protocol/conformance/child-under-test.js';
import { fakeProviderSettings, qwen } from './helpers/run-qwen.js';

const NOT_YET = 'not ported yet';

/** This package's `qwen --acp`, for the conformance cases of acp-protocol. */
const child: ChildUnderTest = {
  name: 'qwen-next',
  async launch({ home, modelBaseUrl, env }) {
    const qwenHome = path.join(home, '.qwen');
    await mkdir(qwenHome, { recursive: true });
    const settings = fakeProviderSettings(modelBaseUrl);
    const { fake } = settings['providers'] as { fake: object };
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        ...settings,
        providers: { fake, other: { ...fake, model: 'other-fake-model' } },
        autoMemoryEnabled: true,
        autoMemoryUserScopeEnabled: true,
      }),
    );
    return {
      ...qwen('--acp'),
      env: { ...env, QWEN_TELEMETRY_DISABLED: '1', QWEN_AGENT_TEAMS: '1' },
    };
  },
  toolCalls: {
    readFile: (input) => ({ name: 'Read', input: { file_path: input.path } }),
    createFile: ({ path: file_path, content }) => ({
      name: 'Write',
      input: { file_path, content },
    }),
    runInBackground: (input) => ({
      name: 'Bash',
      input: { command: input.command, run_in_background: true },
    }),
    promptLater: (input) => ({ name: 'CronCreate', input: { ...input } }),
    useSkill: ({ name }) => ({ name: 'Skill', input: { skill: name } }),
    startAgent: ({ background, ...input }) => ({
      name: 'Agent',
      input: { ...input, run_in_background: background },
    }),
    startTeammate: ({ name, prompt }) => ({
      name: 'Agent',
      input: { name, prompt, description: `Starts ${name}` },
    }),
    createSubSession: (input) => ({ name: 'create_sub_session', input }),
    listSubSessions: () => ({ name: 'list_sub_sessions', input: {} }),
    waitForSubSessions: (input) => ({ name: 'wait_sub_sessions', input }),
    readSession: ({ sessionId, cursor }) => ({
      name: 'read_session',
      input: { session_id: sessionId, cursor },
    }),
  },
  unsupported: {
    capabilities: {
      [CHANNEL_STARTUP_PROFILE_META_KEY]: NOT_YET,
      [SESSION_RETIREMENT_RECEIPT_META_KEY]: NOT_YET,
    },
    daemonToChildRequests: {
      [SERVE_CONTROL_EXT_METHODS.sessionCd]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit]:
        NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease]:
        NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionSource]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceChange]:
        'only handles directories and settings kinds yet',
      [SERVE_CONTROL_EXT_METHODS.workspaceReload]:
        'modelPreferencesOnly and generatedUiOnly shortcuts not ported yet',
      [RESTRICTED_TURN_METHOD]: NOT_YET,
      [TURN_SKILL_LEASE_METHOD]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionModelUsage]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionShellHistory]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.sessionLspStatus]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.workspacePreflight]: NOT_YET,
      [PERMISSIONS_SET_RULES_METHOD]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.sessionMessageGroups]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionBranch]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionChapterTitle]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionGenerationStart]:
        'only answers side questions yet',
      [SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionSideTask]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.retryVideoDownload]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.sessionAgents]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.sessionAgentTrace]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate]: NOT_YET,
      [SESSION_SOURCES_METHODS.list]: NOT_YET,
      [SESSION_SOURCES_METHODS.upsert]: NOT_YET,
      [SESSION_SOURCES_METHODS.remove]: NOT_YET,
      [SESSION_SOURCES_METHODS.copy]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionExternalRecord]: NOT_YET,
      [SERVE_STATUS_EXT_METHODS.sessionResources]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.compiledIndexReload]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionModRow]: NOT_YET,
      [GENERATED_UI_STATE_GET_METHOD]: NOT_YET,
      [GENERATED_UI_STATE_SET_METHOD]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionLiveConversation]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript]: NOT_YET,
    },
    childToDaemonRequests: {
      [MID_TURN_GOAL_HANDOFF_METHOD]: NOT_YET,
      [PUBLISH_VIDEO_ARTIFACT_METHOD]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask]: NOT_YET,
      [WORKFLOW_ANCESTOR_TRUST_METHOD]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.updateAutofixWatch]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.liveTaskTool]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.liveSpeakToUser]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.channelDelivery]: NOT_YET,
    },
    childToDaemonNotifications: {
      [CHILD_NOTIFICATIONS.promptSuggestion]: NOT_YET,
      [CHILD_NOTIFICATIONS.recency]: NOT_YET,
      [CHILD_NOTIFICATIONS.recordingDegraded]: NOT_YET,
      [CHILD_NOTIFICATIONS.terminalSequence]: NOT_YET,
      [CHILD_NOTIFICATIONS.mcpBudgetEvent]: NOT_YET,
      [CHILD_NOTIFICATIONS.workspaceGenerationEvent]: NOT_YET,
      [MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD]: NOT_YET,
      [CHILD_NOTIFICATIONS.sourcesChanged]: NOT_YET,
      [CHILD_NOTIFICATIONS.artifactEvent]: NOT_YET,
      [CHILD_NOTIFICATIONS.llmRequestDispatched]: NOT_YET,
      [CHILD_NOTIFICATIONS.prBinding]: NOT_YET,
      [MOD_LOG_NOTIFICATION]: NOT_YET,
    },
  },
  memory: {
    userDir: ({ home }) => path.join(home, '.qwen', 'memory'),
    projectDir: async ({ home }) => {
      const projectsRoot = path.join(home, '.qwen', 'projects');
      const entries = await readdir(projectsRoot, { recursive: true });
      const dirs = entries.filter((entry) => path.basename(entry) === 'memory');
      if (dirs.length !== 1) {
        throw new Error(
          `Expected 1 project memory dir under ${projectsRoot}, found ${dirs.length}`,
        );
      }
      return path.join(projectsRoot, dirs[0]!);
    },
    rememberProposal: (input) =>
      JSON.stringify({
        action: 'create',
        scope: input.scope,
        name: input.name,
        description: input.description,
        type: input.type,
        content: input.content,
      }),
    forgetReply: (ids) => JSON.stringify({ ids }),
    forgetCandidateId: (scope, fileName) => `${scope}/${fileName}`,
  },
};

export default child;
