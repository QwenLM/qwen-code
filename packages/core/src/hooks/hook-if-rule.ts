/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseRule } from '../permissions/rule-parser.js';

/**
 * Whether a hook's `if` is one permission rule. Anything else is ignored with
 * a warning, so the hook runs as if it had no condition.
 */
export function isHookIfRule(condition: unknown): condition is string {
  if (typeof condition !== 'string' || !condition.trim()) return false;
  // The permission parser reads `Bash)` as a custom tool name and
  // `Bash(git *))` as a command ending in `)`. As a deny rule that only fails
  // to match; as a hook condition it would silently stop the hook, so treat
  // those typos as malformed.
  const rule = parseRule(condition);
  if (!rule.toolName || rule.invalid || /[\s()]/.test(rule.toolName)) {
    return false;
  }
  let depth = 0;
  for (const char of rule.specifier ?? '') {
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) return false;
  }
  return true;
}
