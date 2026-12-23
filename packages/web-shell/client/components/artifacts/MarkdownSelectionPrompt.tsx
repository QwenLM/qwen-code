/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { CornerDownLeftIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  SelectionCopyMenu,
  type SelectionCopyValue,
} from '../messages/SelectionCopyMenu';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Separator } from '../ui/separator';

export const PreviewInsertContext = createContext<
  ((text: string) => void) | undefined
>(undefined);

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
  const candidate = onInsertContext ?? inherited;
  const tabCwd = tab?.workspaceCwd;
  const value = !tabCwd || tabCwd === workspaceCwd ? candidate : undefined;
  return (
    <PreviewInsertContext.Provider value={value}>
      {children}
    </PreviewInsertContext.Provider>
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

export function formatMarkdownSelectionForComposer({
  workspacePath,
  selection,
  instruction,
}: {
  workspacePath: string;
  selection: string;
  instruction?: string;
}): string {
  const trimmedSelection = selection.trim();
  const quotedLines = trimmedSelection
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
  const trimmedPath = workspacePath.trim();
  const header = trimmedPath ? `From ${formatInlineCode(trimmedPath)}:\n` : '';
  const trimmedInstruction = instruction?.trim() ?? '';
  if (trimmedInstruction) {
    return `${header}${quotedLines}\n\n${trimmedInstruction}\n`;
  }
  return `${header}${quotedLines}\n\n`;
}

export interface MarkdownSelectionPromptProps {
  workspacePath: string;
  selection: SelectionCopyValue;
  onInsertContext: (text: string) => void;
  onDismiss: () => void;
}

export function MarkdownSelectionPrompt({
  workspacePath,
  selection,
  onInsertContext,
  onDismiss,
}: MarkdownSelectionPromptProps) {
  const { t } = useI18n();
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

  const quickActions = [
    {
      id: 'remove',
      label: t('artifact.selectionActionRemove'),
      prefix: t('artifact.selectionActionRemovePrefix'),
    },
    {
      id: 'go-deeper',
      label: t('artifact.selectionActionGoDeeper'),
      prefix: t('artifact.selectionActionGoDeeperPrefix'),
    },
    {
      id: 'rephrase',
      label: t('artifact.selectionActionRephrase'),
      prefix: t('artifact.selectionActionRephrasePrefix'),
    },
  ] as const;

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
    const root = formRef.current?.getRootNode() as
      | Document
      | ShadowRoot
      | undefined;
    const domSelection =
      (root as Document | undefined)?.getSelection?.() ??
      formRef.current?.ownerDocument.getSelection();
    domSelection?.removeAllRanges();
    onInsertContext(formatted);
    onDismiss();
  };

  return (
    <div
      className="flex w-72 max-w-[min(18rem,calc(100vw-2rem))] flex-col gap-1.5 px-1 pb-1"
      data-web-shell-markdown-selection-prompt
    >
      <Separator className="my-0.5" />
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
  const inheritedInsertContext = useContext(PreviewInsertContext);
  const insertContext = onInsertContext ?? inheritedInsertContext;
  return (
    <SelectionCopyMenu
      className={className}
      content={content}
      enabled
      renderExtra={
        insertContext
          ? (selection, dismiss) => (
              <MarkdownSelectionPrompt
                key={`${workspacePath}:${selection.markdown}`}
                workspacePath={workspacePath}
                selection={selection}
                onInsertContext={insertContext}
                onDismiss={dismiss}
              />
            )
          : undefined
      }
    >
      {children}
    </SelectionCopyMenu>
  );
}
