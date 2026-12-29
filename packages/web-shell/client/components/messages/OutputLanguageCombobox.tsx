import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Input } from '../ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';

export interface OutputLanguageComboboxProps {
  name: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string | number; label: string }>;
  disabled: boolean;
  placeholder: string;
  onCommit: (value: string) => unknown;
}

export function OutputLanguageCombobox({
  name,
  label,
  value,
  options,
  disabled,
  placeholder,
  onCommit,
}: OutputLanguageComboboxProps) {
  const { t } = useI18n();
  const currentValue = value;
  const [draft, setDraft] = useState(currentValue);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // Enter takes the highlighted row only after the user moved through the
  // list; otherwise it keeps the exact typed text.
  const [navigated, setNavigated] = useState(false);
  const [pending, setPending] = useState(false);
  const lastCommittedRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  // Touch taps (especially iOS Safari) can blur the input before the option's
  // click fires. Guard the in-progress pointer interaction inside the portaled
  // listbox so blur does not close the popover and swallow the tap.
  const selectingRef = useRef(false);
  const selectingCleanupRef = useRef<(() => void) | null>(null);
  const listId = `${name}-options`;

  const clearSelectingGuard = useCallback(() => {
    selectingCleanupRef.current?.();
    selectingCleanupRef.current = null;
    selectingRef.current = false;
  }, []);

  useEffect(() => clearSelectingGuard, [clearSelectingGuard]);

  const markSelecting = useCallback(() => {
    clearSelectingGuard();
    selectingRef.current = true;
    let releaseTimer: number | undefined;
    const release = () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      // Wait one macrotask so the option click following pointerup still sees
      // the guard if a late blur arrives right before click.
      releaseTimer = window.setTimeout(() => {
        selectingRef.current = false;
        selectingCleanupRef.current = null;
      }, 0);
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    selectingCleanupRef.current = () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
    };
  }, [clearSelectingGuard]);

  useEffect(() => {
    setDraft(currentValue);
    setNavigated(false);
    setActiveIndex(0);
    lastCommittedRef.current = null;
  }, [currentValue]);

  // One shared option list: the listbox and the Enter/blur resolver build on the
  // same memo, so the option set and labels cannot drift. Each consumer folds
  // its own query — includes() in the listbox, === / startsWith() in the resolver.
  const allItems = useMemo(
    () => [
      { value: '', label: placeholder },
      ...options.map((option) => ({
        value: String(option.value),
        label: option.label,
      })),
    ],
    [options, placeholder],
  );

  const items = useMemo(() => {
    const query = draft.trim().toLowerCase();
    // Opening on the saved value shows every suggestion; only an edited draft
    // narrows the list.
    if (!query || query === currentValue.trim().toLowerCase()) return allItems;
    const matches = allItems.filter(
      (item) =>
        item.value.toLowerCase().includes(query) ||
        item.label.toLowerCase().includes(query),
    );
    if (matches.length > 0) return matches;
    // The setting accepts any language name, so an unmatched draft stays
    // selectable as free-form input.
    return [
      {
        value: draft.trim(),
        label: t('settings.option.general.outputLanguage.useCustom', {
          value: draft.trim(),
        }),
      },
    ];
  }, [allItems, currentValue, draft, t]);

  const commit = (next: string) => {
    clearSelectingGuard();
    if (pending) return;
    const trimmed = next.trim();
    setOpen(false);
    setNavigated(false);
    setActiveIndex(0);
    if (
      trimmed === currentValue.trim() ||
      trimmed === lastCommittedRef.current
    ) {
      setDraft(currentValue);
      return;
    }
    lastCommittedRef.current = trimmed;
    // Show the value being saved so a later blur cannot resubmit the query.
    setDraft(trimmed);
    setPending(true);
    const settle = (applied: unknown) => {
      setPending(false);
      if (applied === false) {
        lastCommittedRef.current = null;
        setDraft(currentValue);
      }
    };
    const result = onCommit(trimmed);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      void (result as Promise<unknown>).then(settle, () => settle(false));
    } else {
      settle(result);
    }
  };

  // Enter keeps the exact typed text (or the saved value) unless the user
  // explicitly moved through the list; only an exact or unique-prefix match
  // resolves to a suggestion.
  const commitDraft = () => {
    const trimmed = draft.trim();
    if (trimmed === currentValue.trim()) {
      setDraft(currentValue);
      setOpen(false);
      return;
    }
    const lower = trimmed.toLowerCase();
    const exact = allItems.find(
      (item) =>
        item.value.toLowerCase() === lower ||
        item.label.toLowerCase() === lower,
    );
    if (exact) {
      commit(exact.value);
      return;
    }
    const prefixMatches = trimmed
      ? allItems.filter(
          (item) =>
            item.value.toLowerCase().startsWith(lower) ||
            item.label.toLowerCase().startsWith(lower),
        )
      : [];
    commit(prefixMatches.length === 1 ? prefixMatches[0].value : trimmed);
  };

  const popoverOpen = open && !disabled;

  return (
    <Popover
      open={popoverOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setOpen(false);
      }}
    >
      <PopoverAnchor asChild>
        <Input
          ref={inputRef}
          role="combobox"
          name={name}
          autoComplete="off"
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={popoverOpen}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            popoverOpen && items[activeIndex]
              ? `${listId}-${activeIndex}`
              : undefined
          }
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          className="w-[min(200px,50vw)] max-md:w-full"
          onClick={() => {
            if (!open && !disabled) setOpen(true);
          }}
          onChange={(event) => {
            setDraft(event.target.value);
            setActiveIndex(0);
            setNavigated(false);
            setOpen(true);
          }}
          onFocus={() => {
            // A new interaction starts un-navigated, so Enter keeps the saved
            // value instead of reusing the previous round's highlight.
            setNavigated(false);
            setActiveIndex(0);
            setOpen(true);
          }}
          onBlur={(event) => {
            if (
              selectingRef.current ||
              (event.relatedTarget instanceof Node &&
                listboxRef.current?.contains(event.relatedTarget))
            ) {
              return;
            }
            commitDraft();
          }}
          onKeyDown={(event) => {
            // An IME candidate-confirm Enter (and Escape that cancels composing)
            // must not commit or discard the half-composed draft. This field
            // takes free-form language names, so CJK composing is a primary path.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setOpen(true);
              setNavigated(true);
              setActiveIndex((index) => Math.min(index + 1, items.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setNavigated(true);
              setActiveIndex((index) => Math.max(index - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const picked = open && navigated ? items[activeIndex] : undefined;
              if (picked) commit(picked.value);
              else commitDraft();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setOpen(false);
              setNavigated(false);
              // Escape does not blur, so onFocus will not reset the highlight:
              // clear it here or the next ArrowDown resumes past the first row.
              setActiveIndex(0);
              setDraft(currentValue);
            }
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={4}
        collisionPadding={8}
        // Recompute position on every frame while open so filtering a long list
        // down to a few options on WebKit/iOS never leaves a flipped top popover
        // detached above the input.
        updatePositionStrategy="always"
        className="w-[min(240px,80vw)] p-1"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          // Escape reaches the popover through Radix's document-level listener as
          // a native event, bypassing the input guard above. While composing, keep
          // the popover open and the draft intact so the IME can cancel its own
          // candidate instead.
          if (event.isComposing || event.keyCode === 229) {
            event.preventDefault();
            return;
          }
          event.preventDefault();
          setOpen(false);
          setNavigated(false);
          setActiveIndex(0);
          setDraft(currentValue);
        }}
        onInteractOutside={(event) => {
          if (inputRef.current?.contains(event.target as Node)) {
            event.preventDefault();
            return;
          }
          if (document.activeElement !== inputRef.current) {
            commitDraft();
          }
        }}
      >
        <div
          ref={listboxRef}
          role="listbox"
          id={listId}
          className="max-h-[min(16rem,calc(var(--radix-popover-content-available-height,16rem)-0.5rem))] overflow-y-auto"
          // Keep focus in the input on desktop mouse presses so clicking an
          // option does not blur and commit the typed draft first.
          onMouseDown={(event) => event.preventDefault()}
          onPointerDown={markSelecting}
        >
          {items.map((item, index) => (
            <div
              key={item.value || 'auto'}
              id={`${listId}-${index}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              className={`flex w-full cursor-pointer items-center rounded-sm px-2 py-1.5 text-start text-sm max-md:min-h-11 max-md:px-2.5 max-md:py-2 ${
                index === activeIndex
                  ? 'bg-accent text-accent-foreground'
                  : 'hover:bg-accent/60'
              }`}
              onMouseEnter={() => {
                setActiveIndex(index);
                setNavigated(true);
              }}
              onClick={() => commit(item.value)}
            >
              <span className="truncate">{item.label}</span>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
