/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const STRUCTURAL_ENVELOPE_TAGS = new Set([
  'task-notification',
  'task-id',
  'tool-use-id',
  'kind',
  'status',
  'event-count',
  'summary',
  'result',
  // Wrappers of a scheduled task's gate output (services/cron-gate.ts).
  'gate-output',
  'gate-stderr',
]);

const STRUCTURAL_TAG_REGEX = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)>/g;

/**
 * Sanitize a single monitor output line before it is forwarded to the model.
 *
 * Two defenses, in order:
 *   1. Strip C0 control characters (0x00–0x1F) except tab (0x09) and C1
 *      control characters (0x80–0x9F). These can carry terminal escape
 *      sequences, NUL bytes, or framing characters that survive
 *      `strip-ansi` and may interfere with downstream rendering or
 *      transport.
 *   2. Defang structural envelope tag names (see `STRUCTURAL_ENVELOPE_TAGS`)
 *      by inserting a zero-width space after the `<` / `</`. This is a
 *      defense-in-depth measure: `escapeXml` in MonitorRegistry already
 *      protects the XML structure today, but if any future emission path
 *      forgets to escape, untrusted log content cannot spoof a
 *      `</task-notification>` boundary or fabricate a sibling notification.
 *
 * Exported for unit testing.
 */
export function sanitizeMonitorLine(line: string): string {
  let cleaned = '';
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 0x09) {
      cleaned += line[i];
      continue;
    }
    if (code < 0x20) continue; // C0 controls (NUL, BEL, ESC, etc.)
    if (code >= 0x80 && code <= 0x9f) continue; // C1 controls
    cleaned += line[i];
  }

  cleaned = cleaned.replace(STRUCTURAL_TAG_REGEX, (match, slash, tagName) => {
    if (!STRUCTURAL_ENVELOPE_TAGS.has(String(tagName).toLowerCase())) {
      return match;
    }
    return slash === '/' ? `</\u200B${tagName}>` : `<\u200B${tagName}>`;
  });

  return cleaned;
}
