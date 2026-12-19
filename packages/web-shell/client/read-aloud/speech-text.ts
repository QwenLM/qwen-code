/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const DEFAULT_MAX_CHUNK_CHARS = 240;

const MIN_FENCE_LENGTH = 3;

function stripBlockquotePrefix(line: string): { text: string; depth: number } {
  let i = 0;
  let depth = 0;
  while (i < line.length) {
    let j = i;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    if (line[j] !== '>') break;
    depth += 1;
    j += 1;
    if (line[j] === ' ' || line[j] === '\t') j += 1;
    i = j;
  }
  return { text: i === 0 ? line : line.slice(i), depth };
}

function leadingWhitespaceLength(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i;
}

/** Splits a list marker (`- `, `* `, `1. `) off a line, keeping its column. */
function stripListMarker(line: string): {
  text: string;
  indent: number;
  hasMarker: boolean;
} {
  const indent = leadingWhitespaceLength(line);
  const rest = line.slice(indent);
  const marker = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest);
  if (!marker) return { text: line, indent, hasMarker: false };
  return { text: rest.slice(marker[0].length), indent, hasMarker: true };
}

function openingFence(
  line: string,
): { char: string; length: number; listIndent?: number } | null {
  const marker = stripListMarker(line);
  const stripped = marker.hasMarker
    ? marker.text
    : marker.text.replace(/^[ \t]+/, '');
  const char = stripped[0];
  if (char !== '`' && char !== '~') return null;
  let length = 0;
  while (length < stripped.length && stripped[length] === char) length += 1;
  if (length < MIN_FENCE_LENGTH) return null;
  if (char === '`' && stripped.indexOf('`', length) >= 0) return null;
  return marker.hasMarker
    ? { char, length, listIndent: marker.indent }
    : { char, length };
}

