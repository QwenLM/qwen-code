/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  ACTIVE_WORK_NOTIFICATION_METHOD,
  CHILD_NOTIFICATIONS,
  MID_TURN_GOAL_HANDOFF_METHOD,
  PROMPT_CANCEL_METHOD,
  PUBLISH_VIDEO_ARTIFACT_METHOD,
  RESTRICTED_TURN_METHOD,
  RETRY_STATUS_NOTIFICATION_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
  START_TURN_METHOD,
  TURN_SKILL_LEASE_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { ChildUnderTest } from '@qwen-code/acp-protocol/conformance/child-under-test.js';
import { CLI, fakeProviderSettings } from './helpers/run-qwen.js';

const NOT_YET = 'not ported yet';

/** This package's `qwen --acp`, for the conformance cases of acp-protocol. */
const child: ChildUnderTest = {
  name: 'qwen-next',
  async launch({ home, modelBaseUrl, env }) {
    const qwenHome = path.join(home, '.qwen');
    await mkdir(qwenHome, { recursive: true });
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify(fakeProviderSettings(modelBaseUrl)),
    );
    return { command: process.execPath, args: [CLI, '--acp'], env };
  },
  toolCalls: {
    readFile: (input) => ({ name: 'Read', input: { file_path: input.path } }),
  },
  unsupported: {
    capabilities: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: NOT_YET,
      [CHANNEL_STARTUP_PROFILE_META_KEY]: NOT_YET,
      [SESSION_RETIREMENT_RECEIPT_META_KEY]: NOT_YET,
    },
    daemonToChildRequests: {
      [SERVE_CONTROL_EXT_METHODS.sessionCd]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionParent]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionSource]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceChange]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceDirectories]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.workspaceReload]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionContinue]: NOT_YET,
      [SERVE_CONTROL_EXT_METHODS.sessionTurnStatus]: NOT_YET,
      [PROMPT_CANCEL_METHOD]: NOT_YET,
      [RESTRICTED_TURN_METHOD]: NOT_YET,
      [SKIP_RETRY_DELAY_EXT_METHOD]: NOT_YET,
      [TURN_SKILL_LEASE_METHOD]: NOT_YET,
    },
    childToDaemonRequests: {
      [MID_TURN_GOAL_HANDOFF_METHOD]: NOT_YET,
      [PUBLISH_VIDEO_ARTIFACT_METHOD]: NOT_YET,
      [START_TURN_METHOD]: NOT_YET,
    },
    childToDaemonNotifications: {
      [ACTIVE_WORK_NOTIFICATION_METHOD]: NOT_YET,
      [CHILD_NOTIFICATIONS.endTurn]: NOT_YET,
      [CHILD_NOTIFICATIONS.lastUserPrompt]: NOT_YET,
      [CHILD_NOTIFICATIONS.promptSuggestion]: NOT_YET,
      [CHILD_NOTIFICATIONS.recency]: NOT_YET,
      [CHILD_NOTIFICATIONS.terminalSequence]: NOT_YET,
      [RETRY_STATUS_NOTIFICATION_METHOD]: NOT_YET,
      [START_TURN_METHOD]: NOT_YET,
    },
  },
};

export default child;
