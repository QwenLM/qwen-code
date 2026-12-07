import { describe, expect, it, vi } from 'vitest';
import {
  countRichMarkdownTasks,
  sanitizeAndTransformMarkdownDocument,
  sanitizeMarkdownDocument,
  transformRichMarkdownTasks,
  validateMarkdownDocument,
} from './markdown-document-policy.js';

const policy = () => ({
  normalizeUrl: (source: string) =>
    source.startsWith('https://') ? source : undefined,
  replaceImage: () => '[image omitted]',
  onUrlChange: vi.fn(),
  onComplexityLimit: vi.fn(),
});

describe('markdown document policy', () => {
  it('keeps a shared link definition after replacing its image reference', () => {
    const input = [
      '![image][shared] and [link][shared]',
      '',
      '[shared]: https://example.com/resource',
    ].join('\n');

    expect(sanitizeMarkdownDocument(input, policy())).toBe(
      [
        '[image omitted] and [link][shared]',
        '',
        '[shared]: https://example.com/resource',
      ].join('\n'),
    );
  });

  it('fails closed before deeply nested markdown can exhaust the stack', () => {
    const activePolicy = policy();
    const result = sanitizeMarkdownDocument(
      `${'> '.repeat(6_000)}[link](https://example.com)`,
      activePolicy,
    );

    expect(result).toBe('[markdown omitted: complexity limit exceeded]');
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  it('fails closed before emphasis or indentation can amplify parse cost', () => {
    for (const input of [
      `${'a*'.repeat(10_000)}]`,
      `${' '.repeat(1_025)}- nested\n]`,
    ]) {
      const activePolicy = policy();

      expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
        '[markdown omitted: complexity limit exceeded]',
      );
      expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ['pseudo fence', ['```a`', `${'a*'.repeat(3_000)}]`, '```'].join('\n')],
    ['strikethrough delimiters', `${'a~'.repeat(3_000)}]`],
    ['math delimiters', `${'a$'.repeat(3_000)}]`],
    [
      'comment-wrapped fence',
      ['<!--', '```', '-->', `${'a*'.repeat(3_000)}]`].join('\n'),
    ],
  ])('fails closed for parser/scanner divergence: %s', (_name, input) => {
    const activePolicy = policy();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  it.each([
    ['abrupt-closing comment', `<!-->\n${'a*'.repeat(20_000)}]`],
    ['comment marker in code span', `\`<!--\`\n${'a*'.repeat(20_000)}]`],
    ['carriage-return fence model', `~~~\r~~~\r${'a*'.repeat(20_000)}]`],
    [
      'fence marker in an HTML block',
      `<div>\n\`\`\`\n\n${'a*'.repeat(20_000)}]`,
    ],
    [
      'fence marker in a blockquoted HTML block',
      `> <div>\n> \`\`\`\n>\n> ${'a*'.repeat(20_000)}]`,
    ],
    [
      'deeper fence marker in a blockquoted HTML block',
      `> <div>\n> > \`\`\`\n> > ${'a*'.repeat(2_100)}]`,
    ],
    [
      'fence marker before leaving a blockquoted HTML block',
      `> <div>\n> \`\`\`\n${'a*'.repeat(2_100)}]`,
    ],
    [
      'fence marker after an unterminated HTML block tag',
      `<div\n\`\`\`\n\n${'a*'.repeat(20_000)}]`,
    ],
  ])('rejects parser/scanner divergence promptly: %s', (_name, input) => {
    const activePolicy = policy();
    const startedAt = performance.now();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  it('keeps flat bracketed logs above the old raw-marker limit', () => {
    const input = Array.from(
      { length: 342 },
      (_, index) =>
        `[2026-01-01 12:00:${String(index % 60).padStart(2, '0')}] [INFO] [worker-${index}] ok`,
    ).join('\n');
    const activePolicy = policy();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
  });

  it('keeps blockquote-like content inside an unquoted fence', () => {
    const activePolicy = policy();
    const input = ['```text', '> ```', 'a*'.repeat(3_000), '```'].join('\n');

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
  });

  it('ends a fenced block when its blockquote container ends', () => {
    const activePolicy = policy();
    const input = ['> ```text', `${'a*'.repeat(3_000)}]`].join('\n');

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  it('reports complexity loss from rich-task transformation', () => {
    const onComplexityLimit = vi.fn();
    const input = ['```mermaid', 'graph TD', '```', '['.repeat(513)].join('\n');

    expect(
      transformRichMarkdownTasks(input, () => true, onComplexityLimit),
    ).toBe('[markdown omitted: complexity limit exceeded]');
    expect(onComplexityLimit).toHaveBeenCalledOnce();
  });

  it('writes sanitized links and definitions with round-trip-safe destinations', () => {
    const queryStrippingPolicy = policy();
    queryStrippingPolicy.normalizeUrl = (source: string) => {
      const url = new URL(source);
      url.search = '';
      return url.toString();
    };

    expect(
      sanitizeMarkdownDocument(
        '[docs](<https://example.com/report)v2?q=1>)',
        queryStrippingPolicy,
      ),
    ).toBe('[docs](<https://example.com/report)v2>)');
    expect(
      sanitizeMarkdownDocument(
        ['[docs][ref]', '', '[ref]: <https://example.com/report)v2?q=1>'].join(
          '\n',
        ),
        queryStrippingPolicy,
      ),
    ).toBe(
      ['[docs][ref]', '', '[ref]: <https://example.com/report)v2>'].join('\n'),
    );
  });

  it('demotes legal tilde fences with backticks in the info string', () => {
    const input = ['~~~`javascript', 'alert(1)', '~~~'].join('\n');
    const transformed = transformRichMarkdownTasks(input, () => false);

    expect(transformed).toContain('~~~text');
    expect(countRichMarkdownTasks(transformed)).toBe(0);
  });

  it('matches separate sanitize + transform passes in sanitizeAndTransformMarkdownDocument and validateMarkdownDocument', () => {
    const input = [
      'Visit https://example.com/a?secret=1 and www.example.com/b?x=2 and alice@example.com',
      '<javascript:alert(1)> and <IMG src="https://evil.invalid/pixel.png">',
      '[ok](https://example.com/path?token=abc) and ![alt](https://evil.invalid/img.png)',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '```python',
      'print(2)',
      '```',
    ].join('\n');

    const makeNormalize = () => (source: string) => {
      try {
        const url = new URL(source);
        if (url.protocol !== 'https:' && url.protocol !== 'mailto:') {
          return undefined;
        }
        url.search = '';
        return url.toString();
      } catch {
        return undefined;
      }
    };

    const separatePolicy = { ...policy(), normalizeUrl: makeNormalize() };
    let separateKept = 0;
    const expectedText = transformRichMarkdownTasks(
      sanitizeMarkdownDocument(input, separatePolicy),
      () => ++separateKept <= 1,
      separatePolicy.onComplexityLimit,
    );

    const combinedPolicy = { ...policy(), normalizeUrl: makeNormalize() };
    let combinedKept = 0;
    const combined = sanitizeAndTransformMarkdownDocument(
      input,
      combinedPolicy,
      () => ++combinedKept <= 1,
    );

    expect(combined.text).toBe(expectedText);
    expect(combined.sanitizedChanged).toBe(true);
    expect(combined.hadImage).toBe(true);
    expect(combined.hadComplexityLimit).toBe(false);
    expect(combined.richTasks).toBe(1);
    expect(combinedPolicy.onUrlChange).toHaveBeenCalledTimes(
      separatePolicy.onUrlChange.mock.calls.length,
    );

    const validated = validateMarkdownDocument(combined.text, {
      ...policy(),
      normalizeUrl: makeNormalize(),
    });
    expect(validated).toEqual({ text: combined.text, richTasks: 1 });
  });

  it('keeps clean rich-code-only documents marked unchanged for sanitization after demotion', () => {
    const input = [
      '```ts',
      'const a = 1;',
      '```',
      '',
      '```go',
      'x := 2',
      '```',
    ].join('\n');
    let kept = 0;
    const result = sanitizeAndTransformMarkdownDocument(
      input,
      policy(),
      () => ++kept <= 1,
    );

    expect(result.sanitizedChanged).toBe(false);
    expect(result.hadImage).toBe(false);
    expect(result.richTasks).toBe(1);
    expect(result.text).toContain('```text [source fallback: go]');
    expect(countRichMarkdownTasks(result.text)).toBe(1);
  });

  it('does not bypass AST depth limits or leading-dot email autolinks on the fast path', () => {
    for (const deepList of [
      `${'- '.repeat(260)}a]`,
      `${Array.from({ length: 260 }, (_, i) => `${'  '.repeat(i)}- a`).join('\n')}]`,
    ]) {
      const activePolicy = policy();
      expect(sanitizeMarkdownDocument(deepList, activePolicy)).toBe(
        '[markdown omitted: complexity limit exceeded]',
      );
      expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
    }

    const emailPolicy = {
      ...policy(),
      normalizeUrl: () => undefined,
    };
    expect(sanitizeMarkdownDocument('contact a@.b now', emailPolicy)).toBe(
      'contact [link omitted] now',
    );
    expect(emailPolicy.onUrlChange).toHaveBeenCalledWith('url_rejected');
  });
});
