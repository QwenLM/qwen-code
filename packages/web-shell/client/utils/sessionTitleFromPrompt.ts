import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { splitComposerTagContentByAnnotations } from './composerTag';
import { parseReplyQuotesFromMessage } from './reply-quote';

const MAX_PROMPT_TITLE_LENGTH = 40;
const MIN_PROMPT_TITLE_LENGTH = 4;
const BUILTIN_COMPOSER_TAG_KINDS = new Set<string | undefined>([
  'extension',
  'file',
  'mcp',
  'session',
  'skill',
]);

/**
 * Derive a session title from the first prompt when the prompt itself is
 * already a usable short title. Returns undefined for anything the fast-model
 * title should handle instead: multi-line prompts, long prompts, and a bare
 * slash command with no arguments, or a custom tag.
 *
 * Deliberately lighter than core's `sanitizeTitle`: this runs in the browser
 * bundle, which must not pull in the model client. Keep the trailing
 * punctuation class in sync with that helper.
 */
export function titleFromPrompt(
  text: string,
  inputAnnotations?: readonly DaemonInputAnnotation[],
): string | undefined {
  const parsedQuotes = parseReplyQuotesFromMessage(text);
  const effectiveText =
    parsedQuotes.quotes.length > 0 ? parsedQuotes.body : text;
  const effectiveAnnotations =
    parsedQuotes.quotes.length > 0 && inputAnnotations?.length
      ? inputAnnotations
          .map((annotation) => ({
            ...annotation,
            start: annotation.start - parsedQuotes.bodyStartOffset,
            end: annotation.end - parsedQuotes.bodyStartOffset,
          }))
          .filter(
            (annotation) =>
              annotation.start >= 0 &&
              annotation.end <= parsedQuotes.body.length,
          )
      : inputAnnotations;
  const trimmed = effectiveText.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;

  const title = trimmed
    .replace(/^[>*#\-+`"'\s]+/, '')
    .replace(/[`"'\s]+$/, '')
    .replace(/[.!?。！？,，;；:：]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Control characters cannot be persisted as a title (the daemon rejects
  // them) and must not become a client-only pending label. A loop keeps the
  // source free of control-character regex literals (eslint no-control-regex).
  for (const character of title) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return undefined;
    }
  }

  const length = Array.from(title).length;
  if (length < MIN_PROMPT_TITLE_LENGTH || length > MAX_PROMPT_TITLE_LENGTH) {
    return undefined;
  }
  // `/verify-pr 15361` is already a title; `/review` alone is not.
  if (/^\/\S+$/.test(title)) return undefined;
  if (
    effectiveAnnotations?.length &&
    splitComposerTagContentByAnnotations(
      effectiveText,
      effectiveAnnotations,
    ).some(
      (segment) =>
        segment.type === 'reference' &&
        !BUILTIN_COMPOSER_TAG_KINDS.has(segment.tag.kind),
    )
  ) {
    return undefined;
  }
  return title;
}
