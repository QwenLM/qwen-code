import { describe, expect, it, vi } from 'vitest';
import {
  countRichMarkdownTasks,
  parseMarkdown,
  sanitizeAndTransformMarkdownDocument,
  sanitizeMarkdownDocument,
  transformRichMarkdownTasks,
  validateMarkdownDocument,
} from './markdown-document-policy.js';

// Count real remark parses so the fast path and the pre-parse fail-closed guard
// are observed directly instead of inferred from a wall-clock bound. The wrapper
// delegates to the real parser, so every other test keeps its normal behaviour.
const parseCounter = vi.hoisted(() => ({ calls: 0 }));
vi.mock('remark-parse', async (importOriginal) => {
  const actual = (await importOriginal()) as {
    default: (this: unknown, options?: unknown) => void;
  };
  return {
    default(this: { parser?: (doc: string) => unknown }, options?: unknown) {
      actual.default.call(this, options);
      const inner = this.parser!;
      this.parser = (doc: string) => {
        parseCounter.calls += 1;
        return inner(doc);
      };
    },
  };
});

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
    expect(combined.sanitizeStageChanged).toBe(true);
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

    expect(result.sanitizeStageChanged).toBe(false);
    expect(result.hadImage).toBe(false);
    expect(result.richTasks).toBe(1);
    expect(result.text).toContain('```text [source fallback: go]');
    expect(countRichMarkdownTasks(result.text)).toBe(1);
  });

  it('fails closed on single-line deep list markers and sanitizes leading-dot email autolinks', () => {
    const activePolicy = policy();
    expect(
      sanitizeMarkdownDocument(`${'- '.repeat(260)}a]`, activePolicy),
    ).toBe('[markdown omitted: complexity limit exceeded]');
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();

    const emailPolicy = {
      ...policy(),
      normalizeUrl: () => undefined,
    };
    expect(sanitizeMarkdownDocument('contact a@.b now', emailPolicy)).toBe(
      'contact [link omitted] now',
    );
    expect(emailPolicy.onUrlChange).toHaveBeenCalledWith('url_rejected');
  });

  it('sanitizes an angle autolink whose only trigger is the angle arm', () => {
    const activePolicy = policy();
    expect(
      sanitizeMarkdownDocument('see <javascript:alert(1)> here', activePolicy),
    ).toBe('see [link omitted] here');
    expect(activePolicy.onUrlChange).toHaveBeenCalledWith('url_rejected');
  });

  it.each([
    ['angle-autolink prefilter (R1-8)', `<${'a:'.repeat(32_000)}]`, 2_000],
    ['email-autolink prefilter (R1-1)', `${'a'.repeat(64_000)} @x`, 2_000],
  ])('keeps the %s linear on adversarial runs', (_name, input, bound) => {
    const activePolicy = policy();
    const startedAt = performance.now();
    sanitizeMarkdownDocument(input, activePolicy);
    expect(performance.now() - startedAt).toBeLessThan(bound);
  });

  it('fails closed at the container-depth bound without parsing (R1-14)', () => {
    const activePolicy = policy();
    parseCounter.calls = 0;
    const startedAt = performance.now();
    expect(
      sanitizeMarkdownDocument(`${'- '.repeat(4_000)}a]`, activePolicy),
    ).toBe('[markdown omitted: complexity limit exceeded]');
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
    expect(parseCounter.calls).toBe(0);
  });

  it('exempts thematic-break lines from the container-depth fail-closed guard', () => {
    // Trailing `\n]` guarantees each input passes `mayContainNavigableMarkdown`
    // and reaches `scanMarkdownSourceBudget`, so removing the thematic-break
    // exemption fails `- ` / `* ` at the depth bound.
    for (const line of ['- '.repeat(300), '* '.repeat(300), '_'.repeat(300)]) {
      const input = `${line}\n]`;
      const activePolicy = policy();
      expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
      expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['script close token', `<script>\n</script>\n${'- '.repeat(4_000)}x]`],
    ['same-line script close', `<script></script>\n${'- '.repeat(4_000)}x]`],
    ['pre close token', `<pre>\n</pre>\n${'- '.repeat(4_000)}x]`],
    ['same-line pre close', `<pre>x</pre>\n${'- '.repeat(4_000)}x]`],
    ['comment close token', `<!--\n-->\n${'- '.repeat(4_000)}x]`],
    ['same-line comment close', `<!-- hi -->\n${'- '.repeat(4_000)}x]`],
    [
      'comment closing line carrying a type-6 tag',
      `<!--\n<div>-->\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'comment across blank line then close',
      `<!--\n\n-->\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'type-3 processing instruction',
      `<?xml version="1.0"?>\n${'- '.repeat(4_000)}x]`,
    ],
    ['type-4 uppercase DOCTYPE', `<!DOCTYPE html>\n${'- '.repeat(4_000)}x]`],
    ['type-4 lowercase doctype', `<!doctype html>\n${'- '.repeat(4_000)}x]`],
    ['type-5 CDATA', `<![CDATA[x]]>\n${'- '.repeat(4_000)}x]`],
    [
      'self-closing script tag cannot interrupt a paragraph',
      `hi\n<script/>\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'type-7 tag with trailing text cannot open a block',
      `<span/> extra\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'type-7 tag with malformed unspaced attributes cannot open a block',
      `<a b="c"d="e">\n${'- '.repeat(4_000)}x]`,
    ],
    ['malformed div slash is not type 6', `<div/foo\n${'- '.repeat(4_000)}x]`],
    [
      'type-7 tag cannot interrupt a paragraph',
      `hi\n<span>\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'type-7 tag after blockquote lazy continuation cannot open a block',
      `> hi\n<span>\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'blockquote lazy continuation preserves inner list container',
      `> - a\npara\npara\n>     ${'- '.repeat(4_000)}x]`,
    ],
    [
      'HTML block opened inside a loose list item closes on dedent',
      `- item\n\n   <span>\n${'- '.repeat(4_000)}x]`,
    ],
    [
      'type-6 block opened inside a loose list item closes on dedent',
      `- item\n\n  <div>\n${'- '.repeat(4_000)}x]`,
    ],
    ['incomplete non-block tag', `hi\n<foo\n${'- '.repeat(4_000)}x]`],
    [
      'indentation-only nesting',
      `${Array.from({ length: 260 }, (_, i) => `${'  '.repeat(i)}- x`).join('\n')}]`,
    ],
    [
      'wide GFM table past the node ceiling',
      [
        '| a | b |',
        '| --- | --- |',
        ...Array.from(
          { length: 4_000 },
          (_, i) => `| [l${i}](https://e.com/${i}) | b |`,
        ),
      ].join('\n'),
    ],
  ])('fails closed before the parse for %s (R2-1)', (_name, input) => {
    const activePolicy = policy();
    parseCounter.calls = 0;
    const startedAt = performance.now();
    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
    // The whole point of the guard: the expensive parse must never run.
    expect(parseCounter.calls).toBe(0);
  });

  it('does not let a type-1 close token terminate a type-6 HTML block or a blank line terminate a type-2 comment', () => {
    for (const input of [
      ['<div>', '</script>', '```', `${'a*'.repeat(3_000)}]`].join('\n'),
      ['<!--', '', '```', `${'a*'.repeat(3_000)}]`].join('\n'),
    ]) {
      const activePolicy = policy();
      parseCounter.calls = 0;
      expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
        '[markdown omitted: complexity limit exceeded]',
      );
      expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
      expect(parseCounter.calls).toBe(0);
    }
  });

  it('keeps legitimate content the R2-1 bounds must not degrade', () => {
    // Genuine type-6 blocks, non-interrupting type-7 blocks (including
    // `<script/>`, `<span>`, `<my-element>`, `</pre>`, `<a b=/>`, and unquoted
    // `=` attribute values), shallow indented code blocks (including inside a
    // list item beyond `maxChildIndent` and after fence/thematic/HTML list
    // termination), pipe-bearing headings/lists after a table, and a GFM table
    // under the node ceiling must all export unchanged.
    const deepMarkers = `${'- '.repeat(4_000)}x]`;
    const controls = [
      `hi\n<div>\n${deepMarkers}`,
      `<script/>\n${deepMarkers}`,
      `<span>\n${deepMarkers}`,
      `<my-element data-k="v">\n${deepMarkers}`,
      `</pre>\n${deepMarkers}`,
      `<a b=/>\n${deepMarkers}`,
      `<a href=?page=1>\n${deepMarkers}`,
      `<x b=a=b>\n${deepMarkers}`,
      `hi\n\n<script/>\n${deepMarkers}`,
      `${' '.repeat(1_020)}x]`,
      `${' '.repeat(600)}- x]`,
      `- a\n${' '.repeat(600)}- x]`,
      // Indented-code staircase inside a list item starting beyond maxChildIndent (5):
      // pins the §5.2 `maxChildIndent` clause (forcing `canOpenListHere = true` degrades it).
      `- a\n${Array.from({ length: 300 }, (_, i) => `${' '.repeat(6 + i * 3)}- x`).join('\n')}]`,
      // List terminated by non-blank block lines (fence, thematic break, list-nested
      // HTML + dedented paragraph) must not keep stale list containers alive (F2).
      `- a\n\`\`\`\nx\n\`\`\`\n    ${'- '.repeat(400)}x]`,
      `- a\n---\n    ${'- '.repeat(400)}x]`,
      `- a\n  <script></script>\npara\n    ${'- '.repeat(400)}x]`,
      `- a\n\n<!-- c -->\n\n    ${'- '.repeat(400)}x]`,
      // Type-7 tag opened on a lazy continuation line belongs to its enclosing container.
      `> - a\n>   para\n<span>\n>     ${'- '.repeat(400)}x]`,
      // Pipe-bearing ATX heading and list items after a table end the table (R2-1).
      `| a | b |\n| --- | --- |\n## x] ${'|'.repeat(20_001)}`,
      `| a | b |\n| --- | --- |\n${Array.from({ length: 3_000 }, (_, i) => `- step ${i} | a | b`).join('\n')}\n]`,
      // 10,500 escaped pipes would exceed 20,000 fake cells if split naively on `|`.
      `| a | b |\n| --- | --- |\n| ${'a \\| '.repeat(10_500)}b | c |\n]`,
      [
        '| a | b |',
        '| --- | --- |',
        ...Array.from(
          { length: 500 },
          (_, i) => `| [l${i}](https://e.com/${i}) | b |`,
        ),
      ].join('\n'),
    ];
    for (const input of controls) {
      const activePolicy = policy();
      expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
      expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
    }
  }, 60_000);

  it('fails closed in validateMarkdownDocument when fenced code exceeds complexity budget without navigable markers', () => {
    const input = `${'*'.repeat(2_100)}\n${Array.from({ length: 105 }, () => '```ts\nx\n```').join('\n')}`;
    const activePolicy = policy();
    const validated = validateMarkdownDocument(input, activePolicy);
    expect(validated).toEqual({
      text: '[markdown omitted: complexity limit exceeded]',
      richTasks: 0,
    });
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  it('keeps a 10,000-line plain log on the parser-skipping fast path without losing soundness on block-per-line input', () => {
    const plainLog = `${Array.from({ length: 10_001 }, (_, i) => `line ${i} ok`).join('\n')}\n]`;
    for (const run of [
      () => sanitizeMarkdownDocument(plainLog, policy()),
      () =>
        sanitizeAndTransformMarkdownDocument(plainLog, policy(), () => true)
          .text,
      () => validateMarkdownDocument(plainLog, policy()).text,
    ]) {
      parseCounter.calls = 0;
      expect(run()).toBe(plainLog);
      expect(parseCounter.calls).toBe(0);
    }

    // Soundness control: 5,000 blank-separated paragraphs exceed the node budget
    // or approach it and must still reach the parser rather than skip blindly.
    const manyParagraphs = `${Array.from({ length: 5_000 }, (_, i) => `p${i}`).join('\n\n')}\n]`;
    parseCounter.calls = 0;
    sanitizeMarkdownDocument(manyParagraphs, policy());
    expect(parseCounter.calls).toBeGreaterThan(0);
  });

  it('does not degrade pipe-heavy prose whose header and delimiter column counts differ', () => {
    // GFM §4.10 requires header and delimiter rows to have the same cell count;
    // mismatched counts stay a shallow paragraph and must not trip the table guard.
    const input = [
      '| a | b | c | d | e |',
      '| --- |',
      ...Array.from(
        { length: 2_500 },
        (_, i) => `| r${i} | c2 | c3 | c4 | c5 |`,
      ),
      ']',
    ].join('\n');
    const activePolicy = policy();
    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
    expect(parseMarkdown(input)).toBeDefined();
  });

  it('does not count pipe-bearing prose after a table as table rows', () => {
    // A blank line ends a GFM table. Without that reset the prose below would
    // accrue the table node lower bound at ~7 nodes/line instead of its real ~2,
    // degrading a document the real tree budget accepts.
    const input = [
      '| a | b |',
      '| --- | --- |',
      '| x | y |',
      '',
      ...Array.from({ length: 3_000 }, (_, i) => `log ${i} a | b | c`),
      ']',
    ].join('\n');
    const activePolicy = policy();
    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
    expect(parseMarkdown(input)).toBeDefined();
  });

  it('sanitizes a bare URL literal whose only trigger is the URL arm (R2-7)', () => {
    const stripQuery = {
      ...policy(),
      normalizeUrl: (source: string) => {
        const url = new URL(source);
        url.search = '';
        return url.toString();
      },
    };
    const input = 'see https://example.com/a?token=s now';
    const expected = 'see https://example.com/a now';

    expect(
      sanitizeAndTransformMarkdownDocument(input, stripQuery, () => true).text,
    ).toBe(expected);
    expect(validateMarkdownDocument(input, stripQuery).text).toBe(expected);
    expect(sanitizeMarkdownDocument(input, stripQuery)).toBe(expected);
  });

  it.each([
    ['oracle', (input: string) => sanitizeMarkdownDocument(input, policy())],
    [
      'sanitizeAndTransform',
      (input: string) =>
        sanitizeAndTransformMarkdownDocument(input, policy(), () => true).text,
    ],
    [
      'validate',
      (input: string) => validateMarkdownDocument(input, policy()).text,
    ],
  ])('skips the parser on the %s fast path (R1-18, R2-8)', (_name, run) => {
    // A single long line ending in `]` trips the navigable gate but has no
    // sanitize target and a tiny AST bound. Observed via the parse counter, not
    // a wall-clock bound: deleting this entry point's early return reds it.
    const input = `${'x'.repeat(250_000)}]`;
    parseCounter.calls = 0;
    const startedAt = performance.now();
    const produced = run(input);
    expect(parseCounter.calls).toBe(0);
    expect(produced).toBe(input);
    // Generous secondary lag guard only; the counter is the load-bearing pin.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('parses when a document does carry a sanitize target', () => {
    // Positive control for the counter: a stuck-at-zero counter cannot make the
    // fast-path tests vacuously green.
    parseCounter.calls = 0;
    sanitizeMarkdownDocument('see [a](https://example.com) now', policy());
    expect(parseCounter.calls).toBeGreaterThan(0);
  });

  it('never accepts a document on the fast path that the real tree budget rejects', () => {
    // Soundness differential for the bound-gated fast path: each corpus is
    // navigable (trailing `]`) but carries no sanitize target, so it reaches the
    // `isAstGuaranteedWithinBudget` skip. Whenever that skip returns the input
    // unchanged, an independent remark parse must also be within budget.
    const corpora: string[] = [];
    for (const n of [1, 50, 120, 200, 250, 254, 255, 256, 260, 300]) {
      corpora.push(`${'- '.repeat(n)}x]`);
      corpora.push(`${'> '.repeat(Math.min(n, 200))}x]`);
      corpora.push(`${'a*'.repeat(n)}x]`);
      corpora.push(`${'  '.repeat(Math.min(n, 200))}- x]`);
    }
    for (let cells = 1; cells <= 40; cells += 1) {
      corpora.push(
        `| ${Array.from({ length: cells }, () => 'c').join(' | ')} | x] |`,
      );
    }
    for (const input of corpora) {
      const activePolicy = policy();
      const result = sanitizeMarkdownDocument(input, activePolicy);
      if (
        result === input &&
        !activePolicy.onComplexityLimit.mock.calls.length
      ) {
        expect(parseMarkdown(input)).toBeDefined();
      }
    }
  });
});
