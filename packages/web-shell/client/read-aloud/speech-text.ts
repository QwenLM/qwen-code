/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const DEFAULT_MAX_CHUNK_CHARS = 240;

const MIN_FENCE_LENGTH = 3;

function openingFence(line: string): { char: string; length: number } | null {
  const stripped = line.replace(/^[ \t]+/, '');
  const char = stripped[0];
  if (char !== '`' && char !== '~') return null;
  let length = 0;
  while (length < stripped.length && stripped[length] === char) length += 1;
  return length >= MIN_FENCE_LENGTH ? { char, length } : null;
}

function closingFenceLength(line: string, char: string): number {
  const trimmed = line.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) return 0;
  }
  return trimmed.length;
}

/**
 * Drops fenced code blocks one line at a time. A backreference cannot express
 * CommonMark's "closing fence at least as long as the opener" rule, and
 * backtracking a fence regex over a long run of fence characters is quadratic:
 * a reply of 64K backticks froze the click handler for over ten seconds.
 */
function stripFencedCodeBlocks(text: string): string {
  const kept: string[] = [];
  let openFence: { char: string; length: number } | null = null;

  for (const line of text.split('\n')) {
    if (openFence) {
      if (closingFenceLength(line, openFence.char) >= openFence.length) {
        openFence = null;
        kept.push('');
      }
      continue;
    }
    const fence = openingFence(line);
    if (fence) {
      openFence = fence;
      kept.push('');
      continue;
    }
    kept.push(line);
  }

  return kept.join('\n');
}

/**
 * Rewrites one link family to its readable text in a single left-to-right pass.
 * `!\[([^\]]*)\]\([^)]*\)` and `\[([^\]]+)\]\([^)]*\)` rescan their unbounded
 * negated classes to end of line at every later start position, which is
 * quadratic on an unmatched run of `[` or `[a](`. Reusing the last `]` found
 * keeps each position O(1), and a missing closer ends the scan because no later
 * position can match either.
 */
function stripLinkMarkup(line: string, image: boolean): string {
  let out = '';
  let closer = -1;
  let i = 0;

  while (i < line.length) {
    const startsHere = image ? line.startsWith('![', i) : line[i] === '[';
    if (!startsHere) {
      out += line[i];
      i += 1;
      continue;
    }

    const open = i + (image ? 2 : 1);
    if (closer < open) {
      closer = line.indexOf(']', open);
      if (closer < 0) break;
    }
    // Links need non-empty text (`[^\]]+`); images accept an empty alt.
    if ((image || closer > open) && line[closer + 1] === '(') {
      const close = line.indexOf(')', closer + 2);
      if (close < 0) break;
      out += line.slice(open, closer);
      i = close + 1;
      continue;
    }

    out += line[i];
    i += 1;
  }

  return i < line.length ? out + line.slice(i) : out;
}

/**
 * Blanks HTML tags in one left-to-right pass. `<\/?[a-zA-Z][^>]*>` rescans
 * `[^>]*` to end of line at every later `<letter` when no `>` follows.
 */
function stripHtmlTags(line: string): string {
  let out = '';
  let i = 0;

  while (i < line.length) {
    const name = line[i + 1] === '/' ? line[i + 2] : line[i + 1];
    const isTag =
      line[i] === '<' && name !== undefined && /[a-zA-Z]/.test(name);

    if (!isTag) {
      out += line[i];
      i += 1;
      continue;
    }

    const close = line.indexOf('>', i);
    if (close < 0) break;
    out += ' ';
    i = close + 1;
  }

  return i < line.length ? out + line.slice(i) : out;
}

