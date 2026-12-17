/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import type { CompressionDisplayProps } from './CompressionMessage.js';
import { CompressionMessage } from './CompressionMessage.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import type { CompressionProps } from '../../types.js';
import { setLanguageAsync } from '../../../i18n/index.js';
import { SUPPORTED_LANGUAGES } from '../../../i18n/languages.js';
import { afterEach, describe, it, expect } from 'vitest';

describe('<CompressionMessage />', () => {
  const createCompressionProps = (
    overrides: Partial<CompressionProps> = {},
  ): CompressionDisplayProps => ({
    compression: {
      isPending: false,
      originalTokenCount: null,
      newTokenCount: null,
      compressionStatus: CompressionStatus.COMPRESSED,
      ...overrides,
    },
  });

  describe('pending state', () => {
    it('renders pending message when compression is in progress', () => {
      const props = createCompressionProps({ isPending: true });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain('Compressing chat history');
    });
  });

  describe('normal compression (successful token reduction)', () => {
    it('renders success message when tokens are reduced', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain('◆');
      expect(output).toContain(
        'Chat history compressed from 100 to 50 tokens.',
      );
    });

    it('renders success message for large successful compressions', () => {
      const testCases = [
        { original: 50000, new: 25000 }, // Large compression
        { original: 700000, new: 350000 }, // Very large compression
      ];

      testCases.forEach(({ original, new: newTokens }) => {
        const props = createCompressionProps({
          isPending: false,
          originalTokenCount: original,
          newTokenCount: newTokens,
          compressionStatus: CompressionStatus.COMPRESSED,
        });
        const { lastFrame } = render(<CompressionMessage {...props} />);
        const output = lastFrame();

        expect(output).toContain('◆');
        expect(output).toContain(
          `compressed from ${original} to ${newTokens} tokens`,
        );
        expect(output).not.toContain('Skipping compression');
        expect(output).not.toContain('did not reduce size');
      });
    });
  });

  // Issue #9309: /compress-fast and /compress report on different scales
  // (API-reported baseline vs local history-only estimate), so estimated
  // numbers must be visibly marked to keep consecutive banners from reading
  // as lost context.
  describe('estimated token counts', () => {
    it('marks an estimated new count with a ~ prefix', () => {
      const props = createCompressionProps({
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
        newTokenCountIsEstimated: true,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);

      expect(lastFrame()).toContain('compressed from 100 to ~50 tokens');
    });

    it('marks an estimated original count with a ~ prefix', () => {
      const props = createCompressionProps({
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
        originalTokenCountIsEstimated: true,
        newTokenCountIsEstimated: true,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);

      expect(lastFrame()).toContain('compressed from ~100 to ~50 tokens');
    });

    it('does not mark authoritative counts', () => {
      const props = createCompressionProps({
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);

      expect(lastFrame()).toContain('compressed from 100 to 50 tokens');
      expect(lastFrame()).not.toContain('~');
    });
  });

  describe('skipped compression (tokens increased or same)', () => {
    it('renders skip message when compression would increase token count', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 50,
        newTokenCount: 75,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain('◆');
      expect(output).toContain(
        'Compression was not beneficial for this history size.',
      );
    });

    it('renders skip message when token counts are equal', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 50,
        newTokenCount: 50,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain(
        'Compression was not beneficial for this history size.',
      );
    });
  });

  describe('message content validation', () => {
    it('displays correct compression statistics', () => {
      const testCases = [
        {
          original: 200,
          new: 80,
          expected: 'compressed from 200 to 80 tokens',
        },
        {
          original: 500,
          new: 150,
          expected: 'compressed from 500 to 150 tokens',
        },
        {
          original: 1500,
          new: 400,
          expected: 'compressed from 1500 to 400 tokens',
        },
      ];

      testCases.forEach(({ original, new: newTokens, expected }) => {
        const props = createCompressionProps({
          isPending: false,
          originalTokenCount: original,
          newTokenCount: newTokens,
          compressionStatus: CompressionStatus.COMPRESSED,
        });
        const { lastFrame } = render(<CompressionMessage {...props} />);
        const output = lastFrame();

        expect(output).toContain(expected);
      });
    });

    it('shows skip message for small histories when new tokens >= original tokens', () => {
      const testCases = [
        { original: 50, new: 60 }, // Increased
        { original: 100, new: 100 }, // Same
        { original: 49999, new: 50000 }, // Just under 50k threshold
      ];

      testCases.forEach(({ original, new: newTokens }) => {
        const props = createCompressionProps({
          isPending: false,
          originalTokenCount: original,
          newTokenCount: newTokens,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        });
        const { lastFrame } = render(<CompressionMessage {...props} />);
        const output = lastFrame();

        expect(output).toContain(
          'Compression was not beneficial for this history size.',
        );
        expect(output).not.toContain('compressed from');
      });
    });

    it('shows compression failure message for large histories when new tokens >= original tokens', () => {
      const testCases = [
        { original: 50000, new: 50100 }, // At 50k threshold
        { original: 700000, new: 710000 }, // Large history case
        { original: 100000, new: 100000 }, // Large history, same count
      ];

      testCases.forEach(({ original, new: newTokens }) => {
        const props = createCompressionProps({
          isPending: false,
          originalTokenCount: original,
          newTokenCount: newTokens,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        });
        const { lastFrame } = render(<CompressionMessage {...props} />);
        const output = lastFrame();

        expect(output).toContain('compression did not reduce size');
        expect(output).not.toContain('compressed from');
        expect(output).not.toContain('Compression was not beneficial');
      });
    });

    afterEach(async () => {
      await setLanguageAsync('en');
    });

    it('shows API error message when compression side-query fails', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100000,
        newTokenCount: 100000,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain(
        'Could not compress chat history due to an API error.',
      );
    });

    it('shows API error detail when provided, including in localized locales', async () => {
      const detail = 'HTTP 429 (rate-limit)';
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100000,
        newTokenCount: 100000,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        apiErrorDetail: detail,
      });

      const enFrame = render(<CompressionMessage {...props} />).lastFrame();
      expect(enFrame).toContain(
        'Could not compress chat history due to an API error: HTTP 429 (rate-limit).',
      );

      await setLanguageAsync('zh');
      const zhFrame = render(<CompressionMessage {...props} />).lastFrame();
      expect(zhFrame).toContain(
        '由于 API 错误，无法压缩聊天历史：HTTP 429 (rate-limit)。',
      );

      for (const language of SUPPORTED_LANGUAGES) {
        await setLanguageAsync(language.code);
        const frame = render(<CompressionMessage {...props} />).lastFrame();
        const normalized = frame?.replace(/\s+/g, ' ') ?? '';
        expect(normalized).toContain(detail);
        expect(normalized).not.toContain('{{detail}}');
        if (language.code !== 'en') {
          expect(normalized).not.toContain(
            'Could not compress chat history due to an API error:',
          );
        }
      }
    });

    it('shows the input-too-large failure message (#9455)', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100000,
        newTokenCount: 100000,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain(
        'Could not compress chat history because it is too large for the context window.',
      );
    });

    it('shows empty summary failure message', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100000,
        newTokenCount: 0,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain(
        'Could not compress chat history because the compression summary was empty.',
      );
    });

    it('shows truncated output failure message', () => {
      const props = createCompressionProps({
        isPending: false,
        originalTokenCount: 100000,
        newTokenCount: 0,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      });
      const { lastFrame } = render(<CompressionMessage {...props} />);
      const output = lastFrame();

      expect(output).toContain(
        'Could not compress chat history because the compression summary was truncated.',
      );
    });
  });
});
