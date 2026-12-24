import {
  defaultKeymap,
  history,
  historyKeymap,
  isolateHistory,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from '@codemirror/commands';
import { Text, type EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { Redo2Icon, Undo2Icon, XIcon } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog';
import { formatFileName } from './file-name-display';
import {
  WorkspaceFileConflict,
  type WorkspaceFileEdit,
  type WorkspaceFileSnapshot,
} from './workspace-file-edit';
import { editorMessages } from './workspace-file-editor-messages';
import styles from './WorkspaceFileEditor.module.css';

interface WorkspaceFileEditorProps {
  path: string;
  edit: WorkspaceFileEdit;
  onSaved: () => void;
  onClose: () => void;
}

const MAX_BYTES = 256 * 1024;

function textError(text: string) {
  if (
    text.length > MAX_BYTES ||
    new TextEncoder().encode(text).length > MAX_BYTES
  ) {
    return 'tooLarge';
  }
  if (text.includes('\0') || /[\uD800-\uDFFF]/u.test(text)) return 'invalid';
  return undefined;
}

function decode(snapshot: WorkspaceFileSnapshot) {
  if (
    typeof snapshot?.text !== 'string' ||
    typeof snapshot.hash !== 'string' ||
    !snapshot.hash.trim() ||
    ('error' in snapshot && snapshot.error) ||
    ('truncated' in snapshot && snapshot.truncated) ||
    ('complete' in snapshot && snapshot.complete === false)
  ) {
    return 'readFailed';
  }
  const { text } = snapshot;
  const error = textError(text);
  if (error) return error;
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const eol = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  const lines = text.slice(bom.length).split(eol);
  if (lines.some((line) => /[\r\n]/.test(line))) return 'mixed';
  return { snapshot, bom, eol, doc: Text.of(lines) };
}

type Baseline = Exclude<ReturnType<typeof decode>, string>;
type ReadError = Extract<ReturnType<typeof decode>, string>;

export function WorkspaceFileEditor({
  path,
  edit,
  onSaved,
  onClose,
}: WorkspaceFileEditorProps) {
  const { language, t } = useI18n();
  const m = editorMessages[language];
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const request = useRef<AbortController | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [baseline, setBaseline] = useState<Baseline>();
  const [draft, setDraft] = useState<EditorState>();
  const [phase, setPhase] = useState<
    'loading' | 'ready' | 'saving' | 'conflict' | ReadError
  >('loading');
  const [saveError, setSaveError] = useState<
    ReturnType<typeof textError> | 'saveFailed'
  >();
  const [confirm, setConfirm] = useState<'close' | 'reload'>();
  const blocked =
    phase !== 'ready' && phase !== 'saving' && phase !== 'loading';
  const problem = blocked ? phase : saveError;
  const dirty = !!(baseline && draft && !baseline.doc.eq(draft.doc));
  const protect = dirty || phase === 'saving';

  const read = useCallback(async () => {
    if (!host || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPhase('loading');
    setSaveError(undefined);
    setConfirm(undefined);
    try {
      const snapshot = await edit.read(path, controller.signal);
      if (controller.signal.aborted) return;
      const file = decode(snapshot);
      if (typeof file === 'string') {
        setPhase(file);
        return;
      }
      const editor = new EditorView({
        parent: host,
        doc: file.doc,
        extensions: [
          lineNumbers(),
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.contentAttributes.of({
            'aria-label': formatFileName(path),
          }),
          EditorView.updateListener.of(({ docChanged, state }) => {
            if (!docChanged) return;
            setDraft(state);
            setSaveError(undefined);
          }),
        ],
      });
      view.current?.destroy();
      view.current = editor;
      setDraft(editor.state);
      setBaseline(file);
      setConfirm(undefined);
      setPhase('ready');
    } catch {
      if (!controller.signal.aborted) setPhase('readFailed');
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [edit, host, path]);

  useLayoutEffect(() => {
    setBaseline(undefined);
    setDraft(undefined);
    setConfirm(undefined);
    void read();
    return () => {
      request.current?.abort();
      request.current = null;
      view.current?.destroy();
      view.current = null;
    };
  }, [read]);

  useLayoutEffect(() => {
    if (baseline) view.current?.focus();
  }, [baseline]);

  useLayoutEffect(() => {
    if (!protect) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [protect]);

  async function save() {
    const editor = view.current;
    if (
      !editor ||
      !baseline ||
      phase !== 'ready' ||
      request.current ||
      confirm
    ) {
      return;
    }
    editor.focus();
    const { doc } = editor.state;
    if (baseline.doc.eq(doc)) return;
    const text = baseline.bom + doc.sliceString(0, doc.length, baseline.eol);
    const error = textError(text);
    if (error) {
      setSaveError(error);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPhase('saving');
    setSaveError(undefined);
    editor.dispatch({ annotations: isolateHistory.of('full') });
    try {
      const { hash } = await edit.save(path, baseline.snapshot, text);
      if (controller.signal.aborted) return;
      if (!hash.trim()) throw new Error();
      setBaseline({
        ...baseline,
        doc,
        snapshot: { ...baseline.snapshot, text, hash },
      });
      setPhase('ready');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof WorkspaceFileConflict) {
        setPhase('conflict');
      } else {
        setSaveError('saveFailed');
        setPhase('ready');
      }
      return;
    } finally {
      if (request.current === controller) request.current = null;
    }
    onSaved();
  }

  function close() {
    if (phase === 'saving') return;
    if (dirty) setConfirm('close');
    else onClose();
  }

  const label = formatFileName(path);
  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={false}
          className="flex h-[85dvh] max-w-[calc(100%-1rem)] flex-col gap-0 p-0 sm:max-w-[min(92vw,70rem)]"
          onOpenAutoFocus={() => {
            if (document.activeElement instanceof HTMLElement)
              previousFocus.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            previousFocus.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) event.preventDefault();
            event.stopPropagation();
          }}
          onKeyDownCapture={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              !event.altKey &&
              !event.shiftKey &&
              (event.key.toLowerCase() === 's' ||
                (!/^[a-z]$/i.test(event.key) && event.code === 'KeyS'))
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.nativeEvent.isComposing && !event.repeat) void save();
            }
          }}
        >
          <header className={styles.header}>
            <DialogTitle className={styles.path} dir="ltr">
              {label}
            </DialogTitle>
            <div className={styles.actions}>
              <span
                role="status"
                className="me-auto text-xs text-muted-foreground"
              >
                {phase === 'loading'
                  ? t('common.loading')
                  : dirty
                    ? m.dirty
                    : null}
              </span>
              <Button
                variant="ghost"
                size="icon"
                aria-label={m.undo}
                title={m.undo}
                disabled={!draft || phase === 'loading' || !undoDepth(draft)}
                onClick={() => {
                  if (view.current) {
                    undo(view.current);
                    view.current.focus();
                  }
                }}
              >
                <Undo2Icon />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={m.redo}
                title={m.redo}
                disabled={!draft || phase === 'loading' || !redoDepth(draft)}
                onClick={() => {
                  if (view.current) {
                    redo(view.current);
                    view.current.focus();
                  }
                }}
              >
                <Redo2Icon />
              </Button>
              <Button
                onClick={() => void save()}
                disabled={!dirty || phase !== 'ready'}
                aria-keyshortcuts="Control+S Meta+S"
              >
                {phase === 'saving' ? m.saving : m.save}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('dialog.close')}
                title={t('dialog.close')}
                disabled={phase === 'saving'}
                onClick={close}
              >
                <XIcon />
              </Button>
            </div>
          </header>
          {problem && (
            <div className={styles.notice} role="alert">
              <span>{m[problem]}</span>
              {blocked && (
                <Button
                  variant="outline"
                  onClick={() =>
                    baseline ? setConfirm('reload') : void read()
                  }
                >
                  {baseline ? m.reload : t('common.retry')}
                </Button>
              )}
            </div>
          )}
          <div
            dir="ltr"
            ref={setHost}
            className={styles.editor}
            hidden={phase === 'loading'}
          />
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open) setConfirm(undefined);
        }}
      >
        <AlertDialogContent
          className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+1)]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            view.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === 'reload' ? m.reloadPrompt : m.closePrompt}
            </AlertDialogTitle>
            <AlertDialogDescription>{m.warning}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!confirm}
              onClick={() => {
                if (confirm === 'reload') void read();
                if (confirm === 'close') onClose();
              }}
            >
              {confirm === 'reload' ? m.reload : m.discard}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
