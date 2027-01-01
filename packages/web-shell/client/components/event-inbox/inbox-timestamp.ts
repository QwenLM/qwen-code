/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatInboxTimestamp(at: number, language: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  let formatter = dateTimeFormatters.get(language);
  if (!formatter && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    formatter = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    dateTimeFormatters.set(language, formatter);
  }
  return formatter ? formatter.format(date) : date.toLocaleString(language);
}
