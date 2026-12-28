/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CC-aligned windowed markdown lexer state machine.
 *
 * Splits oversized markdown inputs across bounded windows (1000 lines / 100KB,
 * expandable to 16,000 lines for single spanning blocks) while preserving:
 * - intact cross-window GFM tables (with declining-table fallback)
 * - intact/cleanly-split cross-window lists on completed item boundaries
 * - multi-window paragraph scanning (inline-lexed up to 4,000 lines)
 * - bounded setext heading lookahead (100 lines)
 * - recursive nesting depth cap (100 levels)
 * - block-aware oversized-line degradation (huge code fences stay intact)
 */

import { Lexer, marked, type Token, type Tokens } from 'marked';

/** Initial window size (lines) for multi-window markdown lexing (CC: N = 1000). */
export const MAX_SINGLE_LEX_LINES = 1000;

/** Expanded window size (lines) when a single block spans the initial window (CC: he = 16000). */
export const EXPANDED_WINDOW_LEX_LINES = 16_000;

/** Approximate character budget per line for window slicing (CC: Ee = 100). */
const CHARS_PER_LINE_BUDGET = 100;

/** Maximum byte budget of a single initial window (CC: be = N * Ee = 100_000). */
const MAX_WINDOW_CHARS = MAX_SINGLE_LEX_LINES * CHARS_PER_LINE_BUDGET;

/**
 * Maximum single non-code line length allowed before inline lexing degrades
 * to plain text. Stock marked@17 emStrong is quadratic on unbroken prose lines
 * above ~8KB, whereas fenced code blocks bypass inline lexing and remain intact.
 */
export const MAX_OVERSIZED_LINE_CHARS = 8_000;

/** Maximum lines in a single multi-window paragraph eligible for inline lexing (CC: ot = 4000). */
const MAX_PARAGRAPH_INLINE_LINES = 4_000;

/** Maximum lines for setext lheading lookahead during windowed lexing (CC: J = 100). */
export const MAX_SETEXT_HEADING_LINES = 100;

const GFM_BLOCK_RULES = Lexer.rules.block.gfm;
const CONTINUATION_SEED = 'x\n';
const LEADING_NEWLINES_RE = /^\n*/;
const TRAILING_NEWLINES_RE = /\n*$/;

export const WINDOWED_LHEADING_RE = new RegExp(
  `^(?:[^\\n]+\\n){1,${MAX_SETEXT_HEADING_LINES}}? {0,3}(?:=+|-+) *(?:\\n|$)`,
);
export const FULL_LHEADING_RE = /^(?:[^\n]+\n)+? {0,3}(?:=+|-+) *(?:\n|$)/;

let windowedLexDepth = 0;

export function isWindowedLexActive(): boolean {
  return windowedLexDepth > 0;
}

function duringWindowedLex<T>(fn: () => T): T {
  windowedLexDepth += 1;
  try {
    return fn();
  } finally {
    windowedLexDepth -= 1;
  }
}

export function createPlainTextToken(text: string): Tokens.Text {
  return {
    type: 'text',
    raw: text,
    text,
    escaped: false,
  };
}

export function createPlainParagraphToken(text: string): Tokens.Paragraph {
  return {
    type: 'paragraph',
    raw: text,
    text,
    tokens: [createPlainTextToken(text)],
  };
}

interface DecliningTableState {
  header: string;
  fromRow: string;
}

interface WindowStepState {
  taken: Token[];
  rest: string;
  lines: number;
  declining?: DecliningTableState;
}

function isParagraphToken(token: Token | undefined): token is Tokens.Paragraph {
  return token?.type === 'paragraph';
}

function isListToken(token: Token | undefined): token is Tokens.List {
  return token?.type === 'list';
}

function isTableToken(token: Token | undefined): token is Tokens.Table {
  return token?.type === 'table';
}

function isNonSpaceToken(token: Token): boolean {
  return token.type !== 'space';
}

function isBlankBoundaryToken(token: Token): boolean {
  return token.type === 'space' || token.raw.endsWith('\n\n');
}

function joinTokenRaw(tokens: readonly Token[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    out += tokens[i]?.raw ?? '';
  }
  return out;
}

function countNewlines(text: string): number {
  let count = 0;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) break;
    count++;
    pos = nl + 1;
  }
  return count;
}

/**
 * Advance from `start` by at most `maxLines` lines or `maxLines * CHARS_PER_LINE_BUDGET`
 * chars, always landing on a line boundary or EOF (CC: `O`).
 */
