/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readNavigationUrl } from './navigationUrl';
import { parseReplyQuotesFromMessage } from './reply-quote';
import { buildSessionPathname, inferStandaloneBasePath } from './sessionPath';

const HIDDEN_CHARACTER =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u{E0000}-\u{E0FFF}]/u;
const HIDDEN_CHARACTERS =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u{E0000}-\u{E0FFF}]/gu;
export const MAX_PROMPT_LINK_LENGTH = 8000;
export const PROMPT_LINK_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TAG_END = 0xe007f;
const RGI_TAG_SEQUENCES = ['🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '🏴󠁧󠁢󠁷󠁬󠁳󠁿'];
const MAX_RGI_TAG_SEQUENCE_LENGTH = Math.max(
  ...RGI_TAG_SEQUENCES.map((sequence) => sequence.length),
);

export interface ParsedPromptLink {
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly text: string;
  readonly removed: number;
  readonly linkId?: string;
}

export function promptLinkWorkspaceId(
  workspaces: readonly { id: string; cwd: string }[],
  cwd: string | undefined,
): string | undefined {
  return cwd ? workspaces.find((entry) => entry.cwd === cwd)?.id : undefined;
}

function isAllowedEmojiPresentation(
  char: string,
  offset: number,
  source: string,
): boolean {
  const before = source.slice(Math.max(0, offset - 4), offset);
  if (/\p{Extended_Pictographic}$/u.test(before)) return true;
  return (
    char === '\uFE0F' &&
    /[#*0-9]$/u.test(before) &&
    source[offset + 1] === '\u20E3'
  );
}

function isAllowedEmojiJoiner(offset: number, source: string): boolean {
  const before = source.slice(Math.max(0, offset - 6), offset);
  const after = source.slice(offset + 1, offset + 3);
  return (
    /\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?$/u.test(before) &&
    /^\p{Extended_Pictographic}/u.test(after)
  );
}

function isScriptNeighbor(char: string | undefined): boolean {
  return Boolean(
    char && /^[\p{L}\p{M}]$/u.test(char) && !HIDDEN_CHARACTER.test(char),
  );
}

function isAllowedScriptJoiner(
  char: string,
  offset: number,
  source: string,
): boolean {
  if (char !== '\u200C' && char !== '\u200D') return false;
  const before = Array.from(source.slice(Math.max(0, offset - 8), offset));
  const after = Array.from(source.slice(offset + 1, offset + 9));
  return (
    isScriptNeighbor(before[before.length - 1]) && isScriptNeighbor(after[0])
  );
}

function isTagCode(code: number): boolean {
  return code >= 0xe0020 && code <= TAG_END;
}

function codePointBefore(
  source: string,
  index: number,
): { code: number; start: number } | undefined {
  if (index <= 0) return undefined;
  const low = source.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = source.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return {
        code: (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000,
        start: index - 2,
      };
    }
  }
  return { code: low, start: index - 1 };
}

function isAllowedTagSequenceOffset(offset: number, source: string): boolean {
  let start = offset;
  for (;;) {
    if (offset - start >= MAX_RGI_TAG_SEQUENCE_LENGTH) return false;
    const previous = codePointBefore(source, start);
    if (!previous || !isTagCode(previous.code)) break;
    start = previous.start;
  }
  const flag = codePointBefore(source, start);
  if (flag?.code !== 0x1f3f4) return false;
  return RGI_TAG_SEQUENCES.some(
    (sequence) =>
      source.startsWith(sequence, flag.start) &&
      offset >= start &&
      offset < flag.start + sequence.length,
  );
}

function hasMalformedSessionPath(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  const sessionIndex = segments.indexOf('session');
  if (sessionIndex === -1) return false;
  if (sessionIndex === segments.length - 1) return segments.length === 1;
  return sessionIndex !== segments.length - 2;
}

export function promptLinkTextStartsWithCommand(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^[!/]/u.test(trimmed)) return true;
  const body = parseReplyQuotesFromMessage(trimmed).body.trimStart();
  return /^[!/]/u.test(body);
}

