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
