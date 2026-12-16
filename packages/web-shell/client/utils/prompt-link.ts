import { readNavigationUrl } from './navigationUrl';
import { inferStandaloneBasePath } from './sessionPath';

const HIDDEN_CHARACTERS =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u{E0000}-\u{E0FFF}]/gu;
const MAX_PROMPT_LINK_LENGTH = 8000;

export interface ParsedPromptLink {
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly text: string;
  readonly removed: number;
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

export function parsePromptLink(url: URL): ParsedPromptLink | undefined {
  const values = new URLSearchParams(url.hash.slice(1)).getAll('prompt');
  if (!values.length) return undefined;
  const basePath = inferStandaloneBasePath(url.pathname);
  const route = readNavigationUrl(url, basePath);
  if (route?.page !== 'chat' || route.context) return undefined;
  if (!route.sessionId && /(?:^|\/)session(?:\/|$)/.test(url.pathname)) {
    return undefined;
  }
  const raw = values[0];
  let removed = 0;
  const text =
    values.length !== 1 || raw.length > MAX_PROMPT_LINK_LENGTH
      ? ''
      : raw
          .replace(/\r\n?|[\u2028\u2029]/g, '\n')
          .replace(
            HIDDEN_CHARACTERS,
            (char, offset: number, source: string) => {
              if (char === '\n' || char === '\t') return char;
              if (
                (char === '\uFE0F' || char === '\uFE0E') &&
                isAllowedEmojiPresentation(char, offset, source)
              ) {
                return char;
              }
              if (char === '\u200D' && isAllowedEmojiJoiner(offset, source)) {
                return char;
              }
              removed += 1;
              return '';
            },
          )
          .trim();
  return {
    sessionId: route.sessionId,
    workspaceId: route.workspaceId,
    text: /^[!/]/u.test(text) ? '' : text,
    removed,
  };
}

export function takePromptLink(): ParsedPromptLink | undefined {
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  if (!params.has('prompt')) return undefined;
  const link = parsePromptLink(url);
  params.delete('prompt');
  url.hash = params.toString();
  window.history.replaceState(window.history.state, '', url);
  return link;
}
