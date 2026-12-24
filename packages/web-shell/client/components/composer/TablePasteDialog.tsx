import { flushSync } from 'react-dom';
import type { UseComposerCoreReturn } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement } from '../../utils/dom';
import {
  createPastedTableFile,
  createPastedTextFile,
  shouldFoldPastedText,
  type TablePaste,
} from '../../utils/largePaste';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { dataInputMessages } from './data-input-messages';

export function TablePasteDialog({
  paste,
  core,
  close,
}: {
  paste: TablePaste;
  core: UseComposerCoreReturn;
  close: () => void;
}) {
  const { language, t } = useI18n();
  const messages = dataInputMessages[language];
  const { text, draft, caret, rows, columns, sample } = paste;
  const fold = shouldFoldPastedText(text);
  const choose = (choice: 'table' | 'text' | 'cancel') => {
    // Release Radix's focus trap inside the gesture before targeting the
    // original editor. A delayed autofocus can also steal a new session's focus.
    flushSync(close);
    if (core.disabled || core.shellMode || core.getText() !== draft) return;
    const mobile = core.mobileComposer;
    const textarea =
      mobile?.expandedTextareaRef.current ?? mobile?.textareaRef.current;
    const view = core.viewRef.current;
    core.focus();
    const inline = choice === 'text' && !fold;
    if (view) {
      view.dispatch({ selection: { anchor: caret } });
      if (inline) {
        view.dispatch({
          ...view.state.replaceSelection(text),
          userEvent: 'input.paste',
          scrollIntoView: true,
        });
      }
      // Clicking a dialog button can reset the browser selection to 0 while
      // CodeMirror still considers the original caret synchronized.
      if (view.hasFocus) {
        const { node, offset } = view.domAtPos(view.state.selection.main.head);
        view.dom.ownerDocument.getSelection()?.collapse(node, offset);
      }
    } else if (textarea) {
      textarea.setSelectionRange(caret, caret);
      if (inline) {
        // Native insertion keeps textarea undo history; controlled updates don't.
        const plain = text.replace(/\r\n?/g, '\n');
        const doc = textarea.ownerDocument;
        if (getShadowAwareActiveElement(textarea) === textarea) {
          // WebKit folds programmatic insertText into an open typing undo
          // step. selectAll closes that typing step without adding a new one.
          doc.execCommand?.('selectAll');
          textarea.setSelectionRange(caret, caret);
        }
        if (
          getShadowAwareActiveElement(textarea) !== textarea ||
          !doc.execCommand?.('insertText', false, plain)
        ) {
          core.insertText(plain);
        }
      }
    }
    if (choice === 'table' || (choice === 'text' && fold)) {
      core.handle.restoreFiles([
        choice === 'table'
          ? createPastedTableFile(text)
          : createPastedTextFile(text, new Set()),
      ]);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) choose('cancel');
      }}
    >
      <DialogContent
        data-web-shell-table-paste
        className="min-w-0 grid-cols-1 sm:max-w-lg"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{messages.title}</DialogTitle>
          <DialogDescription>
            {messages.preview(rows, columns)}
          </DialogDescription>
        </DialogHeader>
        <div
          role="region"
          aria-label={messages.preview(rows, columns)}
          tabIndex={0}
          className="max-h-56 overflow-auto rounded-lg border focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <table
            className="w-full border-collapse text-start text-sm tabular-nums"
            dir="ltr"
          >
            <tbody>
              {sample.map((row, i) => (
                <tr
                  key={i}
                  className="border-b odd:bg-muted/40 last:border-b-0"
                >
                  {row.map((cell, j) => (
                    <td key={j} className="border-e px-3 py-2 last:border-e-0">
                      <div
                        className="max-w-36 truncate whitespace-pre"
                        dir="auto"
                      >
                        {sanitizeControlChars(cell)}
                      </div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <DialogFooter className="sm:flex-wrap">
          <Button
            className="min-h-11 sm:min-h-9"
            variant="ghost"
            onClick={() => choose('cancel')}
          >
            {t('composer.dropChoice.cancel')}
          </Button>
          <Button
            className="min-h-11 sm:min-h-9"
            variant="outline"
            data-paste-action="text"
            onClick={() => choose('text')}
          >
            {fold ? messages.fold : messages.text}
          </Button>
          <Button
            className="min-h-11 sm:min-h-9"
            data-paste-action="table"
            onClick={() => choose('table')}
          >
            {messages.table}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
