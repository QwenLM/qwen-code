/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError, type AvailableCommand } from '@agentclientprotocol/sdk';
import { normalizeSessionId } from '../session-id.js';

const STATUS_SCHEMA_VERSION = 1;

const FALLBACK_BUILTIN_COMMANDS: readonly AvailableCommand[] = [
  {
    name: 'rewind',
    description:
      'Rewind conversation and checkpointed files to before a user message by id',
    input: { hint: '<message-id>' },
  },
  {
    name: 'rename',
    description: 'Rename the current session',
    input: { hint: '<title>' },
  },
  {
    name: 'goal',
    description: 'Manage the current session goal',
  },
];

export interface SessionSkillInfo {
  readonly name: string;
  readonly description?: string;
}

export interface SessionSavedWorkflowEntry {
  readonly name: string;
  readonly source: 'project' | 'user' | 'extension';
}

export interface SessionSupportedCommandsHost {
  isLive(sessionId: string): boolean;
  getCachedCommands(sessionId: string): readonly AvailableCommand[] | undefined;
  getSkills(sessionId: string): readonly SessionSkillInfo[];
  getWorkflowCatalog?(sessionId: string): Promise<{
    workflowsEnabled: boolean;
    savedWorkflows: readonly SessionSavedWorkflowEntry[];
  }>;
}

export async function handleSessionSupportedCommands(
  params: Record<string, unknown>,
  host: SessionSupportedCommandsHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const skills = host.getSkills(sessionId);
  const cached = host.getCachedCommands(sessionId);
  const availableCommands = cached
    ? [...cached]
    : buildFallbackCommands(skills);
  const workflowCatalog = host.getWorkflowCatalog
    ? await host.getWorkflowCatalog(sessionId)
    : { workflowsEnabled: false, savedWorkflows: [] };

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    availableCommands,
    availableSkills: skills.map((skill) => skill.name),
    workflowsEnabled: workflowCatalog.workflowsEnabled,
    workflowToolFeatures: {
      sourceRef: false,
      agentStepId: false,
      workflowStepId: false,
      runSavedArgs: false,
      runScript: false,
      nameOnly: false,
      retryHistorical: false,
    },
    savedWorkflows: [...workflowCatalog.savedWorkflows],
  };
}

function buildFallbackCommands(
  skills: readonly SessionSkillInfo[],
): AvailableCommand[] {
  const seen = new Set<string>(FALLBACK_BUILTIN_COMMANDS.map((c) => c.name));
  const commands: AvailableCommand[] = [...FALLBACK_BUILTIN_COMMANDS];
  for (const skill of skills) {
    if (!skill.name || seen.has(skill.name)) continue;
    seen.add(skill.name);
    commands.push({
      name: skill.name,
      description: skill.description ?? '',
    });
  }
  return commands;
}
