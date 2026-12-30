/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from '@qwen-code/sdk-protocol/ui/utils';
import type { DaemonMessageToolCall } from './messageTypes.js';

export function agentSkillCalls(
  parent: Pick<
    DaemonMessageToolCall,
    'callId' | 'toolName' | 'rawOutput' | 'subTools'
  >,
) {
  const calls = new Map<string, string | null>();
  if (!parent.callId.trim() || !['agent', 'task'].includes(parent.toolName))
    return [];

  function add(callId: unknown, skill: unknown) {
    if (
      typeof callId !== 'string' ||
      !callId.trim() ||
      callId.length > 256 ||
      callId === parent.callId ||
      typeof skill !== 'string' ||
      skill.length > 128 ||
      !/^[\p{L}\p{N}_:.-]+$/u.test(skill) ||
      /(?:gh[pousr]_|github_pat_|npm_)[\w-]{16}|glpat-|xox[baprs]-|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{20}|[sr]k_(?:live|test)_|\bsk-|eyJ[\w-]{10}/i.test(
        skill,
      )
    )
      return;
    calls.set(
      callId,
      calls.has(callId) && calls.get(callId) !== skill ? null : skill,
    );
  }

  const output = parent.rawOutput;
  if (
    isRecord(output) &&
    output['type'] === 'task_execution' &&
    Array.isArray(output['skillCalls'])
  ) {
    for (const call of output['skillCalls'].slice(0, 32)) {
      if (isRecord(call)) add(call['callId'], call['skill']);
    }
  }
  for (const child of parent.subTools ?? []) {
    if (
      child.toolName === 'skill' &&
      child.parentToolCallId === parent.callId &&
      child.skillActivation?.trigger === 'auto' &&
      child.skillActivation.kind !== 'query' &&
      child.args &&
      !('query' in child.args)
    ) {
      add(child.callId, child.args['skill']);
    }
  }
  return [...calls].flatMap(([callId, skill]) =>
    skill ? [{ callId, skill }] : [],
  );
}
