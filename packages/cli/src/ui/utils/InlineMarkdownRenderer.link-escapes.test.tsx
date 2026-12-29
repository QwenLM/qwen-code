/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import { renderWithProviders } from '../../test-utils/render.js';
import { InfoMessage } from '../components/messages/StatusMessages.js';
import { RenderInline } from './InlineMarkdownRenderer.js';
import { TableRenderer } from './TableRenderer.js';
import { unescapeMarkdownLinkLabel } from './inline-math.js';
import {
  HYPERLINK_ENV_KEYS,
  INK_INLINE_MARKDOWN_PATTERN,
  MD_LINK_CAPTURE,
  MD_LINK_PATTERN,
} from './osc8.js';

describe('inline markdown link label escape handling', () => {
  const savedEnv = { ...process.env };
  const savedIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    process.env = { ...savedEnv };
    for (const key of HYPERLINK_ENV_KEYS) {
      delete process.env[key];
    }
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: savedIsTTY,
    });
  });

  it('unescapes CommonMark punctuation escapes with backslash parity', () => {
    expect(
      unescapeMarkdownLinkLabel(String.raw`\[bug\] \_urgent\_ \&amp;`),
    ).toBe('[bug] _urgent_ &amp;');
    expect(unescapeMarkdownLinkLabel(String.raw`\\z`)).toBe('\\z');
    expect(unescapeMarkdownLinkLabel(String.raw`\\\$`)).toBe('\\$');
    expect(unescapeMarkdownLinkLabel(String.raw`$x \\$`)).toBe('$x \\$');
  });

  it('captures a link label with escaped brackets without swallowing following text', () => {
    const linkMatch =
      '[\\[img\\] (https://evil.com/x) alert (sub-1)](qwen-session://sub-1)'.match(
        MD_LINK_CAPTURE,
      );
    expect(linkMatch?.[1]).toBe('\\[img\\] (https://evil.com/x) alert (sub-1)');
    expect(linkMatch?.[2]).toBe('qwen-session://sub-1');
  });

  it('renders completion displayText with special titles in InfoMessage without literal escapes or leaked inner URLs', () => {
    const BT = '\u0060';
    const label = [
      'Fix \\[bug\\] \\<https://evil.com\\> \\',
      BT,
      'x\\',
      BT,
      ' \\$y\\$ \\*a\\* \\~b\\~ \\_urgent\\_ \\&amp; \\\\z (sub-1)',
    ].join('');
    const md = `Sub-session [${label}](qwen-session://sub-1) completed.`;
    const { lastFrame } = renderWithProviders(<InfoMessage text={md} />);
    const frame = stripAnsi(lastFrame() ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    expect(frame).toContain(
      `Sub-session Fix [bug] <https://evil.com> ${BT}x${BT} $y$ *a* ~b~ _urgent_ &amp; \\z (sub-1) (qwen-session://sub-1) completed.`,
    );
    expect(frame).not.toContain('\\[');
    expect(frame).not.toContain('\\$');
    expect(frame).not.toContain('https://evil.com (');
    expect(frame).toContain('(qwen-session://sub-1)');
  });

  it('keeps ordinary markdown links and titles with parentheses intact', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline
        text={
          'Sub-session [Fix (api) v2 (ab12cd34)](qwen-session://ab12cd34) completed.'
        }
      />,
    );
    expect(
      stripAnsi(lastFrame() ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'Sub-session Fix (api) v2 (ab12cd34) (qwen-session://ab12cd34) completed.',
    );
  });

  it('renders adversarial session titles literally with a single intact session link in TUI', () => {
    const cases: Array<[string, string]> = [
      ['PR _urgent_ fix', String.raw`PR \_urgent\_ fix`],
      ['Fix &amp; <x>', String.raw`Fix \&amp; \<x\>`],
      [
        '![img](https://example.com/x.png) alert',
        String.raw`!\[img\](https://example.com/x.png) alert`,
      ],
      [
        '[link](https://evil.com) click',
        String.raw`\[link\](https://evil.com) click`,
      ],
      [
        'Fix [bug] <https://evil.com>',
        String.raw`Fix \[bug\] \<https://evil.com\>`,
      ],
      [
        'a *b* ~c~ `d` $e$',
        ['a \\*b\\* \\~c\\~ \\', '\u0060d\\', '\u0060 \\$e\\$'].join(''),
      ],
      ['back\\slash (ok) [x]', String.raw`back\\slash (ok) \[x\]`],
      ['PR 4 · 目录备份 CLI', 'PR 4 · 目录备份 CLI'],
    ];
    for (const [title, escapedLabel] of cases) {
      const md = `Sub-session [${escapedLabel} (sub-1)](qwen-session://sub-1) completed.`;
      const { lastFrame } = renderWithProviders(<InfoMessage text={md} />);
      const frame = stripAnsi(lastFrame() ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      expect(frame).toContain(
        `Sub-session ${title} (sub-1) (qwen-session://sub-1) completed.`,
      );
      expect(frame).not.toContain('\\[');
      expect(frame).not.toContain('\\_');
    }
  });

  it('prefers inner links without swallowing them and scans unlinked bracket prose linearly', () => {
    const tokens = [
      ...'[outer [victim](https://bank.com) and tail](https://evil.com)'.matchAll(
        new RegExp(MD_LINK_PATTERN, 'g'),
      ),
    ];
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.[0].match(MD_LINK_CAPTURE)?.slice(1)).toEqual([
      'victim',
      'https://bank.com',
    ]);

    const start = performance.now();
    const unlinked = [
      ...'[a] '.repeat(32_000).matchAll(new RegExp(MD_LINK_PATTERN, 'g')),
    ];
    expect(unlinked).toHaveLength(0);
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('does not backtrack exponentially on unclosed labels containing inline code spans', () => {
    const BT = '\u0060';
    const backtickRunAttack = '[' + BT.repeat(40);
    const codePairAttack =
      '[' +
      Array.from({ length: 20 }, () => BT + 'a' + BT).join('') +
      '](xxxxx ';
    const streamAttack =
      '[compare ' +
      Array.from({ length: 20 }, () => BT + 'foo' + BT + ' ').join('');

    for (const s of [backtickRunAttack, codePairAttack, streamAttack]) {
      const t0 = performance.now();
      [...s.matchAll(new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g'))].forEach(
        () => undefined,
      );
      expect(performance.now() - t0).toBeLessThan(200);
    }
    const { lastFrame } = renderWithProviders(
      <InfoMessage text={codePairAttack} />,
    );
    expect(stripAnsi(lastFrame() ?? '')).not.toHaveLength(0);
  });

  it('closes single-backtick code spans at the next backtick without backslash escapes (CommonMark)', () => {
    const BT = '\u0060';
    const s =
      '[' +
      BT +
      'a\\' +
      BT +
      ' [inner](https://bank.com) ' +
      BT +
      '](https://evil.com)';
    const tokens = [...s.matchAll(new RegExp(MD_LINK_PATTERN, 'g'))];
    const urls = tokens.map((t) => t[0].match(MD_LINK_CAPTURE)?.[2]);
    expect(urls).toContain('https://bank.com');
    expect(urls).not.toContain('https://evil.com');
  });

  it('respects odd/even backslash parity before link brackets and avoids quadratic rescans', () => {
    const escaped = [
      ...String.raw`\[click](https://evil.com)`.matchAll(
        new RegExp(MD_LINK_PATTERN, 'g'),
      ),
    ];
    expect(escaped).toHaveLength(0);
    const unescapedPair = [
      ...String.raw`\\[click](https://evil.com)`.matchAll(
        new RegExp(MD_LINK_PATTERN, 'g'),
      ),
    ];
    expect(unescapedPair).toHaveLength(1);
    expect(unescapedPair[0]?.[0]).toBe('[click](https://evil.com)');
    const oddTriple = [
      ...String.raw`\\\[click](https://evil.com)`.matchAll(
        new RegExp(MD_LINK_PATTERN, 'g'),
      ),
    ];
    expect(oddTriple).toHaveLength(0);

    const longRun = '\\['.repeat(20_000);
    const start = performance.now();
    const matched = [
      ...longRun.matchAll(new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g')),
    ];
    expect(matched).toHaveLength(0);
    expect(performance.now() - start).toBeLessThan(300);

    const { lastFrame } = renderWithProviders(
      <RenderInline text={String.raw`\[click](https://evil.com)`} />,
    );
    const normalized = stripAnsi(lastFrame() ?? '').replace(/\s+/g, '');
    expect(normalized).toContain(String.raw`\[click](https://evil.com)`);
    expect(normalized).not.toContain('click(https://evil.com)');
  });

  it('keeps brackets inside inline code link labels intact', () => {
    const BT = '\u0060';
    const md = '[' + BT + 'a]b' + BT + '](https://example.com)';
    const { lastFrame } = renderWithProviders(<RenderInline text={md} />);
    const frame = stripAnsi(lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(frame).toContain('a]b');
    expect(frame).toContain('https://example.com');
    expect(frame).not.toContain('b`]');
  });

  it('keeps backslash escapes literal inside inline code link labels while unescaping outside', () => {
    const BT = '\u0060';
    expect(
      unescapeMarkdownLinkLabel(
        'Run ' + BT + '.\\_build.ps1' + BT + ' \\& \\[bug\\]',
      ),
    ).toBe('Run ' + BT + '.\\_build.ps1' + BT + ' & [bug]');

    const { lastFrame } = renderWithProviders(
      <RenderInline
        text={
          '[Run ' + BT + '.\\_build.ps1' + BT + ' \\& \\[bug\\]](./build.md)'
        }
      />,
    );
    const frame = stripAnsi(lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(frame).toContain('Run ' + BT + '.\\_build.ps1' + BT + ' & [bug]');
    expect(frame).toContain('./build.md');

    const table = renderWithProviders(
      <TableRenderer
        headers={['C']}
        rows={[
          ['[Fix \\[CLI\\] ``.\\_build.ps1``](https://example.com/pr/42)'],
        ]}
        contentWidth={120}
      />,
    );
    const tFrame = stripAnsi(table.lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(tFrame).toContain('Fix [CLI]');
    expect(tFrame).toContain('.\\_build.ps1');
    expect(tFrame).not.toContain('._build.ps1');
    expect(tFrame).not.toContain('\\[');
  });

  it('renders plain paired brackets in link labels', () => {
    const one = renderWithProviders(
      <RenderInline text="[API [v2]](./api.md) [Read [map[key]]](./map.md)" />,
    );
    const f1 = stripAnsi(one.lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(f1).toContain('API [v2] (./api.md)');
    expect(f1).toContain('Read [map[key]] (./map.md)');
    expect(f1).not.toContain('[API [v2]]');

    const two = renderWithProviders(
      <RenderInline text="[Fix [CLI] regression](https://example.com/pr/42)" />,
    );
    const f2 = stripAnsi(two.lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(f2).toContain('Fix [CLI] regression');
    expect(f2).not.toContain('[Fix [CLI] regression]');
  });

  it('does not misbind a backtick-fence link to an attacker URL after a mismatched backtick run', () => {
    const BT = '\u0060';
    const text =
      '[' + BT.repeat(4) + '](#one)' + BT.repeat(3) + '](https://evil.com)';
    const { lastFrame } = renderWithProviders(<RenderInline text={text} />);
    const frame = stripAnsi(lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(frame).toContain('(#one)');
    expect(frame).not.toContain('(https://evil.com)');
  });

  it('keeps multi-backtick runs in labels linkable and scans mismatched runs linearly', () => {
    const BT = '\u0060';
    const text =
      '[Example ' +
      BT.repeat(3) +
      'a ' +
      BT.repeat(4) +
      ' b' +
      BT.repeat(3) +
      '](./build.md)';
    expect(text.match(new RegExp(MD_LINK_PATTERN))?.[0]).toBe(text);

    const unclosed =
      Array.from(
        { length: 4_000 },
        () => '[' + BT.repeat(4) + ' ' + BT.repeat(3),
      ).join(' ') + ' trailing';
    const t0 = performance.now();
    [
      ...unclosed.matchAll(new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g')),
    ].forEach(() => undefined);
    expect(performance.now() - t0).toBeLessThan(300);
  });

  it('keeps long prose links intact in both tokenization and capture', () => {
    const label = 'long caption '.repeat(20) + 'end';
    const text = `[${label}](./notes.md)`;
    expect(text.match(new RegExp(MD_LINK_PATTERN))?.[0]).toBe(text);
    expect(text.match(MD_LINK_CAPTURE)?.slice(1)).toEqual([
      label,
      './notes.md',
    ]);
  });

  it('protects inner links and brackets inside code spans within link labels', () => {
    const BT = '\u0060';
    const label = `Fix ${BT}a [x](https://evil.com)${BT} [v2]`;
    const text = `[${label}](./outer.md)`;
    expect([...text.matchAll(new RegExp(MD_LINK_PATTERN, 'g'))]).toHaveLength(
      1,
    );
    expect(text.match(new RegExp(MD_LINK_PATTERN))?.[0]).toBe(text);
    expect(text.match(MD_LINK_CAPTURE)?.slice(1)).toEqual([
      label,
      './outer.md',
    ]);

    const { lastFrame } = renderWithProviders(<RenderInline text={text} />);
    const frame = stripAnsi(lastFrame() ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    expect(frame).toBe(`${label} (./outer.md)`);
  });

  it('links labels with three or more nested bracket levels and scans overflow linearly', () => {
    const nest = (depth: number): string => {
      let label = 'd';
      for (let i = 0; i < depth; i++) label = `b${i} [${label}]`;
      return label;
    };
    for (const depth of [3, 4, 8]) {
      const label = nest(depth);
      const text = `[${label}](https://example.com)`;
      expect(text.match(new RegExp(MD_LINK_PATTERN))?.[0]).toBe(text);
      expect(text.match(MD_LINK_CAPTURE)?.slice(1)).toEqual([
        label,
        'https://example.com',
      ]);
      const { lastFrame } = renderWithProviders(<RenderInline text={text} />);
      const frame = stripAnsi(lastFrame() ?? '').replace(/\s+/g, ' ');
      expect(frame).toContain(`${label} (https://example.com)`);
      expect(frame).not.toContain('](https://example.com)');
    }

    const literal = '[a [b [c [d]]]](https://example.com)';
    expect(literal.match(MD_LINK_CAPTURE)?.slice(1)).toEqual([
      'a [b [c [d]]]',
      'https://example.com',
    ]);

    const innerFirst =
      '[outer [victim](https://bank.com) and tail](https://evil.com)';
    const tokens = [...innerFirst.matchAll(new RegExp(MD_LINK_PATTERN, 'g'))];
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.[0].match(MD_LINK_CAPTURE)?.[2]).toBe('https://bank.com');

    const unclosed =
      Array.from(
        { length: 8_000 },
        (_, i) => '['.repeat((i % 12) + 1) + 'a [b ',
      ).join('') + ' trailing';
    const t0 = performance.now();
    [
      ...unclosed.matchAll(new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g')),
    ].forEach(() => undefined);
    expect(performance.now() - t0).toBeLessThan(300);
  });
});
