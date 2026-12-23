/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CornerDownLeftIcon,
  CrosshairIcon,
  PencilIcon,
  StickyNoteIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  SelectionCopyMenu,
  type SelectionCopyContext,
  type SelectionCopyValue,
} from '../messages/SelectionCopyMenu';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Separator } from '../ui/separator';
import {
  addMarkdownAnnotation,
  captureSelectionContext,
  clearMarkdownAnnotations,
  findMarkdownAnnotationRange,
  getMarkdownAnnotationDocKey,
  removeMarkdownAnnotation,
  syncMarkdownAnnotationHighlights,
  updateMarkdownAnnotation,
  useMarkdownAnnotations,
  type MarkdownInlineNote,
} from './markdown-annotations';
import {
  getDefaultMarkdownSelectionActions,
  useCustomMarkdownSelectionActions,
} from './markdown-selection-actions-store';

export const PreviewInsertContext = createContext<
  ((text: string) => void) | undefined
>(undefined);

const PreviewWorkspaceContext = createContext<string | undefined>(undefined);

export function PreviewInsertScope({
  tab,
  workspaceCwd,
  onInsertContext,
  children,
}: {
  tab?: { workspaceCwd?: string };
  workspaceCwd?: string;
  onInsertContext?: (text: string) => void;
  children: ReactNode;
}) {
  const inherited = useContext(PreviewInsertContext);
  const inheritedWorkspaceCwd = useContext(PreviewWorkspaceContext);
  const candidate = onInsertContext ?? inherited;
  const effectiveWorkspaceCwd = workspaceCwd ?? inheritedWorkspaceCwd;
  const tabCwd = tab?.workspaceCwd;
  const value =
    !tabCwd || tabCwd === effectiveWorkspaceCwd ? candidate : undefined;
  return (
    <PreviewWorkspaceContext.Provider value={effectiveWorkspaceCwd}>
      <PreviewInsertContext.Provider value={value}>
        {children}
      </PreviewInsertContext.Provider>
    </PreviewWorkspaceContext.Provider>
  );
}

