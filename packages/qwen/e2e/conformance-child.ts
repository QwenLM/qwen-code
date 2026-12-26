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
  SERVE_CONTROL_EXT_METHODS,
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
    return {
      command: process.execPath,
      args: [CLI, '--acp'],
      env: { ...env, QWEN_TELEMETRY_DISABLED: '1' },
    };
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
    },
    childToDaemonNotifications: {
      [ACTIVE_WORK_NOTIFICATION_METHOD]: NOT_YET,
      [CHILD_NOTIFICATIONS.lastUserPrompt]: NOT_YET,
    },
  },
};

export default child;
