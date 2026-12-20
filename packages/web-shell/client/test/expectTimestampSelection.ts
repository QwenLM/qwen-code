import { expect } from 'vitest';
import {
  getReplySelectionRange,
  getSelectedReplyContent,
} from '../utils/selectionClipboard';

// Exercise the real MessageList row, including the non-final reply's timestamp.
export function expectTimestampSelection(container: HTMLElement) {
  const rows = Array.from(
    container.querySelectorAll('[data-web-shell-message-row]'),
  );
  // Only the non-final timestamped reply carries the span tip mark;
  // a1b's footer is a div mark and the user row has no mark at all.
  const row = rows.find((r) =>
    r.querySelector('span[data-selection-copy-chrome]'),
  );
  expect(row).toBeDefined();
  const tip = row!.querySelector<HTMLElement>(
    'span[data-selection-copy-chrome]',
  )!;
  const body = row!.querySelector<HTMLElement>('div[class*=contentBody]')!;
  expect(body).not.toBeNull();
  const text = document
    .createTreeWalker(body, NodeFilter.SHOW_TEXT)
    .nextNode() as Text;
  expect(text?.data).toBe('answer');
  // The triple-click shape: the trailing boundary parks on the row
  // chrome (the timestamp tip), outside the body.
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(tip, 0);
  // getReplySelectionRange rejects a selection with more than one range;
  // clear whatever an earlier test left in the document selection first.
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    const result = getReplySelectionRange(body);
    expect(result).not.toBeNull();
    expect(getSelectedReplyContent(body, result!)).toEqual({
      text: 'answer',
      markdown: 'answer',
    });
  } finally {
    window.getSelection()?.removeAllRanges();
  }
}
