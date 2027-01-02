/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { EditTool } from './edit.js';

describe('EditTool description', () => {
  it('tells the model that an empty old_string creates a new file', () => {
    const tool = new EditTool({} as Config);
    expect(tool.schema.description).toContain(
      'An empty `old_string` creates a new file with `new_string` as its content; it fails if the file already exists.',
    );
  });
});
