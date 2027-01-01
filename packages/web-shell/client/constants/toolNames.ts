/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Canonical wire name of the Agent (sub-agent) tool. */
export const AGENT_TOOL_NAME = 'agent';

/** Whether a tool name identifies the Agent (sub-agent) tool. */
export function isAgentTool(toolName: string | undefined): boolean {
  return toolName === AGENT_TOOL_NAME;
}

export function isSkillToolName(name: string): boolean {
  return name.toLowerCase() === 'skill';
}

// Match by identity so user-supplied arguments cannot forge the projection.
export const PROJECTED_SKILL_QUERY = Object.freeze({ skillQuery: true });

export function isSkillQuery(input?: Record<string, unknown>): boolean {
  const { query, skill, args } = input ?? {};
  return (
    typeof query === 'string' &&
    query.trim() !== '' &&
    skill === undefined &&
    (args === undefined || args === '')
  );
}

export function isAskUserQuestionToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === 'ask_user_question' || normalized === 'askuserquestion';
}
