/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AUTOFIX_PR_WATCH_INTERVALS,
  parseAutofixPrInput,
} from '../../utils/autofixPrWatches';

export type AutofixPrCommandAction = 'start' | 'resume' | 'stop' | 'status';

export interface AutofixPrCommand {
  action: AutofixPrCommandAction;
  pr?: number;
}

const PR_COMMAND = '/autofix-pr';

const SUBCOMMANDS = new Set<AutofixPrCommandAction>([
  'resume',
  'stop',
  'status',
]);

const START_FLAGS = new Set([
  '--once',
  '--watch',
  '--in-place',
  '--auto-workspace',
  '--autonomous',
  '--audit',
  '--audit-on-start',
  '--no-reply',
  '--no-resolve',
  '--yes',
]);

const EVERY_VALUES = new Set(AUTOFIX_PR_WATCH_INTERVALS.map(String));

function parsePrTarget(token: string): number | null {
  const parsed = parseAutofixPrInput(token);
  return parsed && Number.isSafeInteger(parsed.number) ? parsed.number : null;
}

/**
 * Recognizes only exact, single-line `/autofix-pr` commands (start, resume,
 * stop, status) with known flags and a PR number or URL. Anything with free
 * text, unknown flags or multiple lines stays a plain user message.
 */
export function parseAutofixPrCommand(
  content: string,
): AutofixPrCommand | null {
  const trimmed = content.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  const tokens = trimmed.split(/\s+/);
  if (tokens[0] !== PR_COMMAND) return null;
  const args = tokens.slice(1);
  const head = args[0];
  if (head && SUBCOMMANDS.has(head as AutofixPrCommandAction)) {
    if (args.length > 2) return null;
    if (args.length === 1) {
      return { action: head as AutofixPrCommandAction };
    }
    const pr = parsePrTarget(args[1]!);
    return pr === null ? null : { action: head as AutofixPrCommandAction, pr };
  }

  let pr: number | undefined;
  let inPlace = false;
  let autoWorkspace = false;
  let once = false;
  let watch = false;
  let audit = false;
  let everySeen = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--every') {
      const value = args[index + 1];
      if (everySeen || value === undefined || !EVERY_VALUES.has(value)) {
        return null;
      }
      everySeen = true;
      if (once || audit) return null;
      index += 1;
      continue;
    }
    if (START_FLAGS.has(token)) {
      if (token === '--in-place') inPlace = true;
      if (token === '--auto-workspace') autoWorkspace = true;
      if (token === '--once') once = true;
      if (token === '--watch') watch = true;
      if (token === '--audit') audit = true;
      if (
        (inPlace && autoWorkspace) ||
        (once && (watch || everySeen)) ||
        (audit && (watch || everySeen))
      ) {
        return null;
      }
      continue;
    }
    if (pr !== undefined) return null;
    const parsed = parsePrTarget(token);
    if (parsed === null) return null;
    pr = parsed;
  }
  return pr === undefined ? { action: 'start' } : { action: 'start', pr };
}
