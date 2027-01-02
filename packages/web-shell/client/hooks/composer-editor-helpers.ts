import type { EditorView } from '@codemirror/view';
import type { SlashCommandCompletionResult } from '../completions/slashCompletion';

export interface SlashMenuState extends SlashCommandCompletionResult {
  selectedIndex: number;
}

export function shallowEqualSlashMenu(
  current: SlashMenuState | null,
  next: SlashMenuState | null,
): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
  const keys = Object.keys(current) as Array<keyof SlashMenuState>;
  return (
    keys.length === Object.keys(next).length &&
    keys.every((key) => {
      if (key !== 'items') return Object.is(current[key], next[key]);
      return (
        current.items.length === next.items.length &&
        current.items.every((item, index) => {
          const nextItem = next.items[index];
          if (!nextItem) return false;
          const itemKeys = Object.keys(item) as Array<keyof typeof item>;
          return (
            itemKeys.length === Object.keys(nextItem).length &&
            itemKeys.every((itemKey) =>
              Object.is(item[itemKey], nextItem[itemKey]),
            )
          );
        })
      );
    })
  );
}

type MultilineHistoryBoundary = 'editor' | 'handled' | 'history';

// Arrow paging needs both the browse flag (cleared on edits) and an armed index.
export function handleMultilineHistoryBoundary(
  view: EditorView,
  direction: 'up' | 'down',
  isPagingHistory: boolean,
): MultilineHistoryBoundary {
  const doc = view.state.doc;
  const selection = view.state.selection.main;
  if (!selection.empty) return 'editor';
  if (isPagingHistory && doc.lines === 1) return 'history';

  const head = selection.head;
  const caret = view.coordsAtPos(head, selection.assoc < 0 ? -1 : 1);
  // Bidi visual sides may lie inside the logical line; compare vertical rows.
  const sharesRowWith = (edge: number) => {
    if (!caret) return doc.lineAt(head).number === doc.lineAt(edge).number;
    const bounds = view.coordsAtPos(edge);
    return (
      bounds !== null && caret.top < bounds.bottom && bounds.top < caret.bottom
    );
  };
  const onFirstRow = sharesRowWith(0);
  const onLastRow = sharesRowWith(doc.length);
  if (doc.lines === 1 && onFirstRow && onLastRow) return 'history';

  // Let CodeMirror move between visual rows, including soft wraps. Once the
  // cursor is on the edge row, one more arrow key snaps to the true edge;
  // the next press can browse prompt history instead of feeling stuck.
  if (direction === 'up') {
    if (!onFirstRow) return 'editor';
    if (head > 0) {
      view.dispatch({
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
      return 'handled';
    }
    return 'history';
  }

  if (!onLastRow) return 'editor';
  if (head < doc.length) {
    view.dispatch({
      selection: { anchor: doc.length },
      scrollIntoView: true,
    });
    return 'handled';
  }
  return 'history';
}
