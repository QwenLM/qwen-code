/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const HTML_SCRIPT_DATA_ESCAPE_PATTERN = /<\/script|[&<>\u2028\u2029]/gi;

const HTML_SCRIPT_DATA_CHAR_MAP: Record<string, string> = {
  '&': '\\u0026',
  '<': '\\u003c',
  '>': '\\u003e',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

export function escapeJsonForHtmlScriptData(json: string): string {
  return json.replace(HTML_SCRIPT_DATA_ESCAPE_PATTERN, (match) =>
    match.length > 1
      ? `\\u003c\\/${match.slice(2)}`
      : HTML_SCRIPT_DATA_CHAR_MAP[match]!,
  );
}