function formatInlineCode(value: string): string {
  let longest = 0;
  for (const match of value.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

function formatQuotedLines(selection: string): string {
  return selection
    .trim()
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

export function formatMarkdownSelectionForComposer({
  workspacePath,
  selection,
  instruction,
}: {
  workspacePath: string;
  selection: string;
  instruction?: string;
}): string {
  const quotedLines = formatQuotedLines(selection);
  const trimmedPath = workspacePath.trim();
  const header = trimmedPath ? `From ${formatInlineCode(trimmedPath)}:\n` : '';
  const trimmedInstruction = instruction?.trim() ?? '';
  if (trimmedInstruction) {
    return `${header}${quotedLines}\n\n${trimmedInstruction}\n`;
  }
  return `${header}${quotedLines}\n\n`;
}

export function formatMarkdownNotesBatchForComposer({
  workspacePath,
  notes,
}: {
  workspacePath: string;
  notes: readonly Pick<
    MarkdownInlineNote,
    'quoteMarkdown' | 'quoteText' | 'note'
  >[];
}): string {
  if (notes.length === 0) return '';
  if (notes.length === 1) {
    const single = notes[0]!;
    return formatMarkdownSelectionForComposer({
      workspacePath,
      selection: single.quoteMarkdown.trim() || single.quoteText.trim(),
      instruction: single.note,
    });
  }
  const trimmedPath = workspacePath.trim();
  const header = trimmedPath
    ? `From ${formatInlineCode(trimmedPath)}:\n\n`
    : '';
  const body = notes
    .map((entry, index) => {
      const excerpt = entry.quoteMarkdown.trim() || entry.quoteText.trim();
      return `${index + 1}.\n${formatQuotedLines(excerpt)}\n\n${entry.note.trim()}`;
    })
    .join('\n\n');
  return `${header}${body}\n`;
}

export interface MarkdownSelectionPromptProps {
  workspacePath: string;
  selection: SelectionCopyValue;
  onInsertContext: (text: string) => void;
  onSaveNote?: (instruction: string) => void;
  onDismiss: () => void;
}

export function MarkdownSelectionPrompt({
  workspacePath,
  selection,
  onInsertContext,
  onSaveNote,
  onDismiss,
}: MarkdownSelectionPromptProps) {
  const { t } = useI18n();
  const customActions = useCustomMarkdownSelectionActions();
  const quickActions = customActions ?? getDefaultMarkdownSelectionActions(t);
  const [instruction, setInstruction] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingCaretRef = useRef(false);

  useLayoutEffect(() => {
    if (!pendingCaretRef.current) return;
    pendingCaretRef.current = false;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }, [instruction]);

  const applyTemplate = (prefix: string) => {
    if (instruction === prefix) {
      const input = inputRef.current;
      if (input) {
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
      return;
    }
    pendingCaretRef.current = true;
    setInstruction(prefix);
  };

  const clearDomSelection = () => {
    const root = formRef.current?.getRootNode() as
      | Document
      | ShadowRoot
      | undefined;
    const domSelection =
      (root as Document | undefined)?.getSelection?.() ??
      formRef.current?.ownerDocument.getSelection();
    domSelection?.removeAllRanges();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const excerpt = selection.markdown.trim() || selection.text.trim();
    if (!excerpt) {
      onDismiss();
      return;
    }
    const formatted = formatMarkdownSelectionForComposer({
      workspacePath,
      selection: excerpt,
      instruction,
    });
    clearDomSelection();
    onInsertContext(formatted);
    onDismiss();
  };

  const handleSaveNote = () => {
    if (!onSaveNote) return;
    const trimmed = instruction.trim();
    if (!trimmed) return;
    clearDomSelection();
    onSaveNote(trimmed);
    onDismiss();
  };

  const canSaveNote = instruction.trim().length > 0;

  return (
    <div
      className="flex w-72 max-w-[min(18rem,calc(100vw-2rem))] flex-col gap-1.5 px-1 pb-1"
      data-web-shell-markdown-selection-prompt
    >
      <Separator className="my-0.5" />
      {quickActions.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {quickActions.map((action) => (
            <Button
              key={action.id}
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => applyTemplate(action.prefix)}
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
      <form
        ref={formRef}
        className="flex items-center gap-1"
        onSubmit={handleSubmit}
      >
        <Input
          ref={inputRef}
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && event.nativeEvent.isComposing) {
              event.preventDefault();
            }
          }}
          placeholder={t('artifact.selectionPromptPlaceholder')}
          aria-label={t('artifact.selectionPromptLabel')}
          className="h-7 text-xs md:text-xs"
        />
        {onSaveNote && (
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            disabled={!canSaveNote}
            aria-label={t('artifact.selectionAddNote')}
            title={
              canSaveNote
                ? t('artifact.selectionAddNote')
                : t('artifact.selectionAddNoteHint')
            }
            onClick={handleSaveNote}
          >
            <BookmarkPlusIcon strokeWidth={1.75} />
          </Button>
        )}
        <Button
          type="submit"
          size="icon-sm"
          variant="default"
          aria-label={t('artifact.selectionAddToChat')}
          title={t('artifact.selectionAddToChat')}
        >
          <CornerDownLeftIcon strokeWidth={1.75} />
        </Button>
      </form>
    </div>
  );
}

function summarizeQuote(note: MarkdownInlineNote): string {
  const singleLine = (note.quoteText || note.quoteMarkdown)
    .replace(/\s+/g, ' ')
    .trim();
  return singleLine.length > 100 ? `${singleLine.slice(0, 99)}…` : singleLine;
}

function MarkdownAnnotationsBar({
  notes,
  outdatedIds,
  activeNoteId,
  expanded,
  onToggleExpanded,
  onLocate,
  onInsertSingle,
  onInsertAll,
  onEdit,
  onRemove,
  onClearAll,
}: {
  notes: readonly MarkdownInlineNote[];
  outdatedIds: ReadonlySet<string>;
  activeNoteId: string | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  onLocate: (noteId: string) => void;
  onInsertSingle: (note: MarkdownInlineNote) => void;
  onInsertAll: () => void;
  onEdit: (noteId: string, nextText: string) => void;
  onRemove: (noteId: string) => void;
  onClearAll: () => void;
}) {
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');

  const countLabel =
    notes.length === 1
      ? t('artifact.selectionNotesCountOne')
      : t('artifact.selectionNotesCount', { count: notes.length });

  const startEdit = (entry: MarkdownInlineNote) => {
    setEditingId(entry.id);
    setEditingValue(entry.note);
  };

  const commitEdit = (noteId: string) => {
    const trimmed = editingValue.trim();
    if (trimmed) {
      onEdit(noteId, trimmed);
    }
    setEditingId(null);
    setEditingValue('');
  };

  return (
    <div
      className="mb-3 rounded-lg border border-border bg-muted/40 text-xs"
      data-web-shell-markdown-notes
      data-selection-copy-ignore
      data-selection-copy-gesture
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 font-medium text-foreground hover:text-primary"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t('artifact.selectionNotesHide')
              : t('artifact.selectionNotesShow')
          }
          onClick={onToggleExpanded}
        >
          <StickyNoteIcon
            className="size-3.5 text-primary"
            strokeWidth={1.75}
          />
          <span>{countLabel}</span>
          {expanded ? (
            <ChevronUpIcon className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          )}
        </button>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="default"
            onClick={onInsertAll}
          >
            <CornerDownLeftIcon strokeWidth={1.75} />
            {t('artifact.selectionNotesInsertAll')}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={onClearAll}>
            {t('artifact.selectionNotesClearAll')}
          </Button>
        </div>
      </div>
      {expanded && (
        <div className="flex flex-col gap-1.5 border-t border-border/70 px-2.5 py-2">
          {notes.map((entry) => {
            const isOutdated = outdatedIds.has(entry.id);
            const isActive = activeNoteId === entry.id;
            const isEditing = editingId === entry.id;
            return (
              <div
                key={entry.id}
                className={`rounded-md border px-2 py-1.5 ${
                  isActive
                    ? 'border-primary/60 bg-primary/5'
                    : 'border-border/70 bg-background/80'
                }`}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="line-clamp-2 border-s-2 border-primary/50 ps-1.5 text-[11px] text-muted-foreground">
                        {summarizeQuote(entry)}
                      </span>
                      {isOutdated && (
                        <Badge
                          variant="outline"
                          className="h-4 px-1 text-[10px] font-normal text-muted-foreground"
                          title={t('artifact.selectionNoteOutdatedTitle')}
                        >
                          {t('artifact.selectionNoteOutdated')}
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {!isOutdated && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('artifact.selectionNoteLocate')}
                        title={t('artifact.selectionNoteLocate')}
                        onClick={() => onLocate(entry.id)}
                      >
                        <CrosshairIcon strokeWidth={1.75} />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('artifact.selectionNoteInsert')}
                      title={t('artifact.selectionNoteInsert')}
                      onClick={() => onInsertSingle(entry)}
                    >
                      <CornerDownLeftIcon strokeWidth={1.75} />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('artifact.selectionNoteEdit')}
                      title={t('artifact.selectionNoteEdit')}
                      onClick={() => startEdit(entry)}
                    >
                      <PencilIcon strokeWidth={1.75} />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('artifact.selectionNoteDelete')}
                      title={t('artifact.selectionNoteDelete')}
                      onClick={() => onRemove(entry.id)}
                    >
                      <Trash2Icon strokeWidth={1.75} />
                    </Button>
                  </div>
                </div>
                {isEditing ? (
                  <form
                    className="mt-1.5 flex items-center gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      commitEdit(entry.id);
                    }}
                  >
                    <Input
                      value={editingValue}
                      onChange={(event) => setEditingValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key === 'Enter' &&
                          event.nativeEvent.isComposing
                        ) {
                          event.preventDefault();
                        } else if (event.key === 'Escape') {
                          setEditingId(null);
                          setEditingValue('');
                        }
                      }}
                      aria-label={t('artifact.selectionNoteEdit')}
                      className="h-6 text-xs md:text-xs"
                      autoFocus
                    />
                    <Button
                      type="submit"
                      size="icon-xs"
                      variant="default"
                      disabled={!editingValue.trim()}
                      aria-label={t('artifact.selectionNoteSave')}
                      title={t('artifact.selectionNoteSave')}
                    >
                      <CheckIcon strokeWidth={1.75} />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t('artifact.selectionNoteCancel')}
                      title={t('artifact.selectionNoteCancel')}
                      onClick={() => {
                        setEditingId(null);
                        setEditingValue('');
                      }}
                    >
                      <XIcon strokeWidth={1.75} />
                    </Button>
                  </form>
                ) : (
                  <p className="mt-1 whitespace-pre-wrap text-foreground">
                    {entry.note}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MarkdownSelectionMenu({
  children,
  className,
  content,
  workspacePath,
  onInsertContext,
}: {
  children: ReactNode;
  className: string;
  content: string;
  workspacePath: string;
  onInsertContext?: (text: string) => void;
}) {
  const { t } = useI18n();
  const inheritedInsertContext = useContext(PreviewInsertContext);
  const workspaceCwd = useContext(PreviewWorkspaceContext);
  const insertContext = onInsertContext ?? inheritedInsertContext;
  const docKey = insertContext
    ? getMarkdownAnnotationDocKey(workspaceCwd, workspacePath)
    : undefined;
  const notes = useMarkdownAnnotations(docKey);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(true);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [outdatedIds, setOutdatedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const rangesByIdRef = useRef<Map<string, Range>>(new Map());

  useEffect(() => {
    setActiveNoteId(null);
  }, [docKey]);

  useEffect(() => {
    const map = new Map<string, Range>();
    if (!containerEl || notes.length === 0) {
      rangesByIdRef.current = map;
      setOutdatedIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    const outdated = new Set<string>();
    const ranges: Range[] = [];
    for (const entry of notes) {
      const range = findMarkdownAnnotationRange(containerEl, entry);
      if (range) {
        map.set(entry.id, range);
        ranges.push(range);
      } else {
        outdated.add(entry.id);
      }
    }
    rangesByIdRef.current = map;
    setOutdatedIds((prev) => {
      if (
        prev.size === outdated.size &&
        [...outdated].every((id) => prev.has(id))
      ) {
        return prev;
      }
      return outdated;
    });
    const activeRange = activeNoteId ? map.get(activeNoteId) : undefined;
    return syncMarkdownAnnotationHighlights(
      containerEl.ownerDocument,
      ranges,
      activeRange,
    );
  }, [containerEl, content, notes, activeNoteId]);

  const handleSaveNote = useCallback(
    (
      selection: SelectionCopyValue,
      context: SelectionCopyContext,
      instruction: string,
    ) => {
      if (!docKey) return;
      const anchor = context.root
        ? captureSelectionContext(context.root, context.range)
        : { quoteText: selection.text, prefix: '', suffix: '' };
      const created = addMarkdownAnnotation(docKey, {
        workspacePath,
        quoteText: anchor.quoteText || selection.text,
        quoteMarkdown: selection.markdown,
        prefix: anchor.prefix,
        suffix: anchor.suffix,
        note: instruction,
      });
      if (created) {
        setNotesExpanded(true);
        setActiveNoteId(created.id);
      }
    },
    [docKey, workspacePath],
  );

  const handleLocate = useCallback((noteId: string) => {
    setActiveNoteId(noteId);
    const range = rangesByIdRef.current.get(noteId);
    const startNode = range?.startContainer;
    const element =
      startNode?.nodeType === Node.ELEMENT_NODE
        ? (startNode as Element)
        : startNode?.parentElement;
    element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, []);

  const handleInsertSingle = useCallback(
    (entry: MarkdownInlineNote) => {
      if (!insertContext || !docKey) return;
      const formatted = formatMarkdownNotesBatchForComposer({
        workspacePath,
        notes: [entry],
      });
      insertContext(formatted);
      removeMarkdownAnnotation(docKey, entry.id);
      if (activeNoteId === entry.id) setActiveNoteId(null);
    },
    [activeNoteId, docKey, insertContext, workspacePath],
  );

  const handleInsertAll = useCallback(() => {
    if (!insertContext || !docKey || notes.length === 0) return;
    const formatted = formatMarkdownNotesBatchForComposer({
      workspacePath,
      notes,
    });
    insertContext(formatted);
    clearMarkdownAnnotations(docKey);
    setActiveNoteId(null);
  }, [docKey, insertContext, notes, workspacePath]);

  return (
    <SelectionCopyMenu
      className={className}
      content={content}
      enabled
      ariaLabel={insertContext ? t('artifact.selectionMenuLabel') : undefined}
      onContainerElement={setContainerEl}
      renderExtra={
        insertContext
          ? (selection, dismiss, context) => (
              <MarkdownSelectionPrompt
                key={`${workspacePath}:${selection.markdown}`}
                workspacePath={workspacePath}
                selection={selection}
                onInsertContext={insertContext}
                onSaveNote={(instruction) =>
                  handleSaveNote(selection, context, instruction)
                }
                onDismiss={dismiss}
              />
            )
          : undefined
      }
    >
      {insertContext && notes.length > 0 && (
        <MarkdownAnnotationsBar
          key={docKey}
          notes={notes}
          outdatedIds={outdatedIds}
          activeNoteId={activeNoteId}
          expanded={notesExpanded}
          onToggleExpanded={() => setNotesExpanded((prev) => !prev)}
          onLocate={handleLocate}
          onInsertSingle={handleInsertSingle}
          onInsertAll={handleInsertAll}
          onEdit={(noteId, nextText) => {
            if (docKey) updateMarkdownAnnotation(docKey, noteId, nextText);
          }}
          onRemove={(noteId) => {
            if (!docKey) return;
            removeMarkdownAnnotation(docKey, noteId);
            if (activeNoteId === noteId) setActiveNoteId(null);
          }}
          onClearAll={() => {
            if (!docKey) return;
            clearMarkdownAnnotations(docKey);
            setActiveNoteId(null);
          }}
        />
      )}
      {children}
    </SelectionCopyMenu>
  );
}
