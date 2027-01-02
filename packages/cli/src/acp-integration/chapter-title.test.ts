/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { runSideQuery } from '@qwen-code/qwen-code-core/utils/sideQuery.js';
import { generateChapterTitle } from './chapter-title.js';

vi.mock('@qwen-code/qwen-code-core/utils/sideQuery.js', () => ({
  runSideQuery: vi.fn(),
}));

const query = vi.mocked(runSideQuery);
const config = (model?: string) => ({ getFastModel: () => model }) as Config;

describe('generateChapterTitle', () => {
  beforeEach(() => {
    query.mockReset();
  });

  it('uses the configured fast model with the supplied excerpt and cleans its title', async () => {
    const dialogue = '[{"user":"改进导航栏","reply":"已调整间距"}]';
    query.mockResolvedValue({ title: '调整导航栏间距。' });

    await expect(generateChapterTitle(config('fast'), dialogue)).resolves.toBe(
      '调整导航栏间距',
    );
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        purpose: 'chapter-title',
        model: 'fast',
        contents: [{ role: 'user', parts: [{ text: dialogue }] }],
        maxAttempts: 1,
        schema: expect.objectContaining({ required: ['title'] }),
      }),
    );
  });

  it('keeps the date fallback when the fast model is unavailable or fails', async () => {
    await expect(generateChapterTitle(config(), 'excerpt')).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
    query.mockRejectedValue(new Error('model unavailable'));
    await expect(
      generateChapterTitle(config('fast'), 'excerpt'),
    ).resolves.toBeNull();
  });
});
