/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure helpers for the Artifact tool: validate a self-contained HTML document
 * or body-only fragment has no external dependencies, normalize/wrap it with
 * a meta-enforceable security CSP, and sanitize the title. No I/O — kept
 * side-effect free so it is trivially unit-testable and reused by every
 * publisher backend.
 */

/** Upload/byte ceiling for a published artifact (mirrors CC's MAX_ARTIFACT_BYTES). */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MB

/**
 * Meta-enforceable browser CSP injected into every published HTML artifact as
 * a second no-egress guard. Per CSP3, `<meta http-equiv="Content-Security-Policy">`
 * ignores `frame-ancestors` and `sandbox`, so standalone HTML files cannot
 * enforce framing or origin isolation on their own.
 */
export const ARTIFACT_META_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";

/**
 * Hosting-level CSP header value for HTTP hosts serving published artifacts.
 * Adds `frame-ancestors 'none'` and `sandbox allow-scripts`, which only take
 * effect in an HTTP `Content-Security-Policy` response header. Web Shell's
 * saved preview enforces its own sandboxed iframe boundary instead.
 */
export const ARTIFACT_HOST_CSP_HEADER = `${ARTIFACT_META_CSP} frame-ancestors 'none'; sandbox allow-scripts;`;

const ARTIFACT_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_META_CSP}">`;
const ARTIFACT_CHARSET_META = '<meta charset="utf-8">';
const ARTIFACT_VIEWPORT_META =
  '<meta name="viewport" content="width=device-width, initial-scale=1">';
const ARTIFACT_HEAD_WITH_VIEWPORT = `\n${ARTIFACT_CHARSET_META}\n${ARTIFACT_VIEWPORT_META}\n${ARTIFACT_CSP_META}`;
const ARTIFACT_SYNTHESIZED_HEAD = `<head>${ARTIFACT_HEAD_WITH_VIEWPORT}`;

/** Minimal CSS reset injected into bare body-only fragments so they look sane. */
const CSS_RESET = `*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;padding:1.5rem;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5;color:#1a1a1a;background:#fff}
img,svg,video,canvas{max-width:100%;height:auto}
pre,table{max-width:100%;overflow-x:auto}
:where(a){color:#0969da}`;

const DEFAULT_TITLE = 'Artifact';

/**
 * Collapses whitespace and clamps an artifact title to a sane length. Falls
 * back to a default so the document always has a usable <title>.
 */
export function sanitizeArtifactTitle(raw: string | undefined): string {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return cleaned || DEFAULT_TITLE;
}

