/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { isSandboxExtMethodAllowed } from './sandbox-guards.js';

describe('ACP execution sandbox guards', () => {
  it('blocks workspace mutations, MCP, hooks, extensions, skills, sources, cd, and file-snapshot methods', () => {
    for (const method of Object.values(SERVE_CONTROL_EXT_METHODS)) {
      if (method.startsWith('qwen/control/workspace/')) {
        expect(isSandboxExtMethodAllowed(method)).toBe(false);
      }
    }
    for (const method of [
      SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
      SERVE_CONTROL_EXT_METHODS.sessionCd,
      SERVE_CONTROL_EXT_METHODS.sessionBranch,
      SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
      SERVE_CONTROL_EXT_METHODS.sessionModRow,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
      SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
      SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
      'qwen/settings/setCoreValue',
      'qwen/settings/setMcpServer',
      'qwen/settings/removeMcpServer',
      'qwen/settings/setHook',
      'qwen/settings/removeHook',
      'qwen/settings/setExtensionSetting',
      'qwen/settings/setMemory',
      'qwen/skills/install',
      'qwen/skills/delete',
      'qwen/skills/setEnabled',
      'qwen/session/sources/copy',
      'qwen/session/mcp-app/call',
    ]) {
      expect(isSandboxExtMethodAllowed(method)).toBe(false);
    }
  });

  it('allows safe read-only, session lifecycle, permission, and conversation-rewind methods', () => {
    for (const method of [
      SERVE_CONTROL_EXT_METHODS.sessionClose,
      SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
      SERVE_CONTROL_EXT_METHODS.sessionRewind,
      SERVE_CONTROL_EXT_METHODS.sessionTitle,
      SERVE_CONTROL_EXT_METHODS.sessionContinue,
      SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      SERVE_STATUS_EXT_METHODS.sessionContext,
      SERVE_STATUS_EXT_METHODS.channelPing,
      'rewindSession',
      'qwen/settings/getCore',
      'qwen/permissions/getSettings',
      'qwen/permissions/setRules',
      'qwen/providers/list',
    ]) {
      expect(isSandboxExtMethodAllowed(method)).toBe(true);
    }
  });
});
