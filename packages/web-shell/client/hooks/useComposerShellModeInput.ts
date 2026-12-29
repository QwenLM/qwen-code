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
  stripLeadingShellBang,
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
  removeLastMobileDraftItem?: () => boolean;
}

export function useComposerShellModeInput(
  options: ComposerShellModeInputOptions,
) {
  const latestRef = useRef(options);
  latestRef.current = options;
  const compositionRef = useRef<{
    before: string;
    selectionStart: number;
  } | null>(null);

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
      if (result.collapseSelection) {
        view.dispatch({ selection: { anchor: 0, head: 0 } });
      }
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
    (target: HTMLTextAreaElement, nextValue: string, inputType?: string) => {
      if (inputType?.startsWith('delete')) return false;
      const current = latestRef.current;
      const previous = current.mobileTextRef.current;
      const change = resolveMobileShellChange({
        previousValue: previous,
        nextValue,
        shellMode: current.shellModeRef.current,
        shellModeEnabled: current.shellModeEnabledRef.current,
        composing: current.composingRef.current,
      });
      if (!change) {
        const normalizedNext = nextValue.replace(/\r?\n$/, '');
        if (
          !current.composingRef.current &&
          current.shellModeRef.current &&
          previous !== '' &&
          normalizedNext !== '' &&
          stripLeadingShellBang(normalizedNext) === ''
        ) {
          const selectionStart =
            typeof target.selectionStart === 'number'
              ? target.selectionStart
              : previous.length;
          const caret = Math.min(
            previous.length,
            Math.max(0, selectionStart - nextValue.length),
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
      const prefixLength = nextValue.length - change.text.length;
      if (
        current.shellModeRef.current &&
        change.text !== previous &&
        previous.endsWith(change.text) &&
        prefixLength > 0 &&
        stripLeadingShellBang(nextValue.slice(0, prefixLength)) === '' &&
        (target.selectionStart ?? 0) === prefixLength
      ) {
        target.value = previous;
        target.setSelectionRange?.(0, 0);
        current.setMobileText(previous);
        current.mobileSelectionRef.current = [0, 0];
        current.pendingMobileCaretRef.current = 0;
        return true;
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
      if (!isEscape && current.removeLastMobileDraftItem?.()) return true;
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
      if (change.text === '' && view.state.doc.length > 0) {
        view.focus();
        return true;
      }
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

  const handleWindowKey = useCallback(
    (view: EditorView, key: string) => {
      const current = latestRef.current;
      if (
        isShellBang(key) &&
        current.shellModeEnabledRef.current &&
        view.state.doc.toString() === ''
      ) {
        current.enterShellModeFromBang();
        return true;
      }
      const selection = view.state.selection.main;
      return handleEditorInsert(view, selection.from, selection.to, key);
    },
    [handleEditorInsert],
  );

  const applyCompositionCommit = useCallback(() => {
    const current = latestRef.current;
    const context = compositionRef.current;
    if (context === null) return false;
    const view = current.viewRef.current;
    const after = view
      ? view.state.doc.toString()
      : current.mobileTextRef.current;
    const result = resolveShellComposition({
      before: context.before,
      after,
      shellMode: current.shellModeRef.current,
      shellModeEnabled: current.shellModeEnabledRef.current,
      selectionStart: context.selectionStart,
    });
    if (!result.consume) return false;
    compositionRef.current = null;
    const replacement = result.replacement ?? '';
    const target = view
      ? null
      : (current.expandedTextareaRef.current ??
        current.mobileTextareaRef.current);
    const currentCaret = view
      ? view.state.selection.main.head
      : (target?.selectionStart ?? 0);
    const caret =
      result.replacement === undefined
        ? 0
        : replacement === context.before
          ? context.selectionStart
          : Math.min(
              replacement.length,
              Math.max(0, currentCaret - (after.length - replacement.length)),
            );
    if (view) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: replacement },
        selection: { anchor: caret },
      });
    } else {
      if (target) {
        target.value = replacement;
        target.setSelectionRange(caret, caret);
      }
      current.setMobileText(replacement);
      current.mobileSelectionRef.current = [caret, caret];
      current.pendingMobileCaretRef.current = caret;
    }
    if (result.enter) current.enterShellModeFromBang();
    return true;
  }, []);

  const finishComposition = useCallback(() => {
    if (applyCompositionCommit()) return;
    if (compositionRef.current === null) return;
    window.setTimeout(() => {
      if (!applyCompositionCommit()) compositionRef.current = null;
    }, 0);
  }, [applyCompositionCommit]);

  const compositionStart = useCallback((value: string, selectionStart = 0) => {
    compositionRef.current = { before: value, selectionStart };
  }, []);

  const compositionEnd = useCallback(() => {
    finishComposition();
  }, [finishComposition]);

  const setComposing = useCallback(
    (active: boolean) => {
      const current = latestRef.current;
      current.composingRef.current = active;
      if (active) {
        const target =
          current.expandedTextareaRef.current ??
          current.mobileTextareaRef.current;
        const selectionStart =
          typeof target?.selectionStart === 'number'
            ? target.selectionStart
            : current.mobileSelectionRef.current[0];
        compositionRef.current = {
          before: current.mobileTextRef.current,
          selectionStart,
        };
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
      handleWindowKey,
      setComposing,
      domEventHandlers: {
        compositionstart(_event: Event, view: EditorView) {
          compositionStart(
            view.state.doc.toString(),
            view.state.selection.main.from,
          );
          return false;
        },
        compositionend() {
          compositionEnd();
          return false;
        },
      },
    }),
    [
      handleEditorInsert,
      handleEditorBackspace,
      handleMobileChange,
      handleMobileKeyDown,
      handlePasteCapture,
      handleWindowKey,
      compositionStart,
      compositionEnd,
      setComposing,
    ],
  );
}
