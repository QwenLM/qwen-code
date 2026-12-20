/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('annotated catalog cap declaration', () => {
  it('declares the annotated catalog cap as a literal, not the read-window alias', () => {
    const rsPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../vendor/session-scan/src/catalog.rs',
    );
    const source = fs.readFileSync(rsPath, 'utf8');
    // Behavioural tests cannot separate the two forms while the window equals
    // the cap, so pin the declaration shape: a numeric initializer only.
    // Trailing same-line text is allowed so an inline rationale stays green.
    // Comments are stripped first: a commented-out numeric declaration still
    // starts its line with `const`, so it would otherwise satisfy the anchor
    // while the live declaration aliases the read window. Rust block comments
    // nest, so a non-greedy regex would close the outer one at the inner `*/`
    // and expose the decoy; consume them by depth instead.
    let code = '';
    let depth = 0;
    for (let i = 0; i < source.length; i += 1) {
      if (depth === 0 && source.startsWith('//', i)) {
        const end = source.indexOf('\n', i);
        // Stop before the newline so the loop keeps it: dropping it would join
        // the next line to this one and break the line-start anchor.
        i = end === -1 ? source.length : end - 1;
        continue;
      }
      if (source.startsWith('/*', i)) {
        depth += 1;
        i += 1;
      } else if (depth > 0 && source.startsWith('*/', i)) {
        depth -= 1;
        i += 1;
      } else if (depth === 0) {
        code += source[i];
      }
    }
    expect(code).toMatch(
      /^const MAX_ANNOTATED_PROMPT_BYTES: usize =\s*[0-9][0-9_ *]*;[^\n]*$/m,
    );
  });
});