function cleanMarkdownLines(raw: string): string {
  const lines = raw.split('\n');
  const out: string[] = [];

  for (const rawLine of lines) {
    let line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      out.push('');
      continue;
    }

    // Drop markdown horizontal rules and table header separator rows.
    if (/^[-*_]{3,}$/.test(trimmed) || /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) {
      continue;
    }

    // Normalize markdown table rows into comma-separated phrases.
    if (trimmed.includes('|') && /^\|.*\|$/.test(trimmed)) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean);
      line = cells.join(', ');
    }

    // Strip heading, blockquote, and list prefixes.
    line = line
      .replace(/^[ \t]*#{1,6}[ \t]+/, '')
      .replace(/^(?:[ \t]*>[ \t]?)+/, '')
      .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '');

    // Convert images and links to their readable text.
    line = stripLinkMarkup(stripLinkMarkup(line, true), false);

    // Remove inline code backticks, HTML tags, and markdown emphasis markers.
    // Two `+` quantifiers over one long backtick run backtrack quadratically.
    line = stripHtmlTags(line.replace(/`+/g, ''))
      .replace(/(\*\*|__|~~)([\s\S]+?)\1/g, '$2')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?;:])/g, '$1$2')
      .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?;:])/g, '$1$2')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    if (line) {
      out.push(line);
    }
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Turns Markdown assistant output into clean prose suitable for TTS.
 * Fenced code blocks are omitted when prose exists around them so long
 * technical replies remain listenable; code-only replies fall back to speaking
 * the unwrapped code text.
 */
export function extractSpeechText(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';

  const withoutFences = stripFencedCodeBlocks(normalized);
  const prose = cleanMarkdownLines(withoutFences);
  if (prose) return prose;

  const unwrappedCode = normalized
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return unwrappedCode;
}

function splitLongSegment(segment: string, maxChars: number): string[] {
  if (segment.length <= maxChars) return [segment];

  // Try splitting on clause boundaries first.
  const clauses = segment.match(/[^,，、:：]+[,，、:：]*\s*/g) ?? [segment];
  const results: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) results.push(trimmed);
    current = '';
  };

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (current && current.length + 1 + clause.length <= maxChars) {
      current = `${current} ${clause}`;
      continue;
    }
    flush();
    if (clause.length <= maxChars) {
      current = clause;
      continue;
    }
    // Fall back to word boundaries, then hard slicing.
    const words = clause.split(/\s+/);
    for (const word of words) {
      if (!word) continue;
      if (current && current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        flush();
        if (word.length <= maxChars) {
          current = word;
        } else {
          for (let i = 0; i < word.length; ) {
            let end = Math.min(i + maxChars, word.length);
            // Never cut a surrogate pair in half; a lone surrogate reaches the
            // speech engine as malformed text.
            if (end < word.length && /[\uDC00-\uDFFF]/.test(word[end]!)) {
              end -= 1;
            }
            results.push(word.slice(i, end));
            i = end;
          }
        }
      }
    }
  }
  flush();
  return results;
}

/**
 * Splits speech text into bounded chunks along paragraph and sentence
 * boundaries so Chromium/mobile speech synthesis does not silently stall on
 * long utterances.
 */
export function splitSpeechChunks(
  text: string,
  maxChars = DEFAULT_MAX_CHUNK_CHARS,
): string[] {
  const limit = Math.max(40, Math.floor(maxChars));
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length <= limit) {
      chunks.push(paragraph);
      continue;
    }

    const sentences = paragraph.match(/[^.!?。！？;；]+[.!?。！？;；]*/g) ?? [
      paragraph,
    ];
    let current = '';

    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;
      if (current && current.length + 1 + sentence.length <= limit) {
        current = `${current} ${sentence}`;
        continue;
      }
      if (current) {
        chunks.push(current);
        current = '';
      }
      if (sentence.length <= limit) {
        current = sentence;
      } else {
        chunks.push(...splitLongSegment(sentence, limit));
      }
    }
    if (current) chunks.push(current);
  }

  return chunks;
}

/**
 * Infers a BCP-47 language hint from the dominant script of the response so
 * automatic voice selection matches Russian/Chinese/Arabic/Japanese/Korean
 * answers even when the UI uses another language.
 */
export function detectSpeechLang(text: string, fallbackLang: string): string {
  const fallback = fallbackLang.trim() || 'en';
  const kana = (text.match(/[\u3040-\u30FF]/g) ?? []).length;
  if (kana >= 2) return 'ja';
  const hangul = (text.match(/[\uAC00-\uD7AF]/g) ?? []).length;
  if (hangul >= 2) return 'ko';
  const cyrillic = (text.match(/[\u0400-\u04FF]/g) ?? []).length;
  if (cyrillic >= 3) return 'ru';
  const arabic = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
  if (arabic >= 3) return 'ar';
  const han = (text.match(/[\u4E00-\u9FFF]/g) ?? []).length;
  if (han >= 2) {
    return fallback.toLowerCase().startsWith('zh') ? fallback : 'zh-CN';
  }
  return fallback;
}

export interface SpeechVoiceCandidate {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default?: boolean;
}

function normalizeLangTag(lang: string): string {
  return lang.trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Selects a voice honoring the `localOnly` privacy constraint.
 * Returns `null` if no eligible voice exists (callers must fail closed when
 * `localOnly` is enabled).
 */
export function selectSpeechVoice<T extends SpeechVoiceCandidate>(
  voices: readonly T[],
  options: { localOnly: boolean; voiceURI: string; lang: string },
): T | null {
  const eligible = options.localOnly
    ? voices.filter((voice) => voice.localService)
    : [...voices];
  if (eligible.length === 0) return null;

  if (options.voiceURI) {
    const pinned = eligible.find(
      (voice) => voice.voiceURI === options.voiceURI,
    );
    if (pinned) return pinned;
  }

  const target = normalizeLangTag(options.lang);
  const primary = target.split('-')[0] ?? '';

  const exactDefault = eligible.find(
    (voice) => normalizeLangTag(voice.lang) === target && voice.default,
  );
  if (exactDefault) return exactDefault;

  const exact = eligible.find(
    (voice) => normalizeLangTag(voice.lang) === target,
  );
  if (exact) return exact;

  if (primary) {
    const primaryDefault = eligible.find(
      (voice) =>
        normalizeLangTag(voice.lang).split('-')[0] === primary && voice.default,
    );
    if (primaryDefault) return primaryDefault;

    const primaryMatch = eligible.find(
      (voice) => normalizeLangTag(voice.lang).split('-')[0] === primary,
    );
    if (primaryMatch) return primaryMatch;
  }

  return eligible.find((voice) => voice.default) ?? eligible[0] ?? null;
}
