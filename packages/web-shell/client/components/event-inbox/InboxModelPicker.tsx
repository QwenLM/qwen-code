/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type AriaAttributes,
} from 'react';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import type { DaemonInboxAgentState } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { inboxModelPickerMessages } from './inbox-model-picker-messages';

type Props = Pick<AriaAttributes, 'aria-invalid' | 'aria-describedby'> & {
  label: string;
  value: string;
  ids: string[];
  models?: DaemonInboxAgentState['models'];
  emptyLabel: string;
  onChange: (id: string) => void;
  disabled?: boolean;
};

export const InboxModelPicker = forwardRef<HTMLButtonElement, Props>(
  function InboxModelPicker(
    { label, value, ids, models, emptyLabel, onChange, disabled, ...aria },
    ref,
  ) {
    const { language, t } = useI18n();
    const copy = inboxModelPickerMessages[language];
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [highlight, setHighlight] = useState<string>();
    const listId = useId();
    const valueId = useId();
    const activeRef = useRef<HTMLDivElement>(null);
    const catalog = new Map(models?.map((model) => [model.id, model]));
    const term = query.trim().toLowerCase();
    const groups = new Map<string, string[]>();
    for (const id of new Set(ids)) {
      const model = catalog.get(id);
      const provider =
        model && 'provider' in model && typeof model.provider === 'string'
          ? model.provider.trim()
          : '';
      const group =
        provider || (isInboxHttpModelId(id) ? copy.http : copy.runtime);
      if (
        term &&
        ![id, model?.label, group].some((text) =>
          text?.toLowerCase().includes(term),
        )
      )
        continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)?.push(id);
    }
    const matches = [...groups.values()].flat();
    const options = ['', ...matches];
    const active =
      highlight !== undefined && options.includes(highlight)
        ? highlight
        : term
          ? matches[0]
          : options.includes(value)
            ? value
            : '';
    const activeId =
      active === undefined ? undefined : `${listId}-${options.indexOf(active)}`;
    useEffect(() => {
      if (disabled) toggle(false);
    }, [disabled]);
    useEffect(() => {
      if (open) activeRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [active, open, query]);

    function toggle(next: boolean) {
      setOpen(next);
      setQuery('');
      setHighlight(undefined);
    }
    function select(id: string) {
      toggle(false);
      if (id !== value) onChange(id);
    }
    function display(id: string) {
      if (!id) return emptyLabel;
      const name = catalog.get(id)?.label?.trim();
      if (!name || name === id) return <bdi>{id}</bdi>;
      return (
        <span className="block min-w-0">
          <bdi className="font-medium">{name}</bdi>{' '}
          <bdi className="block text-xs font-normal text-muted-foreground">
            {id}
          </bdi>
        </span>
      );
    }
    function option(id: string) {
      return (
        <div
          key={id}
          role="option"
          aria-selected={value === id}
          ref={active === id ? activeRef : undefined}
          id={active === id ? activeId : undefined}
          className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 [overflow-wrap:anywhere] hover:bg-muted data-active:bg-accent data-active:text-accent-foreground"
          data-active={active === id ? '' : undefined}
          onMouseEnter={() => setHighlight(id)}
          onClick={() => select(id)}
        >
          {display(id)}
          {value === id && (
            <CheckIcon aria-hidden className="size-4 shrink-0" />
          )}
        </div>
      );
    }
    return (
      <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
        <span>{label}</span>
        <Popover open={open && !disabled} onOpenChange={toggle}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              ref={ref}
              disabled={disabled}
              aria-label={label}
              {...aria}
              aria-describedby={[valueId, aria['aria-describedby']]
                .filter(Boolean)
                .join(' ')}
              className="h-auto min-h-11 min-w-0 justify-between py-1 text-start whitespace-normal"
            >
              <span id={valueId} className="min-w-0">
                {value && !ids.includes(value) ? (
                  <>
                    <bdi>{value}</bdi> —{' '}
                    {t('eventInbox.schedulerSettings.unavailable')}
                  </>
                ) : (
                  display(value)
                )}
              </span>
              <ChevronDownIcon aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            aria-label={label}
            collisionPadding={8}
            className="max-h-[min(24rem,var(--radix-popover-content-available-height))] w-96 max-w-[var(--radix-popover-content-available-width)]"
            onEscapeKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              event.stopPropagation();
            }}
          >
            <Input
              className="min-h-11"
              role="combobox"
              aria-label={copy.search}
              placeholder={copy.search}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeId}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlight(undefined);
              }}
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                )
                  return;
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.shiftKey
                ) {
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (active !== undefined) select(active);
                } else if (
                  event.key === 'ArrowDown' ||
                  event.key === 'ArrowUp'
                ) {
                  event.preventDefault();
                  const index =
                    active === undefined ? -1 : options.indexOf(active);
                  const step = event.key === 'ArrowDown' ? 1 : -1;
                  setHighlight(
                    options[(index + step + options.length) % options.length],
                  );
                }
              }}
            />
            <div
              className="min-h-0 overflow-y-auto overscroll-contain"
              role="listbox"
              aria-label={label}
              id={listId}
            >
              {option('')}
              {[...groups].map(([group, entries]) => (
                <div key={group} role="group" aria-label={group}>
                  <div className="px-2 pt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    <bdi>{group}</bdi>
                  </div>
                  {entries.map(option)}
                </div>
              ))}
            </div>
            {!matches.length && (
              <p role="status" className="text-muted-foreground">
                {ids.length ? copy.none : copy.empty}
              </p>
            )}
          </PopoverContent>
        </Popover>
      </div>
    );
  },
);
