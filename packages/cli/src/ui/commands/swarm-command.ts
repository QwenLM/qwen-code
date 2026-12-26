/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { dirname } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  SwarmMemberStatusEntry,
  SwarmSnapshotResponse,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import { readSwarmSnapshot } from '@qwen-code/qwen-code-core/agents/swarm/swarm-store.js';
import { SwarmActivation } from '@qwen-code/qwen-code-core/tools/swarm-activation.js';
import { buildSkillLlmContent } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { appendToLastTextPart } from '@qwen-code/qwen-code-core/utils/partUtils.js';
import { SettingScope } from '../../config/settings.js';
import {
  CommandKind,
  type CommandContext,
  type MessageActionReturn,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { t } from '../../i18n/index.js';
import { sanitizeTerminalLine } from '../utils/textUtils.js';

export type ParsedSwarmCommand =
  | { kind: 'start'; goal: string }
  | { kind: 'status' }
  | { kind: 'board' }
  | { kind: 'stop' }
  | { kind: 'help' };

export function parseSwarmCommand(args: string): ParsedSwarmCommand {
  let input = args.trim();
  if (/^\/swarm(?:\s|$)/i.test(input)) {
    input = input.slice('/swarm'.length).trim();
  }
  if (!input) return { kind: 'help' };

  const [head = '', ...tail] = input.split(/\s+/);
  const keyword = head.toLowerCase();

  if (tail.length === 0) {
    if (keyword === 'status') return { kind: 'status' };
    if (keyword === 'board') return { kind: 'board' };
    if (keyword === 'stop') return { kind: 'stop' };
    if (keyword === 'help') return { kind: 'help' };
  }

  return { kind: 'start', goal: input };
}

function infoMessage(content: string): MessageActionReturn {
  return { type: 'message', messageType: 'info', content };
}

function errorMessage(content: string): MessageActionReturn {
  return { type: 'message', messageType: 'error', content };
}

const SWARM_DISABLED_MESSAGE =
  'Swarm is disabled. Enable `experimental.swarm` in settings (or set `QWEN_CODE_ENABLE_SWARM=1`) and try again.';

const SWARM_USAGE_MESSAGE = [
  'Usage:',
  '  /swarm <goal>   Activate Swarm Coordinator and start working toward <goal>',
  '  /swarm status   Show live Swarm roster and board head summary',
  '  /swarm board    Open the full-screen 3-pane Swarm board TUI (Alt+S)',
  '  /swarm stop     Stop all active Swarm workers and clean up',
].join('\n');

const FALLBACK_COORDINATOR_INSTRUCTIONS = [
  '# Swarm Coordinator',
  'You are the Coordinator of a Swarm collaborating via a shared ordered message board (#1..#head).',
  '1. Decompose the goal into non-overlapping pieces and give each worker a concrete brief (owned files, off-limits, done criteria).',
  '2. Use `workspace: "share"` or `"branch"` for concurrent writers; `"inherit"` for read-only investigators/verifiers.',
  '3. Update `swarm_plan` at clear milestones; keep `submissionState` and `verificationState` separate.',
  '4. Use `swarm_wait` (non-blocking) to park cleanly; land isolated worktrees before calling `swarm(action: "kill")`.',
].join('\n');

function sanitizeSingleLine(text: string): string {
  return sanitizeTerminalLine(text).replace(/\s+/g, ' ').trim();
}

function formatStatusSummary(
  title: string,
  swarmId: string,
  head: number,
  members: ReadonlyArray<
    Pick<
      SwarmMemberStatusEntry,
      'name' | 'role' | 'state' | 'model' | 'workspaceMode' | 'postsCount'
    > & { awaitingApproval?: boolean; unread?: number }
  >,
  persistedOnly = false,
): string {
  const safeTitle = sanitizeSingleLine(title) || swarmId;
  const header = `Swarm "${safeTitle}" (${swarmId}) — head #${head}${persistedOnly ? ' [persisted]' : ''}`;
  if (members.length === 0) {
    return `${header}\nNo members registered yet.`;
  }
  const lines = [header];
  for (const m of members) {
    const flags: string[] = [m.state];
    if (m.awaitingApproval) flags.push('awaiting approval');
    if (m.model) flags.push(m.model);
    if (m.workspaceMode !== 'inherit') flags.push(m.workspaceMode);
    if (typeof m.unread === 'number' && m.unread > 0) {
      flags.push(`${m.unread} unread`);
    }
    lines.push(
      `  - ${m.name} (${m.role}): ${flags.join(' · ')} [${m.postsCount} posts]`,
    );
  }
  return lines.join('\n');
}

function formatSnapshotStatus(snapshot: SwarmSnapshotResponse): string {
  if (snapshot.state === 'not_found') {
    return 'No active Swarm in this session. Start one with `/swarm <goal>`.';
  }
  if (snapshot.unchanged) {
    return `Swarm (${snapshot.swarmId}) — head #${snapshot.head}`;
  }
  if (!snapshot.swarm) {
    return 'No active Swarm in this session. Start one with `/swarm <goal>`.';
  }
  return formatStatusSummary(
    snapshot.swarm.title || snapshot.swarm.swarmId,
    snapshot.swarm.swarmId,
    snapshot.head,
    snapshot.members,
    snapshot.state === 'persisted',
  );
}

async function buildCoordinatorPrompt(
  config: Config,
  goal: string,
): Promise<ReturnType<typeof appendToLastTextPart>> {
  const skillManager = config.getSkillManager?.();
  const skill = skillManager
    ? await skillManager.loadSkill('swarm', 'bundled')
    : null;

  const basePrompt = skill
    ? buildSkillLlmContent(dirname(skill.filePath), skill.body, skill, config)
    : FALLBACK_COORDINATOR_INSTRUCTIONS;

  return appendToLastTextPart(
    [{ text: basePrompt }],
    `\n\nUser Swarm Goal:\n${goal}`,
  );
}

export function syncSwarmEnabledFromSettings(
  config: Config,
  settings?: CommandContext['services']['settings'],
): void {
  if (!settings || config.getBareMode?.() || config.isSafeMode?.()) {
    return;
  }
  settings.reloadScopesFromDiskAtomically?.([
    SettingScope.User,
    SettingScope.Workspace,
  ]);
  const liveFlag = settings.merged?.experimental?.swarm;
  if (typeof liveFlag === 'boolean') {
    config.setSwarmEnabled?.(liveFlag);
  }
}

export const swarmCommand: SlashCommand = {
  name: 'swarm',
  get description() {
    return t('Start or control a Swarm multi-agent session');
  },
  argumentHint: '<goal> | status | board | stop',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const { config, settings } = context.services;
    if (!config) return errorMessage('Configuration is not available.');

    const parsed = parseSwarmCommand(args);

    if (parsed.kind === 'help') {
      return infoMessage(SWARM_USAGE_MESSAGE);
    }

    syncSwarmEnabledFromSettings(config, settings);

    if (parsed.kind === 'start' && !config.isSwarmEnabled?.()) {
      return errorMessage(SWARM_DISABLED_MESSAGE);
    }

    if (parsed.kind === 'status') {
      const manager = config.getSwarmManager?.();
      if (manager) {
        const status = await manager.status('coordinator');
        return infoMessage(
          formatStatusSummary(
            status.title,
            status.swarmId,
            status.head,
            status.members,
          ),
        );
      }
      const snapshot = await readSwarmSnapshot(config.getSessionId());
      return infoMessage(formatSnapshotStatus(snapshot));
    }

    if (parsed.kind === 'board') {
      if (context.executionMode && context.executionMode !== 'interactive') {
        return infoMessage(
          '`/swarm board` opens the interactive CLI TUI. Use `/swarm status` or the Web Shell Swarm panel in non-interactive/ACP sessions.',
        );
      }
      return { type: 'dialog', dialog: 'swarm_board' };
    }

    if (parsed.kind === 'stop') {
      const stopped = await SwarmActivation.deactivate(config);
      return infoMessage(
        stopped
          ? 'Swarm stopped and active workers cleaned up.'
          : 'No active Swarm to stop.',
      );
    }

    // parsed.kind === 'start'
    const title = sanitizeSingleLine(parsed.goal).slice(0, 60);
    const activation = await SwarmActivation.activate(config, {
      title,
      refreshClient: true,
    });
    if (!activation.activated) {
      return errorMessage(SWARM_DISABLED_MESSAGE);
    }

    const content = await buildCoordinatorPrompt(config, parsed.goal);
    return {
      type: 'submit_prompt',
      content,
    };
  },
};