export function sanitizePromptLinkText(raw: string): {
  text: string;
  removed: number;
} {
  let removed = 0;
  const cleaned =
    raw.length > MAX_PROMPT_LINK_LENGTH
      ? ''
      : raw
          .replace(/\r\n?|[\u2028\u2029]/g, '\n')
          .replace(
            HIDDEN_CHARACTERS,
            (char, offset: number, source: string) => {
              if (char === '\n' || char === '\t') return char;
              const code = char.codePointAt(0) ?? 0;
              if (
                code >= 0xe0020 &&
                code <= TAG_END &&
                isAllowedTagSequenceOffset(offset, source)
              ) {
                return char;
              }
              if (
                (char === '\uFE0F' || char === '\uFE0E') &&
                isAllowedEmojiPresentation(char, offset, source)
              ) {
                return char;
              }
              if (char === '\u200D' && isAllowedEmojiJoiner(offset, source)) {
                return char;
              }
              if (isAllowedScriptJoiner(char, offset, source)) return char;
              removed += 1;
              return '';
            },
          )
          .trim();
  return {
    text: promptLinkTextStartsWithCommand(cleaned) ? '' : cleaned,
    removed,
  };
}

export function buildTrackedPromptLinkUrl(
  page: URL,
  link: { id: string; workspaceId?: string; sessionId?: string },
): string {
  const url = new URL(page.origin);
  url.pathname = buildSessionPathname(page.pathname, link.sessionId);
  if (link.workspaceId) {
    url.searchParams.set('workspace', link.workspaceId);
  }
  const hash = new URLSearchParams();
  hash.set('promptLink', link.id);
  url.hash = hash.toString();
  return url.toString();
}

export function parsePromptLink(url: URL): ParsedPromptLink | undefined {
  const hashParams = new URLSearchParams(url.hash.slice(1));
  const inlineValues = hashParams.getAll('prompt');
  const trackedValues = hashParams.getAll('promptLink');
  if (!inlineValues.length && !trackedValues.length) return undefined;
  const basePath = inferStandaloneBasePath(url.pathname);
  const route = readNavigationUrl(url, basePath);
  if (route?.page !== 'chat' || route.context) return undefined;
  if (!route.sessionId && hasMalformedSessionPath(url.pathname)) {
    return undefined;
  }
  if (inlineValues.length > 0 && trackedValues.length > 0) {
    return {
      sessionId: route.sessionId,
      workspaceId: route.workspaceId,
      text: '',
      removed: 0,
    };
  }
  if (trackedValues.length > 0) {
    const id = trackedValues[0];
    if (trackedValues.length !== 1 || !PROMPT_LINK_ID_RE.test(id)) {
      return {
        sessionId: route.sessionId,
        workspaceId: route.workspaceId,
        text: '',
        removed: 0,
      };
    }
    return {
      sessionId: route.sessionId,
      workspaceId: route.workspaceId,
      text: '',
      removed: 0,
      linkId: id,
    };
  }
  if (inlineValues.length !== 1) {
    return {
      sessionId: route.sessionId,
      workspaceId: route.workspaceId,
      text: '',
      removed: 0,
    };
  }
  const sanitized = sanitizePromptLinkText(inlineValues[0]);
  return {
    sessionId: route.sessionId,
    workspaceId: route.workspaceId,
    text: sanitized.text,
    removed: sanitized.removed,
  };
}

export function takePromptLink(): ParsedPromptLink | undefined {
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  if (!params.has('prompt') && !params.has('promptLink')) return undefined;
  const link = parsePromptLink(url);
  params.delete('prompt');
  params.delete('promptLink');
  url.hash = params.toString();
  window.history.replaceState(window.history.state, '', url);
  return link;
}

export function listenForPromptLinks(
  onLink: (link: ParsedPromptLink) => void,
  isEnabled: () => boolean = () => true,
): () => void {
  const onHashChange = () => {
    const link = takePromptLink();
    if (link && isEnabled()) onLink(link);
  };
  window.addEventListener('hashchange', onHashChange);
  return () => window.removeEventListener('hashchange', onHashChange);
}
