/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  detectSpeechLang,
  extractSpeechText,
  selectSpeechVoice,
  splitSpeechChunks,
  type SpeechVoiceCandidate,
} from './speech-text';

describe('extractSpeechText', () => {
  it('strips markdown syntax while keeping readable prose and identifiers', () => {
    const markdown = [
      '## Summary',
      '',
      'Use **local_only** mode with [Web Speech](https://example.com/spec) and `speechSynthesis`.',
      '',
      '- First *item* with ~~old~~ text',
      '1. [x] Done step',
      '',
      '> Quoted note',
      '',
      '| Engine | Privacy |',
      '| --- | --- |',
      '| Local | Offline |',
    ].join('\n');

    expect(extractSpeechText(markdown)).toBe(
      [
        'Summary',
        '',
        'Use local_only mode with Web Speech and speechSynthesis.',
        '',
        'First item with old text',
        'Done step',
        '',
        'Quoted note',
        '',
        'Engine, Privacy',
        'Local, Offline',
      ].join('\n'),
    );
  });

  it('omits fenced code blocks when surrounding prose exists', () => {
    const markdown = [
      'Here is the fix:',
      '',
      '```ts',
      'const secret = computeValue();',
      '```',
      '',
      'Restart the server afterwards.',
    ].join('\n');

    expect(extractSpeechText(markdown)).toBe(
      'Here is the fix:\n\nRestart the server afterwards.',
    );
  });

  it('falls back to code contents when the entire reply is a fenced code block', () => {
    const markdown = '```bash\necho hello world\n```';
    expect(extractSpeechText(markdown)).toBe('echo hello world');
  });

  it('omits fenced code blocks delimited by four or more backticks', () => {
    const nested = [
      'Before.',
      '',
      '````md',
      '```',
      'const x = 1;',
      '```',
      '````',
      '',
      'After.',
    ].join('\n');

    expect(extractSpeechText(nested)).toBe('Before.\n\nAfter.');
    expect(extractSpeechText('````bash\necho hi\n````')).toBe('echo hi');
  });

  it('accepts a closing fence longer than its opener', () => {
    const markdown = [
      'Before.',
      '',
      '````js',
      'const x = 1;',
      '`````',
      '',
      'After.',
    ].join('\n');

    expect(extractSpeechText(markdown)).toBe('Before.\n\nAfter.');
  });

  it('keeps the prose after an empty fenced block', () => {
    const markdown = ['Before.', '', '```js', '```', '', 'After.'].join('\n');

    expect(extractSpeechText(markdown)).toBe('Before.\n\nAfter.');
  });

  it('normalizes markdown nested inside blockquotes including fenced code and headings', () => {
    const quotedWithProse = [
      'Here is the fix.',
      '',
      '> ```ts',
      '> const secret = computeValue();',
      '> ```',
      '',
      'Restart afterwards.',
    ].join('\n');

    expect(extractSpeechText(quotedWithProse)).toBe(
      'Here is the fix.\n\nRestart afterwards.',
    );
    expect(extractSpeechText('> ### Quoted heading\n> - Quoted item')).toBe(
      'Quoted heading\nQuoted item',
    );
    expect(extractSpeechText('> ```bash\n> echo hi\n> ```')).toBe('echo hi');
  });

  it('keeps trailing prose around list-item fences and inline triple-backtick spans', () => {
    for (const marker of ['- ', '* ', '1. ']) {
      const columnZeroCloser = [
        'Intro.',
        '',
        `${marker}\`\`\`js`,
        '  const x = 1;',
        '```',
        '',
        'Outro.',
      ].join('\n');
      expect(extractSpeechText(columnZeroCloser)).toBe('Intro.\n\nOutro.');

      const indentedCloser = [
        'Intro.',
        '',
        `${marker}\`\`\`js`,
        '  const x = 1;',
        '  ```',
        '',
        'Outro.',
      ].join('\n');
      expect(extractSpeechText(indentedCloser)).toBe('Intro.\n\nOutro.');
    }

    const inlineTriple = [
      'Intro.',
      '',
      '```npm install``` is the command',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(inlineTriple)).toBe(
      'Intro.\n\nnpm install is the command\n\nOutro.',
    );

    const twoBackticks = [
      'Before.',
      '',
      '``not a fence',
      'body',
      '``',
      '',
      'After.',
    ].join('\n');
    expect(extractSpeechText(twoBackticks)).toBe(
      'Before.\n\nnot a fence\nbody\n\nAfter.',
    );
  });

  it('closes list-item fences that carry a list marker and ends an unclosed one at the item boundary', () => {
    const markerCloser = [
      'Intro.',
      '',
      '- ```js',
      '  const x = 1;',
      '- ```',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(markerCloser)).toBe('Intro.\n\nOutro.');

    const orderedCloser = [
      'Intro.',
      '',
      '1. ```js',
      '  const x = 1;',
      '1. ```',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(orderedCloser)).toBe('Intro.\n\nOutro.');

    const starCloser = [
      'Intro.',
      '',
      '* ```js',
      '  x',
      '* ```',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(starCloser)).toBe('Intro.\n\nOutro.');

    const tildeCloser = [
      'Intro.',
      '',
      '- ~~~js',
      '  x',
      '- ~~~',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(tildeCloser)).toBe('Intro.\n\nOutro.');

    const unclosedListFence = [
      'Intro.',
      '',
      '- ```js',
      '  const x = 1;',
      '',
      'Outro.',
    ].join('\n');
    expect(extractSpeechText(unclosedListFence)).toBe('Intro.\n\nOutro.');
  });

  it('preserves angle-bracket identifiers inside inline code while stripping raw HTML tags', () => {
    expect(extractSpeechText('Use `<Button>` and `</div>` tags here.')).toBe(
      'Use <Button> and </div> tags here.',
    );
    expect(
      extractSpeechText('Call `useState<Foo>()` before the effect runs.'),
    ).toBe('Call useState<Foo>() before the effect runs.');
    expect(extractSpeechText('Keep <span>visible</span> text only.')).toBe(
      'Keep visible text only.',
    );
  });

  it('stays linear on long runs of fence characters', () => {
    // The backtracking patterns this replaced took over ten seconds on 64K
    // backticks and froze the Read aloud click handler; this bound still fails
    // that by 5x.
    const started = Date.now();

    expect(extractSpeechText('`'.repeat(65536))).toBe('');
    expect(extractSpeechText(`Explain this: ${'`'.repeat(65536)}`)).toBe(
      'Explain this:',
    );

    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('stays linear on unmatched link and tag runs', () => {
    // `[^\]]+`, `[^)]*` and `[^>]*` rescan to end of line at every later start
    // position, so these four cost 5486 ms, 2190 ms, 1078 ms and 6146 ms at
    // this length before the scanner replaced them. The last one still contains
    // a `]`, so guarding each replace on its closing character does not close
    // the class.
    const started = Date.now();

    const brackets = '['.repeat(65536);
    const tags = '<a'.repeat(32768);
    const unclosedParens = '[a]('.repeat(16384);
    const bracketThenClose = `${'['.repeat(65535)}]`;

    expect(extractSpeechText(brackets)).toBe(brackets);
    expect(extractSpeechText(tags)).toBe(tags);
    expect(extractSpeechText(unclosedParens)).toBe(unclosedParens);
    expect(extractSpeechText(bracketThenClose)).toBe(bracketThenClose);

    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('splitSpeechChunks', () => {
  it('splits long Latin and CJK paragraphs on sentence boundaries within maxChars', () => {
    const text =
      'First sentence is clear. Second sentence adds detail! Third sentence closes the thought?\n\n第一句总结。第二句补充细节！第三句收尾？';
    const chunks = splitSpeechChunks(text, 50);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(50);
    }
    expect(chunks.join(' ')).toContain('First sentence is clear.');
    expect(chunks.join(' ')).toContain('第三句收尾？');
  });

  it('preserves versions, filenames, decimals, and CJK spacing across long paragraphs', () => {
    const latin =
      'Node v1.2.3 ships with the file foo.test.ts and pi 3.14159 plus marker a;b inside one sentence. The second sentence explains how to verify the release artifact. The third sentence ensures this paragraph comfortably exceeds the default chunk limit for splitting.';
    const chunks = splitSpeechChunks(latin, 120);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toContain('v1.2.3');
    expect(chunks[0]).toContain('foo.test.ts');
    expect(chunks[0]).toContain('3.14159');
    expect(chunks[0]).toContain('a;b');
    expect(chunks.join(' ')).toBe(latin);

    const cjk =
      '第一句总结了整体架构。第二句补充了本地语音与隐私保护细节！第三句说明超时与回退行为？第四句作为收尾确认超过分块长度限制。';
    const cjkChunks = splitSpeechChunks(cjk, 40);
    expect(cjkChunks.length).toBeGreaterThan(1);
    expect(cjkChunks.join('')).toBe(cjk);

    // Put `v1.2.3` right across the 40-char chunk boundary so breaking on a
    // non-whitespace dot would split `v1.` and `2.3` into different chunks.
    const boundary = 'Release candidate for build package v1.2.3 is ready.';
    const boundaryChunks = splitSpeechChunks(boundary, 40);
    expect(boundaryChunks.some((chunk) => chunk.includes('v1.2.3'))).toBe(true);
    expect(boundaryChunks.join(' ')).toBe(boundary);
  });

  it('splits an oversized single sentence without dropping characters', () => {
    const longSentence = 'alpha, beta, gamma, delta, epsilon, zeta, eta, theta';
    const chunks = splitSpeechChunks(longSentence, 40);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(40);
    }
    expect(chunks.join(' ')).toContain('theta');
  });

  it('keeps surrogate pairs intact when hard-slicing an oversized token', () => {
    const text = `${'a'.repeat(239)}${'😀'.repeat(80)}${'y'.repeat(50)}`;
    const chunks = splitSpeechChunks(text, 240);
    const loneSurrogate =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(loneSurrogate.test(chunk)).toBe(false);
    }
    expect(chunks.join('')).toBe(text);
  });
});

describe('detectSpeechLang', () => {
  it('infers script-specific languages and falls back for Latin text', () => {
    expect(detectSpeechLang('Привет, это длинный ответ.', 'en')).toBe('ru');
    expect(detectSpeechLang('مرحبا بك في هذا الرد الطويل.', 'en')).toBe('ar');
    expect(detectSpeechLang('这是中文回答内容。', 'en')).toBe('zh-CN');
    expect(detectSpeechLang('這是繁體中文回答內容。', 'zh-TW')).toBe('zh-TW');
    expect(detectSpeechLang('これはテストです。', 'en')).toBe('ja');
    expect(detectSpeechLang('안녕하세요 테스트입니다.', 'en')).toBe('ko');
    expect(detectSpeechLang('Plain English response.', 'en')).toBe('en');
  });
});

describe('selectSpeechVoice', () => {
  const voices: SpeechVoiceCandidate[] = [
    {
      voiceURI: 'remote-en',
      name: 'Google US English',
      lang: 'en-US',
      localService: false,
      default: true,
    },
    {
      voiceURI: 'local-en',
      name: 'Samantha',
      lang: 'en-US',
      localService: true,
      default: false,
    },
    {
      voiceURI: 'local-ru',
      name: 'Milena',
      lang: 'ru-RU',
      localService: true,
      default: false,
    },
    {
      voiceURI: 'remote-ru',
      name: 'Google Russian',
      lang: 'ru-RU',
      localService: false,
      default: false,
    },
  ];

  it('never picks a remote voice when localOnly is true', () => {
    const remoteOnly = voices.filter((v) => !v.localService);
    expect(
      selectSpeechVoice(remoteOnly, {
        localOnly: true,
        voiceURI: '',
        lang: 'en-US',
      }),
    ).toBeNull();

    // Even if voiceURI points to a remote voice, localOnly filters it out.
    const picked = selectSpeechVoice(voices, {
      localOnly: true,
      voiceURI: 'remote-ru',
      lang: 'ru',
    });
    expect(picked?.voiceURI).toBe('local-ru');
  });

  it('matches language automatically and honors explicit eligible voiceURI', () => {
    expect(
      selectSpeechVoice(voices, {
        localOnly: true,
        voiceURI: '',
        lang: 'ru',
      })?.voiceURI,
    ).toBe('local-ru');

    expect(
      selectSpeechVoice(voices, {
        localOnly: false,
        voiceURI: 'remote-ru',
        lang: 'en',
      })?.voiceURI,
    ).toBe('remote-ru');
  });
});
