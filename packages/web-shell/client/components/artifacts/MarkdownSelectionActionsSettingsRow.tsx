/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, type FormEvent } from 'react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { randomUUID } from '../../utils/random-uuid';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Field, FieldContent, FieldDescription, FieldTitle } from '../ui/field';
import { Input } from '../ui/input';
import {
  getDefaultMarkdownSelectionActions,
  MAX_MARKDOWN_SELECTION_ACTIONS,
  resetMarkdownSelectionActions,
  setMarkdownSelectionActions,
  useCustomMarkdownSelectionActions,
  type MarkdownSelectionAction,
} from './markdown-selection-actions-store';

export function MarkdownSelectionActionsSettingsRow() {
  const { t } = useI18n();
  const customActions = useCustomMarkdownSelectionActions();
  const isCustomized = customActions !== null;
  const actions: readonly MarkdownSelectionAction[] =
    customActions ?? getDefaultMarkdownSelectionActions(t);

  const [newLabel, setNewLabel] = useState('');
  const [newPrefix, setNewPrefix] = useState('');

  const commit = (next: readonly MarkdownSelectionAction[]) => {
    setMarkdownSelectionActions(next);
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= actions.length) return;
    const next = [...actions];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    commit(next);
  };

  const handleRemove = (id: string) => {
    commit(actions.filter((action) => action.id !== id));
  };

  const handleAdd = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const label = newLabel.trim();
    if (!label || !newPrefix.trim()) return;
    if (actions.length >= MAX_MARKDOWN_SELECTION_ACTIONS) return;
    commit([
      ...actions,
      {
        id: `custom-${randomUUID()}`,
        label,
        prefix: newPrefix,
      },
    ]);
    setNewLabel('');
    setNewPrefix('');
  };

  const canAdd =
    newLabel.trim().length > 0 &&
    newPrefix.trim().length > 0 &&
    actions.length < MAX_MARKDOWN_SELECTION_ACTIONS;

  return (
    <Field
      orientation="responsive"
      className="min-h-20 gap-6 px-5 py-4 max-md:min-h-0 max-md:gap-3 max-md:px-4 max-md:py-3.5"
      data-testid="markdown-selection-actions-settings"
    >
      <FieldContent className="min-w-0">
        <FieldTitle>
          <span>{t('settings.markdownSelectionActions.title')}</span>
          <Badge variant="outline">{t('settings.scope.browser')}</Badge>
        </FieldTitle>
        <FieldDescription className="max-w-3xl">
          {t('settings.markdownSelectionActions.description')}
        </FieldDescription>
      </FieldContent>
      <div className="flex w-full max-w-md min-w-0 flex-col gap-2">
        {actions.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('settings.markdownSelectionActions.empty')}
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {actions.map((action, index) => (
              <div
                key={action.id}
                className="flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {action.label}
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {action.prefix}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={index === 0}
                    aria-label={t('settings.markdownSelectionActions.moveUp')}
                    title={t('settings.markdownSelectionActions.moveUp')}
                    onClick={() => handleMove(index, -1)}
                  >
                    <ArrowUpIcon strokeWidth={1.75} />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={index === actions.length - 1}
                    aria-label={t('settings.markdownSelectionActions.moveDown')}
                    title={t('settings.markdownSelectionActions.moveDown')}
                    onClick={() => handleMove(index, 1)}
                  >
                    <ArrowDownIcon strokeWidth={1.75} />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('settings.markdownSelectionActions.remove')}
                    title={t('settings.markdownSelectionActions.remove')}
                    onClick={() => handleRemove(action.id)}
                  >
                    <Trash2Icon strokeWidth={1.75} />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        <form
          className="flex flex-wrap items-center gap-1.5"
          onSubmit={handleAdd}
        >
          <Input
            value={newLabel}
            onChange={(event) => setNewLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                event.preventDefault();
              }
            }}
            placeholder={t(
              'settings.markdownSelectionActions.labelPlaceholder',
            )}
            aria-label={t('settings.markdownSelectionActions.labelPlaceholder')}
            disabled={actions.length >= MAX_MARKDOWN_SELECTION_ACTIONS}
            className="h-7 min-w-[7rem] flex-1 text-xs md:text-xs"
          />
          <Input
            value={newPrefix}
            onChange={(event) => setNewPrefix(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                event.preventDefault();
              }
            }}
            placeholder={t(
              'settings.markdownSelectionActions.prefixPlaceholder',
            )}
            aria-label={t(
              'settings.markdownSelectionActions.prefixPlaceholder',
            )}
            disabled={actions.length >= MAX_MARKDOWN_SELECTION_ACTIONS}
            className="h-7 min-w-[9rem] flex-[1.4] text-xs md:text-xs"
          />
          <Button
            type="submit"
            variant="secondary"
            size="xs"
            disabled={!canAdd}
          >
            <PlusIcon strokeWidth={1.75} />
            {t('settings.markdownSelectionActions.add')}
          </Button>
        </form>
        {isCustomized && (
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={resetMarkdownSelectionActions}
            >
              <RotateCcwIcon strokeWidth={1.75} />
              {t('settings.markdownSelectionActions.reset')}
            </Button>
          </div>
        )}
      </div>
    </Field>
  );
}
