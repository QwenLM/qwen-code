const MAX_PROMPT_TITLE_LENGTH = 40;
const MIN_PROMPT_TITLE_LENGTH = 4;
// C1 controls (U+0080–U+009F), built from a string so the source stays free of
// control-character regex literals (eslint no-control-regex).
const C1_CONTROL_CHARS = new RegExp('[\\u0080-\\u009f]', 'g');

export interface TitleFromPromptOptions {
  /** Minimum title length in code points (default: 4). */
  minTitleLength?: number;
  /**
   * Title length cap in code points (default: 40). Without `truncate`,
   * prompts beyond the cap are rejected so the fast-model title can take
   * over; with `truncate`, the title is cut to the cap.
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
}

/**
 * Derive a session title from the first prompt when the prompt itself is
 * already a usable short title. Returns undefined for anything the fast-model
 * title should handle instead: multi-line prompts, long prompts, and a bare
 * slash command with no arguments.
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
  } = options;

  let trimmed = text.trim();
  if (!trimmed) return undefined;
  if (stripQuoteFences) {
    // Quote chips serialize the quoted fragment as <quoted-message>…
    // </quoted-message> inside the first prompt. The title is derived from
    // the quoted text plus the typed question, so the fence wrappers drop
    // out before whitespace normalization and the length cap.
    trimmed = trimmed.replace(/<\/?quoted-message>/g, ' ').trim();
  }
  if (foldC1Controls) {
    trimmed = trimmed.replace(C1_CONTROL_CHARS, ' ');
  }
  if (/[\r\n]/.test(trimmed)) {
    if (!allowMultiLine) return undefined;
    trimmed = trimmed.replace(/[\r\n]+/g, ' ');
  }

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
  // only; the non-truncate path validates the whole title as before.
  const retained =
    truncate && codePoints.length > maxTitleLength
      ? codePoints.slice(0, maxTitleLength).join('')
      : title;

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
  return retained;
}