function advanceWindowEnd(
  text: string,
  start: number,
  maxLines: number,
): number {
  let pos = start;
  const charLimit = maxLines * CHARS_PER_LINE_BUDGET;
  for (
    let i = 0;
    i < maxLines && pos < text.length && pos - start < charLimit;
    i++
  ) {
    const nl = text.indexOf('\n', pos);
    pos = nl === -1 ? text.length : nl + 1;
  }
  return pos;
}

/** True if any single line in `text` exceeds `MAX_OVERSIZED_LINE_CHARS` (CC: `K`). */
function hasOversizedLine(text: string): boolean {
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    if (end - pos > MAX_OVERSIZED_LINE_CHARS) {
      return true;
    }
    pos = end + 1;
  }
  return false;
}

function sliceWindowChunk(
  state: Pick<WindowStepState, 'rest' | 'lines'>,
): string {
  const leadingFenceLength =
    GFM_BLOCK_RULES.fences.exec(state.rest)?.[0].length ?? 0;
  return state.rest.slice(
    0,
    advanceWindowEnd(state.rest, leadingFenceLength, state.lines),
  );
}

function remainingAfterWindow(state: WindowStepState): string {
  return state.rest.slice(sliceWindowChunk(state).length);
}

/** Extract the first two lines (header row + delimiter row) of a GFM table (CC: `G0o`). */
function extractTableHeader(raw: string): string {
  const firstNl = raw.indexOf('\n');
  if (firstNl === -1) return '';
  const secondNl = raw.indexOf('\n', firstNl + 1);
  if (secondNl === -1) return '';
  return raw.slice(0, secondNl + 1);
}

function createWindowStep(
  taken: Token[],
  rest: string,
  lines: number,
  declining?: DecliningTableState,
): WindowStepState {
  return declining !== undefined
    ? { taken, rest, lines, declining }
    : { taken, rest, lines };
}

function createFallbackStep(rest: string): WindowStepState {
  return createWindowStep(
    [createPlainParagraphToken(rest)],
    '',
    MAX_SINGLE_LEX_LINES,
  );
}

function childTokensOf(token: Token): Token[] {
  if (isListToken(token)) return token.items;
  if (isTableToken(token)) {
    return [...token.header, ...token.rows.flat()].flatMap(
      (cell) => cell.tokens,
    );
  }
  if ('tokens' in token && Array.isArray(token.tokens)) {
    return token.tokens;
  }
  return [];
}

function inlineTextCandidates(token: Token): string[] {
  if (isTableToken(token)) return [token.raw];
  if (
    (isParagraphToken(token) ||
      token.type === 'heading' ||
      token.type === 'text') &&
    'text' in token &&
    typeof token.text === 'string'
  ) {
    return [token.text];
  }
  return [];
}

/**
 * Inspect block-level structure before running inline lexing: oversized lines
 * inside fenced code blocks are harmless, whereas oversized prose/heading/table
 * lines trigger plain-text degradation (CC: `ft`).
 */
function hasOversizedInlineBlock(chunk: string): boolean {
  if (!hasOversizedLine(chunk)) return false;
  let queue: Token[] = new Lexer(marked.defaults).blockTokens(chunk);
  while (queue.length > 0) {
    for (const tok of queue) {
      if (inlineTextCandidates(tok).some(hasOversizedLine)) {
        return true;
      }
    }
    queue = queue.flatMap(childTokensOf);
  }
  return false;
}

function consumedRawLength(
  tokens: readonly Token[],
  count: number,
  chunk: string,
): number {
  const prefix = joinTokenRaw(tokens.slice(0, count));
  const suffix = joinTokenRaw(tokens.slice(count));
  if (
    prefix.length + suffix.length === chunk.length ||
    chunk.startsWith(prefix)
  ) {
    return prefix.length;
  }
  if (chunk.endsWith(suffix)) {
    return chunk.length - suffix.length;
  }
  return 0;
}

function findTrailingSafeIndex(tokens: readonly Token[]): number {
  let lastNonBlank = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if ((tokens[i]?.raw ?? '').trim() !== '') {
      lastNonBlank = i;
      break;
    }
  }
  if (lastNonBlank >= 0 && isListToken(tokens[lastNonBlank])) {
    return lastNonBlank;
  }
  let lastNonSpace = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (isNonSpaceToken(tokens[i]!)) {
      lastNonSpace = i;
      break;
    }
  }
  return lastNonSpace;
}