/** HTML-escapes the few characters that matter inside a <title> element. */
function escapeForTitle(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Heuristic check that an HTML document or body-only fragment is self-contained
 * with no external dependencies. Returns an error string (model-facing,
 * actionable) or null when the input passes.
 *
 * This is a deliberately simple scanner, not a full HTML/CSS/JS parser: it
 * catches the common mistakes (CDN scripts, external stylesheets/fonts/images,
 * JS network calls, protocol-relative URLs, external base URLs). Publishing
 * also injects a browser CSP as a second no-egress guard.
 */
export function validateSelfContained(input: string): string | null {
  if (!input.trim()) {
    return 'Artifact file is empty — write the page content (a self-contained HTML document or body-only fragment) first.';
  }
  const scan = normalizeAttributeQuotes(input);

  // External resource references (src=/href=/srcset=/poster= → http(s):// or //).
  const extResource =
    /\b(?:src|srcset|poster)\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(scan) ??
    /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(scan);
  if (extResource) {
    return `Artifact must be self-contained — found an external reference (${truncate(extResource[0])}). Inline scripts/styles and embed assets as data: URIs.`;
  }

  const extBase = /<base\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(
    scan,
  );
  if (extBase) {
    return `Artifact must be self-contained — found an external base URL (${truncate(extBase[0])}).`;
  }

  const jsUri = /\b(?:href|src)\s*=\s*["']?\s*javascript\s*:/i.exec(scan);
  if (jsUri) {
    return `Artifact must be self-contained — found a javascript: URI (${truncate(jsUri[0])}). Use inline <script> blocks instead.`;
  }

  const extScript =
    /\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(\s*["']\s*(?:https?|wss?):\/\//i.exec(
      scan,
    ) ??
    /\bimport\s*\(\s*["'](?:https?:)?\/\//i.exec(scan) ??
    /\bwindow\.open\s*\(/i.exec(scan) ??
    /\blocation\.\w+\s*[=(]/i.exec(scan) ??
    /\bnavigator\.sendBeacon\s*\(\s*["']\s*(?:https?:)?\/\//i.exec(scan);
  if (extScript) {
    return `Artifact must be self-contained — found browser network egress (${truncate(extScript[0])}). Embed data in the artifact instead of fetching it at runtime.`;
  }

  // Attribute order is insignificant in HTML: match both halves inside one tag.
  const metaRefresh =
    /<meta\b(?=[^>]*http-equiv\s*=\s*["']?refresh["']?)(?=[^>]*\burl\s*=\s*["']?\s*(?:https?:)?\/\/)[^>]*/i.exec(
      scan,
    );
  if (metaRefresh) {
    return `Artifact must be self-contained — found a meta refresh redirect (${truncate(metaRefresh[0])}).`;
  }

  // External CSS via @import or url(...) (fonts, background images, etc.).
  const extCss =
    /(?:@import\s+(?:url\()?|url\()\s*["']?\s*(?:https?:)?\/\//i.exec(scan);
  if (extCss) {
    return `Artifact must be self-contained — found an external CSS reference (${truncate(extCss[0])}). Inline CSS and embed fonts/images as data: URIs.`;
  }

  return null;
}

function normalizeAttributeQuotes(s: string): string {
  return s
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'");
}

function truncate(s: string, max = 60): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function skipWhitespaceAndComments(html: string, start: number): number {
  let pos = start;
  while (pos < html.length) {
    while (pos < html.length && isAsciiWhitespace(html[pos])) {
      pos++;
    }
    if (html.startsWith('<!--', pos)) {
      // HTML5 abruptly-closed empty comments (<!--> and <!--->) and --!> endings.
      if (html.startsWith('<!-->', pos)) {
        pos += 5;
        continue;
      }
      if (html.startsWith('<!--->', pos)) {
        pos += 6;
        continue;
      }
      const endMatch = /--!?>/.exec(html.slice(pos + 4));
      if (!endMatch) return pos;
      pos = pos + 4 + endMatch.index + endMatch[0].length;
      continue;
    }
    break;
  }
  return pos;
}

/**
 * Scans an HTML5 opening tag's attribute list from right after `<tagName` to
 * the index right after its closing `>`. Only skips `>` inside genuine quoted
 * attribute values (after `=`); any malformed or ambiguous attribute syntax
 * returns -1 so preamble parsing fails closed.
 */
function scanHtmlOpenTagEnd(
  html: string,
  start: number,
  tagNameLen: number,
): number {
  type State =
    | 'beforeAttr'
    | 'attrName'
    | 'afterAttrName'
    | 'beforeAttrValue'
    | 'doubleQuoted'
    | 'singleQuoted'
    | 'afterQuotedValue'
    | 'unquotedValue';

  let state: State = 'beforeAttr';
  for (let i = start + 1 + tagNameLen; i < html.length; i++) {
    const ch = html[i]!;
    switch (state) {
      case 'beforeAttr':
        if (isAsciiWhitespace(ch) || ch === '/') continue;
        if (ch === '>') return i + 1;
        if (ch === '"' || ch === "'" || ch === '<' || ch === '=') return -1;
        state = 'attrName';
        break;
      case 'attrName':
        if (isAsciiWhitespace(ch)) {
          state = 'afterAttrName';
        } else if (ch === '=') {
          state = 'beforeAttrValue';
        } else if (ch === '/') {
          state = 'beforeAttr';
        } else if (ch === '>') {
          return i + 1;
        } else if (ch === '"' || ch === "'" || ch === '<') {
          return -1;
        }
        break;
      case 'afterAttrName':
        if (isAsciiWhitespace(ch)) continue;
        if (ch === '=') {
          state = 'beforeAttrValue';
        } else if (ch === '/') {
          state = 'beforeAttr';
        } else if (ch === '>') {
          return i + 1;
        } else if (ch === '"' || ch === "'" || ch === '<') {
          return -1;
        } else {
          state = 'attrName';
        }
        break;
      case 'beforeAttrValue':
        if (isAsciiWhitespace(ch)) continue;
        if (ch === '"') {
          state = 'doubleQuoted';
        } else if (ch === "'") {
          state = 'singleQuoted';
        } else if (ch === '>') {
          return i + 1;
        } else if (ch === '<' || ch === '=' || ch === '`') {
          return -1;
        } else {
          state = 'unquotedValue';
        }
        break;
      case 'doubleQuoted':
        if (ch === '"') state = 'afterQuotedValue';
        break;
      case 'singleQuoted':
        if (ch === "'") state = 'afterQuotedValue';
        break;
      case 'afterQuotedValue':
        if (isAsciiWhitespace(ch) || ch === '/') {
          state = 'beforeAttr';
        } else if (ch === '>') {
          return i + 1;
        } else {
          return -1;
        }
        break;
      case 'unquotedValue':
        if (isAsciiWhitespace(ch)) {
          state = 'beforeAttr';
        } else if (ch === '>') {
          return i + 1;
        } else if (
          ch === '"' ||
          ch === "'" ||
          ch === '<' ||
          ch === '=' ||
          ch === '`'
        ) {
          return -1;
        }
        break;
      default:
        return -1;
    }
  }
  return -1;
}

function matchDoctype(
  html: string,
  pos: number,
): { start: number; end: number } | null {
  if (html.slice(pos, pos + 9).toLowerCase() !== '<!doctype') return null;
  const boundary = html[pos + 9];
  if (boundary !== '>' && !isAsciiWhitespace(boundary)) {
    return null;
  }
  // Per HTML5 DOCTYPE tokenization, the first `>` always ends the DOCTYPE.
  const endIdx = html.indexOf('>', pos + 9);
  return endIdx === -1 ? null : { start: pos, end: endIdx + 1 };
}

function matchOpenTag(
  html: string,
  pos: number,
  tagName: string,
): { start: number; end: number } | null {
  if (html[pos] !== '<') return null;
  const nameEnd = pos + 1 + tagName.length;
  if (html.slice(pos + 1, nameEnd).toLowerCase() !== tagName) return null;
  const boundary = html[nameEnd];
  if (boundary !== '>' && boundary !== '/' && !isAsciiWhitespace(boundary)) {
    return null;
  }
  const end = scanHtmlOpenTagEnd(html, pos, tagName.length);
  return end === -1 ? null : { start: pos, end };
}

function hasTitleInHead(html: string, start: number): boolean {
  let pos = skipWhitespaceAndComments(html, start);
  while (pos < html.length) {
    // The first non-metadata element ends an implicit head.
    const name = /^<(title|meta|link|base|script|style|noscript|template)\b/i
      .exec(html.slice(pos))?.[1]
      .toLowerCase();
    if (!name) return false;
    const tag = matchOpenTag(html, pos, name);
    if (!tag) return false;
    if (name === 'title') return true;

    pos = tag.end;
    if (name !== 'meta' && name !== 'link' && name !== 'base') {
      const close = new RegExp(`</${name}\\s*>`, 'i').exec(html.slice(pos));
      if (!close) return false;
      pos += close.index + close[0].length;
    }
    pos = skipWhitespaceAndComments(html, pos);
  }
  return false;
}

const MAX_PREAMBLE_BYTES = 900;

/**
 * Prepares a self-contained HTML document or body-only fragment for publishing.
 *
 * - Body-only fragments are wrapped in a complete, responsive HTML document
 *   with the given title, {@link ARTIFACT_META_CSP}, and a baseline CSS reset.
 * - Complete HTML documents keep their own markup and styling (no CSS reset),
 *   while always receiving `<meta charset="utf-8">` and the
 *   {@link ARTIFACT_META_CSP} meta tag at the start of `<head>` within the
 *   1024-byte HTML5 charset prescan window (synthesizing `<!doctype html>`,
 *   `<head>`, or `<title>` only when absent, and failing closed to the
 *   fragment wrapper if the preamble carries an ESC byte or exceeds
 *   {@link MAX_PREAMBLE_BYTES}).
 * - Framing (`frame-ancestors`) and origin sandboxing (`sandbox`) are ignored
 *   in `<meta>` per CSP3 and must be provided by an HTTP host
 *   ({@link ARTIFACT_HOST_CSP_HEADER}) or by Web Shell's preview iframe.
 */
export function wrapArtifactHtml(
  content: string,
  title: string | undefined,
): string {
  const safeTitle = escapeForTitle(sanitizeArtifactTitle(title));
  const source = content.startsWith('\uFEFF') ? content.slice(1) : content;

  let pos = skipWhitespaceAndComments(source, 0);
  const doctypeTag = matchDoctype(source, pos);
  if (doctypeTag) {
    pos = skipWhitespaceAndComments(source, doctypeTag.end);
  }
  const htmlTag = matchOpenTag(source, pos, 'html');
  if (htmlTag) {
    pos = skipWhitespaceAndComments(source, htmlTag.end);
  }
  const headTag = matchOpenTag(source, pos, 'head');
  const bodyTag = !headTag ? matchOpenTag(source, pos, 'body') : null;

  const doctypePrefix = doctypeTag ? '' : '<!doctype html>\n';
  const preambleEnd = headTag ? headTag.end : pos;
  const preamble = source.slice(0, preambleEnd);
  // The exact protected head we generated was outside the original budget.
  const preambleForLimit =
    headTag && source.startsWith(ARTIFACT_SYNTHESIZED_HEAD, pos)
      ? source.slice(0, pos)
      : preamble;
  const unsafePreamble =
    preamble.includes('\x1b') ||
    byteLength(doctypePrefix) + byteLength(preambleForLimit) >
      MAX_PREAMBLE_BYTES;

  if ((!doctypeTag && !htmlTag && !headTag && !bodyTag) || unsafePreamble) {
    return `<!doctype html>
<html lang="en">
${ARTIFACT_SYNTHESIZED_HEAD}
<title>${safeTitle}</title>
<style>${CSS_RESET}</style>
</head>
<body>
${source}
</body>
</html>
`;
  }

  const titleTag = hasTitleInHead(source, preambleEnd)
    ? ''
    : `\n<title>${safeTitle}</title>`;
  if (headTag) {
    const headContents = source.slice(headTag.end);
    // An exported preview can already start its head with our exact wrapper.
    if (
      !titleTag &&
      (headContents.startsWith(
        `\n${ARTIFACT_CHARSET_META}\n${ARTIFACT_CSP_META}`,
      ) ||
        headContents.startsWith(ARTIFACT_HEAD_WITH_VIEWPORT))
    ) {
      return doctypePrefix + source;
    }
    const trailingNewline =
      headContents[0] === '\n' || headContents[0] === '\r' ? '' : '\n';
    return `${doctypePrefix}${preamble}\n${ARTIFACT_CHARSET_META}\n${ARTIFACT_CSP_META}${titleTag}${trailingNewline}${headContents}`;
  }

  const injectedHead = `${ARTIFACT_SYNTHESIZED_HEAD}${titleTag}\n`;
  return `${doctypePrefix}${preamble}${injectedHead}${source.slice(pos)}`;
}

/** UTF-8 byte length of a string. */
export function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}