function closingFenceLength(
  line: string,
  char: string,
  allowListMarker = false,
): number {
  const candidate = allowListMarker ? stripListMarker(line).text : line;
  const trimmed = candidate.trim();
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
  let openFence: {
    char: string;
    length: number;
    depth: number;
    listIndent?: number;
  } | null = null;

  for (const line of text.split('\n')) {
    const { text: unquoted, depth } = stripBlockquotePrefix(line);
    if (openFence) {
      if (depth < openFence.depth) {
        openFence = null;
      } else {
        const listScoped = openFence.listIndent !== undefined;
        if (
          depth === openFence.depth &&
          closingFenceLength(unquoted, openFence.char, listScoped) >=
            openFence.length
        ) {
          openFence = null;
          kept.push('');
          continue;
        }
        // CommonMark ends a list item's fence at the list-item boundary: a
        // non-blank line back at (or above) the marker's indentation opens a
        // block outside the item. Fall through so that line is kept.
        const listEndsHere =
          listScoped &&
          depth === openFence.depth &&
          unquoted.trim() !== '' &&
          leadingWhitespaceLength(unquoted) <= openFence.listIndent!;
        if (!listEndsHere) continue;
        openFence = null;
      }
    }
    const fence = openingFence(unquoted);
    if (fence) {
      openFence = { ...fence, depth };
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

/**
 * Strips HTML tags outside CommonMark inline code spans and unwraps backticks
 * in O(n) time so code identifiers like `<Button>` or `useState<Foo>()` survive
 * tag removal while real HTML tags outside code are still blanked.
 */
function stripHtmlTagsAndBackticks(line: string): string {
  if (!line.includes('`')) return stripHtmlTags(line);

  const runStartsByLen = new Map<number, number[]>();
  const runEndAt = new Map<number, number>();
  for (let i = 0; i < line.length; ) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < line.length && line[end] === '`') end += 1;
    const len = end - i;
    runEndAt.set(i, end);
    let list = runStartsByLen.get(len);
    if (!list) {
      list = [];
      runStartsByLen.set(len, list);
    }
    list.push(i);
    i = end;
  }

  const cursorByLen = new Map<number, number>();
  let out = '';
  let plainStart = 0;
  let i = 0;

  while (i < line.length) {
    const end = runEndAt.get(i);
    if (end === undefined) {
      i += 1;
      continue;
    }
    const len = end - i;
    const list = runStartsByLen.get(len)!;
    let cursor = cursorByLen.get(len) ?? 0;
    while (cursor < list.length && list[cursor]! <= i) cursor += 1;
    cursorByLen.set(len, cursor);

    if (cursor < list.length) {
      const closeStart = list[cursor]!;
      const closeEnd = runEndAt.get(closeStart)!;
      if (i > plainStart) {
        out += stripHtmlTags(line.slice(plainStart, i));
      }
      let code = line.slice(end, closeStart);
      if (
        code.length >= 2 &&
        code[0] === ' ' &&
        code[code.length - 1] === ' ' &&
        code.trim().length > 0
      ) {
        code = code.slice(1, -1);
      }
      out += code;
      cursorByLen.set(len, cursor + 1);
      plainStart = closeEnd;
      i = closeEnd;
    } else {
      if (i > plainStart) {
        out += stripHtmlTags(line.slice(plainStart, i));
      }
      plainStart = end;
      i = end;
    }
  }

  if (plainStart < line.length) {
    out += stripHtmlTags(line.slice(plainStart));
  }
  return out;
}

function cleanMarkdownLines(raw: string): string {
  const lines = raw.split('\n');
  const out: string[] = [];

  for (const rawLine of lines) {
    let line = stripBlockquotePrefix(rawLine.trimEnd()).text;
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

    // Strip heading and list prefixes after container prefixes are removed.
    line = line
      .replace(/^[ \t]*#{1,6}[ \t]+/, '')
      .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '');

    // Convert images and links to their readable text.
    line = stripLinkMarkup(stripLinkMarkup(line, true), false);

    // Remove HTML tags outside inline code spans, unwrap backticks, and strip
    // markdown emphasis markers in linear time.
    line = stripHtmlTagsAndBackticks(line)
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
    .split('\n')
    .map((line) => stripBlockquotePrefix(line).text)
    .filter((line) => !openingFence(line))
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return unwrappedCode;
}

interface TextSegment {
  text: string;
  hasSpaceAfter: boolean;
}

function splitByTerminators(
  text: string,
  asciiTerms: string,
  cjkTerms: string,
): TextSegment[] {
  const parts: TextSegment[] = [];
  let start = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    const isCjk = cjkTerms.includes(ch);
    const isAscii = !isCjk && asciiTerms.includes(ch);
    if (!isCjk && !isAscii) {
      i += 1;
      continue;
    }

    let end = i + 1;
    let hasCjk = isCjk;
    while (end < text.length) {
      const next = text[end]!;
      if (cjkTerms.includes(next)) {
        hasCjk = true;
        end += 1;
      } else if (asciiTerms.includes(next)) {
        end += 1;
      } else {
        break;
      }
    }

    // ASCII terminators only break at whitespace or end-of-text so version
    // numbers (v1.2.3), filenames (foo.test.ts), and decimals stay intact.
    const nextChar = text[end];
    const followedByWhitespace = nextChar !== undefined && /\s/.test(nextChar);
    if (hasCjk || end === text.length || followedByWhitespace) {
      const piece = text.slice(start, end).trim();
      let nextStart = end;
      while (nextStart < text.length && /\s/.test(text[nextStart]!)) {
        nextStart += 1;
      }
      if (piece) {
        parts.push({ text: piece, hasSpaceAfter: nextStart > end });
      }
      start = nextStart;
      i = nextStart;
    } else {
      i = end;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) {
    parts.push({ text: tail, hasSpaceAfter: false });
  }
  return parts;
}

function splitLongSegment(segment: string, maxChars: number): string[] {
  if (segment.length <= maxChars) return [segment];

  // Try splitting on clause boundaries first.
  const clauses = splitByTerminators(segment, ',:', '，、：');
  const results: string[] = [];
  let current = '';
  let pendingSpace = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) results.push(trimmed);
    current = '';
    pendingSpace = false;
  };

  for (const { text: clause, hasSpaceAfter } of clauses) {
    if (!clause) continue;
    const joiner = pendingSpace ? ' ' : '';
    if (current && current.length + joiner.length + clause.length <= maxChars) {
      current = `${current}${joiner}${clause}`;
      pendingSpace = hasSpaceAfter;
      continue;
    }
    flush();
    if (clause.length <= maxChars) {
      current = clause;
      pendingSpace = hasSpaceAfter;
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
    pendingSpace = hasSpaceAfter;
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

    const sentences = splitByTerminators(paragraph, '.!?;', '。！？；');
    let current = '';
    let pendingSpace = false;

    for (const { text: sentence, hasSpaceAfter } of sentences) {
      if (!sentence) continue;
      const joiner = pendingSpace ? ' ' : '';
      if (
        current &&
        current.length + joiner.length + sentence.length <= limit
      ) {
        current = `${current}${joiner}${sentence}`;
        pendingSpace = hasSpaceAfter;
        continue;
      }
      if (current) {
        chunks.push(current);
        current = '';
        pendingSpace = false;
      }
      if (sentence.length <= limit) {
        current = sentence;
        pendingSpace = hasSpaceAfter;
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