/** Choose how many leading tokens of a non-EOF window are safe to commit (CC: `xt`). */
function findSafeCutCount(tokens: readonly Token[], chunk: string): number {
  const trailingIdx = findTrailingSafeIndex(tokens);
  let blankCut = 0;
  for (let i = trailingIdx - 1; i >= 0; i--) {
    if (isBlankBoundaryToken(tokens[i]!)) {
      blankCut = i + 1;
      break;
    }
  }
  let setextSafeCut = trailingIdx;
  let tailLines = 0;
  for (
    let i = tokens.length - 1;
    i >= blankCut && tailLines <= MAX_SETEXT_HEADING_LINES;
    i--
  ) {
    tailLines += countNewlines(tokens[i]?.raw ?? '');
    if (tailLines <= MAX_SETEXT_HEADING_LINES) {
      setextSafeCut = Math.min(setextSafeCut, i);
    }
  }
  for (const candidate of [blankCut, setextSafeCut]) {
    if (consumedRawLength(tokens, candidate, chunk) > 0) {
      return candidate;
    }
  }
  return 0;
}

function startsWithSetextHeading(text: string): boolean {
  return WINDOWED_LHEADING_RE.test(text) && GFM_BLOCK_RULES.lheading.test(text);
}

function matchParagraphWindow(
  text: string,
  seed: string,
): { nextLines: string; lineBreak: string; isOpen: boolean } {
  const windowEnd = advanceWindowEnd(text, 0, MAX_SINGLE_LEX_LINES);
  const withoutTrailingNl =
    text[windowEnd - 1] === '\n' ? windowEnd - 1 : windowEnd;
  const lookaheadEnd = advanceWindowEnd(text, windowEnd, 1);
  const matched = (
    GFM_BLOCK_RULES.paragraph.exec(seed + text.slice(0, lookaheadEnd))?.[0] ??
    seed
  ).slice(seed.length);
  const nextLines = matched.slice(0, withoutTrailingNl);
  const isOpen = matched.length > withoutTrailingNl;
  const hasLineBreak =
    isOpen ||
    GFM_BLOCK_RULES.newline.exec(text.slice(nextLines.length))?.[0] === '\n';
  return {
    nextLines,
    lineBreak: hasLineBreak ? '\n' : '',
    isOpen,
  };
}

function scanParagraphAcrossWindows(text: string): Tokens.Paragraph {
  const para: Tokens.Paragraph = {
    type: 'paragraph',
    raw: '',
    text: '',
    tokens: [],
  };
  let piece = matchParagraphWindow(text, '');
  while (piece.nextLines !== '') {
    para.text += para.raw === '' ? piece.nextLines : `\n${piece.nextLines}`;
    para.raw += piece.nextLines + piece.lineBreak;
    piece = matchParagraphWindow(
      piece.isOpen ? text.slice(para.raw.length) : '',
      CONTINUATION_SEED,
    );
  }
  return para;
}

function lexOversizedParagraph(rest: string): WindowStepState {
  const para = scanParagraphAcrossWindows(rest);
  if (para.raw.length === 0) {
    return createFallbackStep(rest);
  }
  const canInlineLex =
    advanceWindowEnd(para.text, 0, MAX_PARAGRAPH_INLINE_LINES) ===
      para.text.length && !hasOversizedLine(para.text);
  const inlineTokens = canInlineLex
    ? new Lexer(marked.defaults).inlineTokens(para.text)
    : [createPlainTextToken(para.text)];
  return createWindowStep(
    [{ ...para, tokens: inlineTokens }],
    rest.slice(para.raw.length),
    MAX_SINGLE_LEX_LINES,
  );
}

function lexParagraphOrFallback(rest: string): WindowStepState {
  return startsWithSetextHeading(rest)
    ? createFallbackStep(rest)
    : lexOversizedParagraph(rest);
}

function parseExactTable(source: string): Tokens.Table | undefined {
  if (hasOversizedLine(source)) return undefined;
  const [first] = marked.lexer(source);
  return isTableToken(first) && first.raw.length === source.length
    ? first
    : undefined;
}

function splitIntoLineChunks(text: string, linesPerChunk: number): string[] {
  const chunks: string[] = [];
  for (
    let pos = 0;
    pos < text.length;
    pos = advanceWindowEnd(text, pos, linesPerChunk)
  ) {
    const end = advanceWindowEnd(text, pos, linesPerChunk);
    if (end <= pos) break;
    chunks.push(text.slice(pos, end));
  }
  return chunks;
}

