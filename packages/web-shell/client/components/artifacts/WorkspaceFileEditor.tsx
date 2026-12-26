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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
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
  clearWorkspaceFileDraft,
  getWorkspaceFileDraft,
  setWorkspaceFileDraft,
  WORKSPACE_FILE_EDIT_MAX_BYTES,
  workspaceFileDraftKey,
  WorkspaceFileConflict,
  WorkspaceFileReadError,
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
  onReadOnly?: (path: string) => void;
}

const MAX_BYTES = WORKSPACE_FILE_EDIT_MAX_BYTES;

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
type Phase = 'loading' | 'ready' | 'saving' | 'conflict' | ReadError;
type TerminalReadError = 'invalid' | 'tooLarge';
const TERMINAL_READ_ERRORS = new Set<Phase>(['invalid', 'tooLarge']);
function isTerminalReadError(value: string): value is TerminalReadError {
  return value === 'invalid' || value === 'tooLarge';
}

interface CachedWorkspaceDraft {
  baseline: Baseline;
  text: string;
  phase: Exclude<Phase, 'loading' | 'saving'>;
  saveError: ReturnType<typeof textError> | 'saveFailed' | undefined;
  unconfirmed: boolean;
}

export function WorkspaceFileEditor({
  path,
  edit,
  onSaved,
  onClose,
  onReadOnly,
}: WorkspaceFileEditorProps) {
  const { language, t } = useI18n();
  const m = editorMessages[language];
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const request = useRef<AbortController | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const onReadOnlyRef = useRef(onReadOnly);
  onReadOnlyRef.current = onReadOnly;
  const [baseline, setBaseline] = useState<Baseline>();
  const [draft, setDraft] = useState<EditorState>();
  const [phase, setPhase] = useState<Phase>('loading');
  const [saveError, setSaveError] = useState<
    ReturnType<typeof textError> | 'saveFailed'
  >();
  const [unconfirmed, setUnconfirmed] = useState(false);
  const unconfirmedRef = useRef(false);
  const markUnconfirmed = useCallback((value: boolean) => {
    unconfirmedRef.current = value;
    setUnconfirmed(value);
  }, []);
  const [confirm, setConfirm] = useState<'close' | 'reload'>();
  const blocked =
    phase !== 'ready' && phase !== 'saving' && phase !== 'loading';
  const problem = blocked ? phase : saveError;
  const dirty = !!(baseline && draft && !baseline.doc.eq(draft.doc));
  const protect = dirty || unconfirmed || phase === 'saving';
  const cacheKey = workspaceFileDraftKey(edit, path);

  const makeEditor = useCallback(
    (parent: HTMLDivElement, doc: Text) =>
      new EditorView({
        parent,
        doc,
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
            setSaveError((current) =>
              unconfirmedRef.current && current === 'saveFailed'
                ? current
                : undefined,
            );
          }),
        ],
      }),
    [path],
  );

  const markReadOnly = useCallback(() => {
    onReadOnlyRef.current?.(path);
  }, [path]);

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
        if (isTerminalReadError(file)) markReadOnly();
        return;
      }
      const editor = makeEditor(host, file.doc);
      view.current?.destroy();
      view.current = editor;
      setDraft(editor.state);
      setBaseline(file);
      markUnconfirmed(false);
      setConfirm(undefined);
      setPhase('ready');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof WorkspaceFileReadError) {
        setPhase(error.kind);
        markReadOnly();
      } else {
        setPhase('readFailed');
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [edit, host, makeEditor, markReadOnly, markUnconfirmed, path]);

  useLayoutEffect(() => {
    setBaseline(undefined);
    setDraft(undefined);
    setConfirm(undefined);
    markUnconfirmed(false);
    const cached = host
      ? getWorkspaceFileDraft<CachedWorkspaceDraft>(cacheKey)
      : undefined;
    if (host && cached) {
      const editor = makeEditor(host, Text.of(cached.text.split('\n')));
      view.current?.destroy();
      view.current = editor;
      setDraft(editor.state);
      setBaseline(cached.baseline);
      setSaveError(cached.saveError);
      markUnconfirmed(Boolean(cached.unconfirmed));
      setPhase(cached.phase);
    } else {
      void read();
    }
    return () => {
      request.current?.abort();
      request.current = null;
      view.current?.destroy();
      view.current = null;
    };
  }, [cacheKey, makeEditor, markUnconfirmed, read, host]);

  useEffect(() => {
    if (!cacheKey || !baseline || !draft) return;
    const saving = phase === 'saving';
    setWorkspaceFileDraft(cacheKey, {
      baseline,
      text: draft.doc.toString(),
      phase: saving || phase === 'loading' ? 'ready' : phase,
      saveError: saving
        ? 'saveFailed'
        : phase === 'loading'
          ? unconfirmed
            ? 'saveFailed'
            : undefined
          : saveError,
      unconfirmed: unconfirmed || saving,
    } satisfies CachedWorkspaceDraft);
  }, [baseline, cacheKey, draft, phase, saveError, unconfirmed]);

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
    if (baseline.doc.eq(doc) && !unconfirmedRef.current) return;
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
      const result = await edit.save(path, baseline.snapshot, text);
      if (controller.signal.aborted) return;
      if ('superseded' in result) {
        const confirmedText = result.superseded.text;
        if (textError(confirmedText) || !confirmedText.startsWith(baseline.bom))
          throw new Error();
        const lines = confirmedText
          .slice(baseline.bom.length)
          .split(baseline.eol);
        if (lines.some((line) => /[\r\n]/.test(line))) throw new Error();
        setBaseline({
          snapshot: {
            ...baseline.snapshot,
            text: confirmedText,
            hash: result.superseded.hash,
          },
          bom: baseline.bom,
          eol: baseline.eol,
          doc: Text.of(lines),
        });
        markUnconfirmed(false);
        setSaveError('saveFailed');
        setPhase('ready');
      } else {
        const { hash } = result;
        if (!hash.trim()) throw new Error();
        setBaseline({
          ...baseline,
          doc,
          snapshot: { ...baseline.snapshot, text, hash },
        });
        markUnconfirmed(false);
        setPhase('ready');
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof WorkspaceFileConflict) {
        markUnconfirmed(false);
        setPhase('conflict');
      } else {
        markUnconfirmed(true);
        setSaveError('saveFailed');
        setPhase('ready');
      }
      return;
    } finally {
      if (request.current === controller) request.current = null;
    }
    onSaved();
  }

  function finishClose() {
    clearWorkspaceFileDraft(cacheKey);
    onClose();
  }

  function close() {
    if (phase === 'saving') return;
    if (dirty || unconfirmed) setConfirm('close');
    else finishClose();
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
                  : dirty || unconfirmed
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
                disabled={(!dirty && !unconfirmed) || phase !== 'ready'}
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
              {blocked && !TERMINAL_READ_ERRORS.has(phase) && (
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
                if (confirm === 'close') finishClose();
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
