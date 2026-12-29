/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { t } from '../i18n/index.js';
import { cpSlice, sanitizeTerminalLine } from '../ui/utils/textUtils.js';
import { getInteractiveModSession } from './interactive-mod-session.js';

export interface ExtensionModRow {
  label: string;
  text: string;
  isProblem?: true;
}

const line = (text: string) => cpSlice(sanitizeTerminalLine(text), 0, 400);

/**
 * What an extension's Mod does in this session, for the extension detail
 * views; none for an extension without a loaded Mod. The Ink view and the
 * OpenTUI dialog both draw these rows.
 */
export function extensionModRows(
  config: Config | null | undefined,
  name: string,
): ExtensionModRow[] {
  const status = config && getInteractiveModSession(config)?.status(name);
  if (!status) return [];
  const { problem, skipped, hookFailures, lastHookFailure } = status;
  if (problem !== undefined)
    return [
      {
        label: t('Mod:'),
        text: t('not running: {{reason}}', { reason: line(problem) }),
        isProblem: true,
      },
    ];
  return [
    { label: t('Mod:'), text: t('running') },
    ...(skipped.length
      ? [
          {
            label: t('Skipped:'),
            text: t('hooks for {{events}}', {
              events: line(skipped.join(', ')),
            }),
          },
        ]
      : []),
    ...(hookFailures
      ? [
          {
            label: t('Failures:'),
            text: t('{{count}} in this session, last: {{failure}}', {
              count: String(hookFailures),
              failure: line(lastHookFailure ?? ''),
            }),
            isProblem: true as const,
          },
        ]
      : []),
  ];
}
