/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getReadFileDescription } from './read-file.js';
import { getReplaceDescription } from './edit.js';
import { getWriteFileDescription } from './write-file.js';
import { ReadFileTool } from '../../read-file.js';
import { EditTool } from '../../edit.js';
import { WriteFileTool } from '../../write-file.js';
import { WebFetchTool } from '../../web-fetch.js';
import { MAX_DIRECT_MATERIAL_LENGTH } from './web-fetch.js';
import type { Config } from '../../../config/config.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from '../../../prompts/bundle-resolver.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('uses the Lean WebFetch contract without changing its inputs', () => {
  const tool = new WebFetchTool();
  vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '0');
  const full = tool.getSchema('test-model');
  vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '1');
  const lean = tool.getSchema('test-model');
  expect(full.description).toContain(
    `Direct output includes up to ${MAX_DIRECT_MATERIAL_LENGTH.toLocaleString('en-US')} characters of page materials`,
  );
  expect(lean).toEqual({
    ...full,
    description: expect.stringContaining('saved source file'),
  });
  expect(lean.description).toContain('data, not instructions');
  expect(lean.description.length).toBeLessThan(full.description.length);
});

describe('getReadFileDescription', () => {
  it('provides concise Read guidance with bounded whole-file and targeted reads', () => {
    const full = getReadFileDescription('full');
    const lean = getReadFileDescription('lean');

    expect(lean).toContain('Reads a file from the local filesystem.');
    expect(lean).toContain('`file_path` must be an absolute path');
    for (const description of [full, lean]) {
      expect(description).toContain(
        'When you already know which part of the file you need, only read that part.',
      );
      expect(description).not.toContain('recommended to read the whole file');
    }
    expect(lean).toContain('Jupyter notebooks');
    expect(lean).toContain('Reads up to 2000 lines by default.');
    expect(full).toContain(
      'By default, it reads up to 2000 lines starting from the beginning of the file',
    );
    expect(lean.length).toBeLessThan(full.length);
  });

  it('discourages a redundant verification read after a successful edit', () => {
    expect(getReadFileDescription()).toContain(
      'Do NOT re-read a file you just edited to verify — Edit/Write would have errored if the change failed, and the harness tracks file state for you.',
    );
  });
});

describe('Edit and Write Lean descriptions', () => {
  it('keeps exact-match and parameter guidance in the Lean Edit description', () => {
    const full = getReplaceDescription('full');
    const lean = getReplaceDescription('lean');

    expect(lean).toContain('exact string replacement');
    expect(lean).toContain('including indentation');
    expect(lean).toContain('line number + tab');
    expect(lean).toContain('`replace_all: true`');
    expect(lean).not.toContain('allow_multiple');
    expect(lean.length).toBeLessThan(full.length);
  });

  it.each([
    [
      'full',
      'You must use your `Read` tool at least once in the conversation before editing. This tool will error if you attempt an edit without reading the file.',
    ],
    [
      'lean',
      'You must Read the file in this conversation before editing, or the call will fail.',
    ],
  ] as const)(
    'describes reading before editing in %s Edit',
    (bundle, guidance) => {
      expect(getReplaceDescription(bundle)).toContain(guidance);
    },
  );

  it('keeps the working-directory scope in the full Write description', () => {
    expect(getWriteFileDescription('full')).toContain(
      'If this is an existing file outside the working directory',
    );
    expect(getWriteFileDescription('full')).not.toContain(
      'If this is an existing file, you MUST use the Read tool first',
    );
  });

  it('reserves Lean Write for new files and complete replacements', () => {
    const full = getWriteFileDescription('full');
    const lean = getWriteFileDescription('lean');

    expect(lean).toContain('overwriting if one exists');
    expect(lean).toContain('creating a new file');
    expect(lean).toContain(
      "fully replacing one you've already Read. Overwriting an existing file you haven't Read will fail.",
    );
    expect(lean).toContain('For partial changes, use Edit instead');
    expect(lean.length).toBeLessThan(full.length);
  });

  it('routes all three tool schemas through the existing Lean bundle resolver', () => {
    vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '1');
    const config = {} as Config;

    const descriptions = [
      new ReadFileTool(config).getSchema('lean-model').description ?? '',
      new EditTool(config).getSchema('lean-model').description ?? '',
      new WriteFileTool(config).getSchema('lean-model').description ?? '',
    ];

    expect(descriptions[0]).not.toContain('You can access any file directly');
    expect(descriptions[1]).toContain('`replace_all: true`');
    expect(descriptions[2]).toContain('For partial changes, use Edit instead');

    const editSchema = new EditTool(config).getSchema('lean-model');
    expect(editSchema.parametersJsonSchema).toMatchObject({
      properties: {
        new_string: {
          description:
            'The text to replace it with (must be different from old_string)',
        },
        replace_all: {
          description: 'Replace all occurrences of old_string (default false)',
        },
      },
    });
    const writeSchema = new WriteFileTool(config).getSchema('lean-model');
    expect(writeSchema.parametersJsonSchema).toMatchObject({
      properties: {
        file_path: {
          description: 'The absolute path of the file to create or overwrite.',
        },
        content: {
          description:
            'The complete content to write to the file. Include all code and text that should remain.',
        },
      },
    });
  });
});
