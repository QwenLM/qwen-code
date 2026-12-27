/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const DATE_REMINDER =
  /^<system-reminder>\n(?:Today's date is |The date has changed since earlier in this conversation\. )[^\n]*\n<\/system-reminder>$/;

export function isStandaloneDateReminder(part: unknown): boolean {
  const text = (part as { text?: unknown } | null)?.text;
  return typeof text === 'string' && DATE_REMINDER.test(text);
}
