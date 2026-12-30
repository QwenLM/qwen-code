/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildUnderTest } from '../child-under-test.js';

const CLI = fileURLToPath(new URL('../../../../dist/cli.js', import.meta.url));

/** `qwen --acp`, from the bundle. */
const legacyCli: ChildUnderTest = {
  name: 'legacy-cli',
  async launch({
    home,
    modelBaseUrl,
    videoBaseUrl,
    promptHook,
    toolHook,
    env,
  }) {
    const qwenHome = path.join(home, '.qwen');
    await mkdir(qwenHome, { recursive: true });
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
        tools: { workflowsEnabled: true, approvalMode: 'default' },
        experimental: { agentTeam: true },
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: promptHook }] },
          ],
          PostToolUse: [{ hooks: [{ type: 'command', command: toolHook }] }],
        },
        modelProviders: {
          openai: [
            {
              id: 'other-fake-model',
              baseUrl: modelBaseUrl,
              envKey: 'OPENAI_API_KEY',
            },
            {
              id: 'fake-video-model',
              videoOnly: true,
              videoProtocol: 'openai-videos',
              baseUrl: videoBaseUrl,
              envKey: 'OPENAI_API_KEY',
            },
          ],
        },
        videoModel: 'fake-video-model',
      }),
    );
    return {
      command: process.execPath,
      args: [CLI, '--acp'],
      env: {
        ...env,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: modelBaseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_USAGE_STATISTICS_ENABLED: 'false',
      },
    };
  },
  toolCalls: {
    readFile: (input) => ({
      name: 'read_file',
      input: { file_path: input.path },
    }),
    createFile: (input) => ({
      name: 'write_file',
      input: { file_path: input.path, content: input.content },
    }),
    runInBackground: ({ command }) => ({
      name: 'run_shell_command',
      input: { command, is_background: true },
    }),
    generateVideo: ({ prompt }) => ({
      name: 'video_gen',
      input: { operation: 'text', prompt },
    }),
    promptLater: (input) => ({ name: 'cron_create', input: { ...input } }),
    scheduleTask: (input) => ({
      name: 'cron_create',
      input: { ...input, durable: true, sessionMode: 'current' },
    }),
    giveTitle: (input) => ({ name: 'respond_in_schema', input }),
    giveAgent: (input) => ({ name: 'respond_in_schema', input }),
    giveImportPlan: ({ items }) => ({
      name: 'respond_in_schema',
      input: { items },
    }),
    useSkill: ({ name }) => ({ name: 'skill', input: { skill: name } }),
    startAgent: ({ background, ...input }) => ({
      name: 'agent',
      input: { ...input, run_in_background: background },
    }),
    createTeam: ({ name }) => ({
      name: 'team_create',
      input: { team_name: name },
    }),
    startTeammate: ({ name, prompt }) => ({
      name: 'agent',
      input: { name, prompt, description: `Starts ${name}` },
    }),
    createSubSession: (input) => ({ name: 'create_sub_session', input }),
    listSubSessions: () => ({ name: 'list_sub_sessions', input: {} }),
    waitForSubSessions: (input) => ({ name: 'wait_sub_sessions', input }),
    readSession: ({ sessionId, cursor }) => ({
      name: 'read_session',
      input: { session_id: sessionId, cursor },
    }),
    endWatch: ({ pr }) => ({
      name: 'autofix_pr',
      input: { command: 'cleanup', pr },
    }),
    addSource: ({ title, url }) => ({
      name: 'record_source',
      input: { title, locator: { type: 'url', url } },
    }),
    captureScreen: () => ({ name: 'capture_screen_context', input: {} }),
    listThreads: (input) => ({ name: 'list_threads', input }),
    speak: (input) => ({ name: 'speak_to_user', input }),
  },
  unsupported: {},
};

export default legacyCli;
