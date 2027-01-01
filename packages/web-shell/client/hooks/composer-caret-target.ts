import {
  caretGraphemeColumn,
  logicalLineStarts,
  lineContentEnd,
  nextGraphemeBoundary,
  offsetAtGraphemeColumn,
  lineIndexAt,
} from '../utils/touchCaret';

/**
 * Line-aware caret target for the touch editing-row direction keys. Right
 * steps a whole grapheme (never inside a surrogate pair); Up/Down move between
 * the given displayed lines (visual wrap included when measured), holding the
 * preferred grapheme column across a vertical run and clamping it to shorter
 * lines; leaving the first/last line clamps to the document start/end, matching
 * native textarea behavior.
 */
export function computeCaretTarget(
  text: string,
  start: number,
  end: number,
  direction: 'up' | 'down' | 'right',
  lineStarts: number[] = logicalLineStarts(text),
  preferredColumn?: number,
  selectionDirection?: HTMLTextAreaElement['selectionDirection'],
): number {
  if (direction === 'right') {
    return start === end ? nextGraphemeBoundary(text, end) : end;
  }
  const caret = selectionDirection === 'backward' ? start : end;
  const index = lineIndexAt(lineStarts, caret);
  const column =
    preferredColumn ?? caretGraphemeColumn(text, caret, lineStarts);
  const target = index + (direction === 'up' ? -1 : 1);
  if (target < 0) return 0;
  if (target >= lineStarts.length) return text.length;
  const targetStart = lineStarts[target];
  const targetEnd = lineContentEnd(text, lineStarts, target);
  return offsetAtGraphemeColumn(text, targetStart, targetEnd, column);
}
