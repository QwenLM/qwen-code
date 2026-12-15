import { completionStatus } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { useCallback, useMemo, useRef } from 'react';
import type {
  ClipboardEvent as ReactClipboardEvent,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  SetStateAction,
} from 'react';
import {
  isShellBang,
  resolveEditorShellInsert,
  resolveMobileShellChange,
  resolveShellComposition,
  resolveShellPaste,
} from '../components/composer/shell-mode-input';

export interface ComposerShellModeInputOptions {
  viewRef: MutableRefObject<EditorView | null>;
  mobileTextRef: MutableRefObject<string>;
  mobileTextareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  expandedTextareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  composingRef: MutableRefObject<boolean>;
  disabledRef: MutableRefObject<boolean>;
  shellModeRef: MutableRefObject<boolean>;
  shellModeEnabledRef: MutableRefObject<boolean>;
  mobileSelectionRef: MutableRefObject<[number, number]>;
  pendingMobileCaretRef: MutableRefObject<number | null>;
  setShellMode: Dispatch<SetStateAction<boolean>>;
  setMobileText: (text: string) => void;
  enterShellModeFromBang: () => void;
}

export function useComposerShellModeInput(
  options: ComposerShellModeInputOptions,
) {
  const latestRef = useRef(options);
  latestRef.current = options;
  const compositionStartValueRef = useRef<string | null>(null);

  const handleEditorInsert = useCallback(
    (view: EditorView, from: number, to: number, insert: string) => {
      const current = latestRef.current;
      const result = resolveEditorShellInsert({
        insert,
        doc: view.state.doc.toString(),
        from,
        to,
        shellMode: current.shellModeRef.current,
        shellModeEnabled: current.shellModeEnabledRef.current,
        composing: view.composing,
        completionActive: completionStatus(view.state) === 'active',
      });
      if (!result.handled) return false;
      if (result.enter) current.enterShellModeFromBang();
      return true;
    },
    [],
  );

  const handleEditorBackspace = useCallback((view: EditorView) => {
    const current = latestRef.current;
    if (!current.shellModeRef.current || view.state.doc.length !== 0) {
      return false;
    }
    current.setShellMode(false);
    return true;
  }, []);

  const handleMobileChange = useCallback(
    (target: HTMLTextAreaElement, nextValue: string) => {
      const current = latestRef.current;
      const change = resolveMobileShellChange({
        previousValue: current.mobileTextRef.current,
        nextValue,
        shellMode: current.shellModeRef.current,
        shellModeEnabled: current.shellModeEnabledRef.current,
        composing: current.composingRef.current,
      });
      if (!change) {
        if (
          current.shellModeRef.current &&
          current.mobileTextRef.current !== '' &&
          isShellBang(nextValue)
        ) {
          const previous = current.mobileTextRef.current;
          const selectionStart =
            typeof target.selectionStart === 'number'
              ? target.selectionStart
              : previous.length;
          const caret = Math.min(
            previous.length,
            Math.max(0, selectionStart - 1),
          );
          target.value = previous;
          target.setSelectionRange?.(caret, caret);
          current.setMobileText(previous);
          current.mobileSelectionRef.current = [caret, caret];
          current.pendingMobileCaretRef.current = caret;
          return true;
        }
        return false;
      }
      const removed = nextValue.length - change.text.length;
      const selectionStart =
        typeof target.selectionStart === 'number'
          ? target.selectionStart
          : nextValue.length;
      const caret = Math.max(0, selectionStart - removed);
      target.value = change.text;
      target.setSelectionRange?.(caret, caret);
      current.setMobileText(change.text);
      current.mobileSelectionRef.current = [caret, caret];
      current.pendingMobileCaretRef.current = caret;
      if (change.enter) current.enterShellModeFromBang();
      return true;
    },
    [],
  );

  const handleMobileKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      const current = latestRef.current;
      if (
        current.composingRef.current ||
        event.nativeEvent?.isComposing ||
        event.keyCode === 229 ||
        !current.shellModeRef.current ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return false;
      }
      const isEscape = event.key === 'Escape';
      const isEmptyBackspace =
        event.key === 'Backspace' && current.mobileTextRef.current === '';
      if (!isEscape && !isEmptyBackspace) return false;
      event.preventDefault();
      current.setShellMode(false);
      return true;
    },
    [],
  );

  const handlePasteCapture = useCallback(
    (event: ReactClipboardEvent, pastedText: string) => {
      const current = latestRef.current;
      if (current.disabledRef.current || !current.shellModeEnabledRef.current) {
        return false;
      }
      const view = current.viewRef.current;
      if (
        !view ||
        !(event.target instanceof Node) ||
        !view.dom.contains(event.target)
      ) {
        return false;
      }
      const selection = view.state.selection.main;
      const change = resolveShellPaste({
        text: pastedText,
        shellMode: current.shellModeRef.current,
        shellModeEnabled: true,
        draft: view.state.doc.toString(),
        selectionStart: selection.from,
        selectionEnd: selection.to,
      });
      if (!change) return false;
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({
        ...view.state.replaceSelection(change.text),
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      if (change.enter) current.enterShellModeFromBang();
      else view.focus();
      return true;
    },
    [],
  );

  const applyCompositionCommit = useCallback(() => {
    const current = latestRef.current;
    const before = compositionStartValueRef.current;
    if (before === null) return false;
    const view = current.viewRef.current;
    const after = view
      ? view.state.doc.toString()
      : current.mobileTextRef.current;
    const result = resolveShellComposition({
      before,
      after,
      shellMode: current.shellModeRef.current,
      shellModeEnabled: current.shellModeEnabledRef.current,
    });
    if (!result.consume) return false;
    compositionStartValueRef.current = null;
    if (view) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '' },
      });
    } else {
      const target =
        current.expandedTextareaRef.current ??
        current.mobileTextareaRef.current;
      if (target) {
        target.value = '';
        target.setSelectionRange(0, 0);
      }
      current.setMobileText('');
    }
    if (result.enter) current.enterShellModeFromBang();
    return true;
  }, []);

  const finishComposition = useCallback(() => {
    if (applyCompositionCommit()) return;
    if (compositionStartValueRef.current === null) return;
    window.setTimeout(() => {
      if (!applyCompositionCommit()) compositionStartValueRef.current = null;
    }, 0);
  }, [applyCompositionCommit]);

  const compositionStart = useCallback((value: string) => {
    compositionStartValueRef.current = value;
  }, []);

  const compositionEnd = useCallback(() => {
    finishComposition();
  }, [finishComposition]);

  const setComposing = useCallback(
    (active: boolean) => {
      const current = latestRef.current;
      current.composingRef.current = active;
      if (active) {
        compositionStartValueRef.current = current.mobileTextRef.current;
        return;
      }
      finishComposition();
    },
    [finishComposition],
  );

  return useMemo(
    () => ({
      handleEditorInsert,
      handleEditorBackspace,
      handleMobileChange,
      handleMobileKeyDown,
      handlePasteCapture,
      compositionStart,
      compositionEnd,
      setComposing,
    }),
    [
      handleEditorInsert,
      handleEditorBackspace,
      handleMobileChange,
      handleMobileKeyDown,
      handlePasteCapture,
      compositionStart,
      compositionEnd,
      setComposing,
    ],
  );
}
