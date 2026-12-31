/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { escapeJsonTagCharacters } from '../utils/formatters.js';

export const READ_SESSION_TOOL_NAME = 'read_session';
const READ_SESSION_TOOL_NAMES = [
  READ_SESSION_TOOL_NAME,
  `tools.${READ_SESSION_TOOL_NAME} via exec`,
] as const;
const REFERENCE_OPEN = '<qwen:session-references>';
const REFERENCE_CLOSE = '</qwen:session-references>';
const EXPIRED_REFERENCE =
  'These session references expired. Ask the user to mention them again if their history is needed.';

const referenceInstruction = (tool: string) =>
  `Use ${tool} with the session_id to read a referenced session before relying on its history.`;
const directBridgeHint = `If ${READ_SESSION_TOOL_NAME} is not declared for this turn, use tool_search with query "select:${READ_SESSION_TOOL_NAME}", then tool_call with name "${READ_SESSION_TOOL_NAME}" and arguments containing session_id.`;
const referenceInstructions = new Set(
  READ_SESSION_TOOL_NAMES.flatMap((tool) => [
    referenceInstruction(tool),
    `These references are session identifiers. Use ${tool} with the session_id when you need the history.`,
  ]),
);
referenceInstructions.add(
  `${referenceInstruction(READ_SESSION_TOOL_NAME)} ${directBridgeHint}`,
);

type ReadSessionAuthorization = (id: string, promptId?: string) => boolean;
const authorizations = new WeakMap<object, ReadSessionAuthorization>();

export function registerReadSessionAuthorization(
  tool: object,
  authorize: ReadSessionAuthorization,
): void {
  authorizations.set(tool, authorize);
}

export function isSessionReferencesPartText(text: string): boolean {
  const lines = text.trim().split('\n');
  if (lines.length !== 4) return false;
  const [open, instruction, idsJson, close] = lines;
  return (
    open === REFERENCE_OPEN &&
    close === REFERENCE_CLOSE &&
    instruction !== undefined &&
    referenceInstructions.has(instruction) &&
    idsJson !== undefined &&
    parseReferenceIds(idsJson) !== undefined
  );
}

export function renderSessionReferences(
  references: ReadonlyArray<{ session_id: string }>,
  codeModeOnly: boolean,
  directBridge = false,
): string {
  const tool = READ_SESSION_TOOL_NAMES[codeModeOnly ? 1 : 0];
  const instruction =
    directBridge && !codeModeOnly
      ? `${referenceInstruction(tool)} ${directBridgeHint}`
      : referenceInstruction(tool);
  return [
    REFERENCE_OPEN,
    instruction,
    escapeJsonTagCharacters(
      JSON.stringify(references.map(({ session_id }) => ({ session_id }))),
    ),
    REFERENCE_CLOSE,
  ].join('\n');
}

function parseReferenceIds(json: string): string[] | undefined {
  try {
    const references: unknown = JSON.parse(json);
    if (!Array.isArray(references) || references.length === 0) return undefined;
    const ids: string[] = [];
    for (const reference of references as unknown[]) {
      if (
        !reference ||
        typeof reference !== 'object' ||
        !('session_id' in reference) ||
        typeof reference.session_id !== 'string'
      ) {
        return undefined;
      }
      ids.push(reference.session_id);
    }
    return ids;
  } catch {
    return undefined;
  }
}

export function projectSessionReferenceHistory(
  history: Content[],
  config: Config | undefined,
  promptId: string,
): Content[] {
  let projected: Content[] | undefined;
  for (const [messageIndex, message] of history.entries()) {
    if (message.role !== 'user' || !message.parts) continue;
    let parts: Content['parts'];
    for (const [partIndex, part] of message.parts.entries()) {
      if (!part.text?.startsWith(REFERENCE_OPEN + '\n')) continue;
      const [, instruction, idsJson, close, extra] = part.text.split('\n');
      if (
        !instruction ||
        !referenceInstructions.has(instruction) ||
        !idsJson ||
        close !== REFERENCE_CLOSE ||
        extra !== undefined
      ) {
        continue;
      }
      const ids = parseReferenceIds(idsJson);
      if (!ids) continue;
      const tool = config?.getToolRegistry().getTool(READ_SESSION_TOOL_NAME);
      const authorize = tool && authorizations.get(tool);
      if (authorize && ids.every((id) => authorize(id, promptId))) continue;

      parts ??= [...message.parts];
      parts[partIndex] = { ...part, text: EXPIRED_REFERENCE + '\n' + idsJson };
    }
    if (parts) {
      projected ??= [...history];
      projected[messageIndex] = { ...message, parts };
    }
  }
  return projected ?? history;
}