function matchTableSliceLength(header: string, slice: string): number {
  const matched = (
    GFM_BLOCK_RULES.table.exec(header + slice)?.[0] ?? header
  ).slice(header.length);
  const trimmed = matched.replace(TRAILING_NEWLINES_RE, '');
  return trimmed !== '' && matched.length > trimmed.length
    ? trimmed.length + 1
    : trimmed.length;
}

function scanTableEnd(header: string, rest: string): number {
  let pos = header.length;
  let keepGoing = pos < rest.length;
  while (keepGoing) {
    const slice = rest.slice(
      pos,
      advanceWindowEnd(rest, pos, MAX_SINGLE_LEX_LINES),
    );
    const matchedLen = matchTableSliceLength(header, slice);
    pos += matchedLen;
    keepGoing = matchedLen === slice.length && pos < rest.length;
  }
  return pos;
}

function handleDecliningTable(
  header: string,
  scannedChunks: string[],
  rest: string,
): WindowStepState {
  const fallback = lexParagraphOrFallback(rest);
  const scannedLen = header.length + scannedChunks.join('').length;
  const stillInsideTable = rest.length - fallback.rest.length < scannedLen;
  if (!stillInsideTable) {
    return { ...fallback, declining: undefined };
  }
  const failingChunkRows = splitIntoLineChunks(scannedChunks.at(-1) ?? '', 1);
  const maxProbeRows =
    header.length > 0 ? Math.floor(MAX_WINDOW_CHARS / header.length) : 0;
  const probeSlice = failingChunkRows.slice(0, maxProbeRows);
  const badRowIdx = probeSlice.findIndex(
    (row) => !parseExactTable(header + row),
  );
  const stopIdx =
    badRowIdx >= 0
      ? badRowIdx
      : maxProbeRows < failingChunkRows.length
        ? maxProbeRows
        : 0;
  const fromRow = rest.slice(
    scannedLen - failingChunkRows.slice(stopIdx).join('').length,
  );
  return {
    ...fallback,
    declining: { header, fromRow },
  };
}

/**
 * Parse a multi-window GFM table into a single intact `Tokens.Table` by
 * scanning rows in N-line chunks with the captured header + delimiter (CC: `bt`).
 */
function lexMultiWindowTable(
  firstTable: Tokens.Table,
  rest: string,
): WindowStepState {
  const header = extractTableHeader(firstTable.raw);
  if (!header) {
    return lexParagraphOrFallback(rest);
  }
  const tableEnd = scanTableEnd(header, rest);
  const rowChunks = splitIntoLineChunks(
    rest.slice(header.length, tableEnd),
    MAX_SINGLE_LEX_LINES,
  );
  const parsedTables: Tokens.Table[] = [];
  let failed = false;
  while (!failed && parsedTables.length < rowChunks.length) {
    const parsed = parseExactTable(
      header + (rowChunks[parsedTables.length] ?? ''),
    );
    if (parsed === undefined) {
      failed = true;
    } else {
      parsedTables.push(parsed);
    }
  }
  const trailingBlank =
    LEADING_NEWLINES_RE.exec(rest.slice(tableEnd))?.[0] ?? '';
  const fullRaw = rest.slice(0, tableEnd) + trailingBlank;
  if (failed) {
    return handleDecliningTable(
      header,
      rowChunks.slice(0, parsedTables.length + 1),
      rest,
    );
  }
  const mergedTable: Tokens.Table = {
    ...firstTable,
    raw: fullRaw,
    rows: parsedTables.flatMap((t) => t.rows),
  };
  return createWindowStep(
    [mergedTable],
    rest.slice(fullRaw.length),
    MAX_SINGLE_LEX_LINES,
  );
}

/**
 * Commit all completed items of a huge list except its trailing item (which may
 * continue past the window boundary) so the next window continues cleanly (CC: `Tt`).
 */
function splitOversizedList(
  state: WindowStepState,
  listToken: Tokens.List,
): WindowStepState {
  const completedItems = listToken.items.slice(0, -1);
  const raw = joinTokenRaw(completedItems);
  if (raw !== '' && state.rest.startsWith(raw)) {
    const partialList: Tokens.List = {
      ...listToken,
      raw,
      items: completedItems,
    };
    return createWindowStep(
      [partialList],
      state.rest.slice(raw.length),
      state.lines,
    );
  }
  return createFallbackStep(state.rest);
}

