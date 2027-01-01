/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AppPlugin } from '@qwen-code/cli';
import { getCwd, getOriginalCwd } from '@qwen-code/core';
import { requestDaemon } from './child-protocol.js';

type GuardHook = Extract<
  ReturnType<NonNullable<AppPlugin['getHooks']>>[number],
  { type: 'runtime' }
>;
type GuardHookInput = Parameters<GuardHook['action']>[0];

// The daemon's policy inspects shell commands under their 0.x tool names.
const DAEMON_TOOL_NAMES = new Map([
  ['Bash', 'run_shell_command'],
  ['PowerShell', 'run_shell_command'],
  ['Monitor', 'monitor'],
]);
// Keystrokes for a running terminal, which the daemon cannot judge.
const TERMINAL_INPUT_TOOL_NAME = 'BashInput';
const REPLY_TIMEOUT_MS = 30_000;
const FAILED_REASON = 'Tool invocation guard failed';

/**
 * Asks the daemon before every shell command, as `qwen serve` requires of its
 * child. The kernel ignores a hook that throws or times out, so every failure
 * has to become a deny here.
 */
export class DaemonToolGuardPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'qwen-daemon-tool-guard';
  private connection?: Pick<AgentSideConnection, 'extMethod'>;

  connect(connection: Pick<AgentSideConnection, 'extMethod'>): void {
    this.connection = connection;
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  getHooks(): readonly GuardHook[] {
    return [
      {
        event: 'PreToolUse',
        matcher: `^(${[...DAEMON_TOOL_NAMES.keys(), TERMINAL_INPUT_TOOL_NAME].join('|')})$`,
        type: 'runtime',
        name: this.id,
        // Stays on when the user disables hooks.
        internal: true,
        // Runs after user and project hooks, on the input they produced.
        sequential: true,
        timeout: (REPLY_TIMEOUT_MS * 2) / 1000,
        action: (input) => this.check(input),
      },
    ];
  }

  private async check(input: GuardHookInput) {
    if (input.tool_name === TERMINAL_INPUT_TOOL_NAME) {
      return deny('Terminal input cannot be checked by the daemon');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const toolName = DAEMON_TOOL_NAMES.get(input.tool_name ?? '');
      if (!toolName || !this.connection || !input.tool_use_id) {
        return deny(FAILED_REASON);
      }
      const reply = await Promise.race([
        requestDaemon(
          this.connection,
          SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
          {
            sessionId: input.session_id,
            toolCallId: input.tool_use_id,
            toolName,
            arguments: withShellCwd(input.tool_input) ?? {},
            // Not input.cwd: that is the session's directory even when a
            // sub-agent runs in its own worktree.
            invocationCwd: getOriginalCwd(),
          },
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            REPLY_TIMEOUT_MS,
          );
        }),
      ]);
      if (reply.allowed === true) return undefined;
      return deny(
        reply.allowed === false && typeof reply.reason === 'string'
          ? reply.reason
          : FAILED_REASON,
      );
    } catch {
      return deny(FAILED_REASON);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The kernel's shell keeps its directory between calls, while the daemon judges
 * each command from `invocationCwd`. Spell out an earlier `cd` so that relative
 * paths and Git's repository lookup resolve where the command will run.
 */
function withShellCwd(
  toolInput: GuardHookInput['tool_input'],
): GuardHookInput['tool_input'] {
  const cwd = getCwd();
  const command = toolInput?.['command'];
  if (cwd === getOriginalCwd() || typeof command !== 'string') return toolInput;
  const quoted = `'${cwd.replaceAll("'", `'\\''`)}'`;
  return { ...toolInput, command: `cd ${quoted}\n${command}` };
}

function deny(reason: string) {
  return { decision: 'deny' as const, reason };
}
