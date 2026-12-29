import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { splitComposerTagContentByAnnotations } from './composerTag';
import { parseReplyQuotesFromMessage } from './reply-quote';

const MAX_PROMPT_TITLE_LENGTH = 40;
const MIN_PROMPT_TITLE_LENGTH = 4;
// C1 controls (U+0080–U+009F), built from a string so the source stays free of
// control-character regex literals (eslint no-control-regex).
const C1_CONTROL_CHARS = new RegExp('[\\u0080-\\u009f]', 'g');
// Unicode Bidi_Control marks — ALM (U+061C), LRM/RLM (U+200E/200F), the
// embedding/override set (U+202A..U+202E), and the isolates (U+2066..U+2069): a
// Trojan-Source-style reordering defense for the session list, mirroring the
// daemon's own session namers. Built from a string (not a literal regex) so no
// invisible control chars appear in the source.
const BIDI_CONTROL_MARKS = new RegExp(
  '[\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]',
  'g',
);
const BUILTIN_COMPOSER_TAG_KINDS = new Set<string | undefined>([
  'extension',
  'file',
  'mcp',
  'session',
  'skill',
]);

export interface TitleFromPromptOptions {
  /** Minimum title length in code points (default: 4). */
  minTitleLength?: number;
  /**
   * Title length cap (default: 40). Without `truncate`, prompts beyond the
   * cap are rejected so the fast-model title can take over. With `truncate`,
   * the title is cut to the cap counted in UTF-16 units on code-point
   * boundaries (a surrogate pair is two units): the daemon clamps
   * displayName in units as well, so the cut can never land mid-character
   * or diverge from the stored value.
   */
  maxTitleLength?: number;
  /**
   * Fold newlines into spaces instead of rejecting the prompt (default:
   * reject).
   */
  allowMultiLine?: boolean;
  /**
   * Cut the title to `maxTitleLength` instead of rejecting it (default:
   * reject).
   */
  truncate?: boolean;
  /**
   * Drop `<quoted-message>…</quoted-message>` fences around the quoted
   * fragment before deriving the title, so the title reads as the quoted
   * text plus the typed question (default: keep the markers).
   */
  stripQuoteFences?: boolean;
  /**
   * Fold C1 control characters (U+0080–U+009F) into spaces instead of
   * rejecting the prompt (default: reject). The daemon title route declines
   * only C0/DEL, so callers that persist the title through it can keep
   * naming prompts that carry C1; C0 and DEL are still rejected.
   */
  foldC1Controls?: boolean;
  /**
   * Composer input annotations; when a prompt references a custom
   * (non-builtin) tag among them, the prompt is left for the fast-model
   * title instead.
   */
  inputAnnotations?: readonly DaemonInputAnnotation[];
}

/**
 * Derive a session title from the first prompt when the prompt itself is
 * already a usable short title. Returns undefined for anything the fast-model
 * title should handle instead: multi-line prompts, long prompts, and a bare
 * slash command with no arguments, or a custom tag.
 *
 * Options let other title consumers relax the main-session rules without
 * forking the sanitization (side tasks derive the tab title and the daemon
 * rename from the same prompt, so they fold multi-line prompts, name short
 * prompts, and truncate instead of deferring to the model title). Defaults
 * preserve the main-session behavior.
 *
 * Deliberately lighter than core's `sanitizeTitle`: this runs in the browser
 * bundle, which must not pull in the model client. Keep the trailing
 * punctuation class in sync with that helper.
 */
export function titleFromPrompt(
  text: string,
  options: TitleFromPromptOptions = {},
): string | undefined {
  const {
    minTitleLength = MIN_PROMPT_TITLE_LENGTH,
    maxTitleLength = MAX_PROMPT_TITLE_LENGTH,
    allowMultiLine = false,
    truncate = false,
    stripQuoteFences = false,
    foldC1Controls = false,
    inputAnnotations,
  } = options;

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

  let trimmed = effectiveText.trim();
  if (!trimmed) return undefined;
  let strippedQuoteFence = false;
  if (stripQuoteFences) {
    const before = trimmed.length;
    trimmed = trimmed
      .replace(
        /^<quoted-message\b[^>]*>\s*([\s\S]*?)\s*<\/quoted-message>\s*/,
        '$1 ',
      )
      .trim();
    strippedQuoteFence = trimmed.length !== before;
  }
  if (foldC1Controls) {
    trimmed = trimmed.replace(C1_CONTROL_CHARS, ' ');
  }
  if (/[\r\n]/.test(trimmed)) {
    if (!allowMultiLine) return undefined;
    trimmed = trimmed.replace(/[\r\n]+/g, ' ');
  }
  // Bidi marks never persist: stored in a title they would flip the display
  // direction of the session list. Stripped outright for every caller,
  // mirroring the daemon's own session namers.
  trimmed = trimmed.replace(BIDI_CONTROL_MARKS, '');

  const title = trimmed
    .replace(/^[>*#\-+`"'\s]+/, '')
    .replace(/[`"'\s]+$/, '')
    .replace(/[.!?。！？,，;；:：]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  const codePoints = Array.from(title);
  if (codePoints.length < minTitleLength) return undefined;
  // With truncate, the dropped tail is not part of the title, so the
  // control-character scan and the slash guard run over the retained prefix
  // only; the non-truncate path validates the whole title as before. The
  // cap counts UTF-16 units on code-point boundaries: the daemon clamps
  // displayName in units too, so the client cut matches the daemon's count
  // and can never split a surrogate pair.
  let retained = title;
  if (truncate && title.length > maxTitleLength) {
    const kept: string[] = [];
    let units = 0;
    for (const character of codePoints) {
      if (units + character.length > maxTitleLength) break;
      kept.push(character);
      units += character.length;
    }
    // Truncation can expose a separator that was inside the prompt.
    retained = kept.join('').replace(/[.!?。！？,，;；:：\s]+$/, '');
    if (Array.from(retained).length < minTitleLength) return undefined;
  }

  // C0 and DEL cannot be persisted as a title (the daemon rejects them) and
  // must not become a client-only pending label. A loop keeps the source free
  // of control-character regex literals (eslint no-control-regex); C1 is
  // already folded to spaces when foldC1Controls is set.
  for (const character of retained) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return undefined;
    }
  }

  if (!truncate && codePoints.length > maxTitleLength) return undefined;
  // `/verify-pr 15361` is already a title; `/review` alone is not.
  if (/^\/\S+$/.test(retained)) return undefined;
  // Custom-tag check on one consistent (text, annotations) pair: after a
  // stripped quote fence the original-text offsets no longer match the
  // re-based text, so fall back to the untouched pair; otherwise check
  // the quote-stripped body with its re-based annotations.
  const tagCheckText = strippedQuoteFence ? text : effectiveText;
  const tagCheckAnnotations = strippedQuoteFence
    ? inputAnnotations
    : effectiveAnnotations;
  if (
    tagCheckAnnotations?.length &&
    splitComposerTagContentByAnnotations(
      tagCheckText,
      tagCheckAnnotations,
    ).some(
      (segment) =>
        segment.type === 'reference' &&
        !BUILTIN_COMPOSER_TAG_KINDS.has(segment.tag.kind),
    )
  ) {
    return undefined;
  }
  return retained;
}