function handleOversizedOtherBlock(
  state: WindowStepState,
  tokens: Token[],
): WindowStepState {
  const [first] = tokens;
  let lastNonSpace = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (isNonSpaceToken(tokens[i]!)) {
      lastNonSpace = i;
      break;
    }
  }
  const singlePrimaryBlock = lastNonSpace <= 0;
  const hasBlankBoundary =
    singlePrimaryBlock && tokens.some(isBlankBoundaryToken);
  const shouldExpandWindow =
    state.lines < EXPANDED_WINDOW_LEX_LINES &&
    !(hasBlankBoundary && isParagraphToken(first));
  if (shouldExpandWindow) {
    return createWindowStep([], state.rest, EXPANDED_WINDOW_LEX_LINES);
  }
  if (singlePrimaryBlock && isListToken(first)) {
    return splitOversizedList(state, first);
  }
  if (
    singlePrimaryBlock &&
    (first?.type === 'code' || (hasBlankBoundary && first?.type !== 'html'))
  ) {
    return createWindowStep(tokens, remainingAfterWindow(state), state.lines);
  }
  return createFallbackStep(state.rest);
}

function handleSingleSpanningBlock(
  state: WindowStepState,
  tokens: Token[],
): WindowStepState {
  const [first] = tokens;
  const isSingleToken = tokens.length === 1;
  if (
    isSingleToken &&
    isParagraphToken(first) &&
    !startsWithSetextHeading(state.rest)
  ) {
    return lexOversizedParagraph(state.rest);
  }
  if (isSingleToken && isTableToken(first)) {
    const header = extractTableHeader(first.raw);
    const decliningFromRow = state.declining?.fromRow ?? state.rest;
    const isKnownDeclining =
      header !== '' &&
      header.length + decliningFromRow.length <= state.rest.length &&
      !parseExactTable(
        header +
          decliningFromRow.slice(0, advanceWindowEnd(decliningFromRow, 0, 1)),
      );
    if (isKnownDeclining) {
      return lexParagraphOrFallback(state.rest);
    }
    return lexMultiWindowTable(first, state.rest);
  }
  return handleOversizedOtherBlock(state, tokens);
}

function lexWindowChunk(
  state: WindowStepState,
  chunk: string,
): WindowStepState {
  const tokens = marked.lexer(chunk);
  const cutCount =
    chunk.length === state.rest.length
      ? tokens.length
      : findSafeCutCount(tokens, chunk);
  const consumed = consumedRawLength(tokens, cutCount, chunk);
  if (consumed > 0) {
    return createWindowStep(
      tokens.slice(0, cutCount),
      state.rest.slice(consumed),
      MAX_SINGLE_LEX_LINES,
    );
  }
  return handleSingleSpanningBlock(state, tokens);
}

function stepWindowedLex(state: WindowStepState): WindowStepState {
  const chunk = sliceWindowChunk(state);
  const { header = '', fromRow = state.rest } = state.declining ?? {};
  const matchesDecliningTable =
    header !== '' &&
    chunk.length + fromRow.length <= state.rest.length &&
    chunk.startsWith(header);
  if (hasOversizedInlineBlock(chunk)) {
    return createFallbackStep(state.rest);
  }
  if (matchesDecliningTable) {
    return lexParagraphOrFallback(state.rest);
  }
  return lexWindowChunk(state, chunk);
}

function lexWindowedMarkdown(normalized: string): Token[] {
  const tokens: Token[] = [];
  let state = createWindowStep([], normalized, MAX_SINGLE_LEX_LINES);
  while (state.rest !== '') {
    const prevDeclining = state.declining;
    const next = stepWindowedLex(state);
    state = { declining: prevDeclining, ...next };
    for (const tok of state.taken) {
      const prev = tokens[tokens.length - 1];
      if (prev?.type === 'space' && tok.type === 'space') {
        prev.raw += tok.raw;
      } else {
        tokens.push(tok);
      }
    }
  }
  return tokens;
}

/** True when `normalized` fits inside a single lex window with no oversized prose lines (CC: `j0o`). */
function fitsInSingleLex(normalized: string): boolean {
  const initialWindow = sliceWindowChunk({
    rest: normalized,
    lines: MAX_SINGLE_LEX_LINES,
  });
  if (initialWindow.length !== normalized.length) {
    return false;
  }
  const leadingFenceLen = GFM_BLOCK_RULES.fences.exec(normalized)?.[0].length;
  return !hasOversizedLine(normalized.slice(leadingFenceLen));
}

/**
 * Lex normalized (`\n`-only) markdown either in one shot or through the
 * CC-aligned windowed state machine. Caller must call `configureMarked()` first.
 */
export function lexMarkdownBounded(normalized: string): Token[] {
  return fitsInSingleLex(normalized)
    ? marked.lexer(normalized)
    : duringWindowedLex(() => lexWindowedMarkdown(normalized));
}
