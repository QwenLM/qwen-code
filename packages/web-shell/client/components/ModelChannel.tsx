/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { PencilIcon, CheckIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  channelAliasFor,
  channelHealth,
  subscribeChannels,
  validChannelKey,
  writeChannelAlias,
} from '../utils/model-channel';
import {
  setFocusedChannelAliasInput,
  unsetFocusedChannelAliasInput,
} from './model-picker-alias';
import { Button } from './ui/button';
import { Input } from './ui/input';

export function ModelChannel({
  channelKey,
  label,
}: {
  channelKey: string;
  label: string;
}) {
  const { t } = useI18n();
  const [, refresh] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    const unsubscribe = subscribeChannels(refresh);
    const timer = setInterval(refresh, 60000);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, []);
  const key = validChannelKey(channelKey);
  if (!key) {
    return (
      <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
        {label}
      </span>
    );
  }
  const { count, rate, ms } = channelHealth(key);
  const alias = channelAliasFor(key);
  return (
    <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
      <span className="block">
        {label}{' '}
        <bdi className="font-mono text-xs text-muted-foreground">
          #{key.slice(0, 8)}
        </bdi>
      </span>
      {alias && <bdi className="block font-medium">{alias}</bdi>}
      <span className="block text-xs text-muted-foreground tabular-nums">
        {rate === undefined
          ? t('model.samples')
          : `${t('model.success')} ${rate}%`}{' '}
        ({count}){ms !== undefined && ` · ${t('model.ttft', { ms })}`}
      </span>
    </span>
  );
}

export function ChannelAlias({
  channelKey,
  children,
}: {
  channelKey: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string>();
  const draftRef = useRef<string | undefined>(undefined);
  const skipSaveRef = useRef(true);
  const containerRef = useRef<HTMLDivElement>(null);
  const focusedInputRef = useRef<Element | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditingRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const pointerGestureRef = useRef(false);
  const pendingCommitRef = useRef(false);
  const flushCommitRef = useRef<() => void>(() => {});
  const scheduleSafetyRef = useRef<() => void>(() => {});
  const key = validChannelKey(channelKey);
  const editing = draft !== undefined;
  useEffect(() => {
    if (draft === undefined && wasEditingRef.current) {
      wasEditingRef.current = false;
      const restore = restoreFocusRef.current;
      restoreFocusRef.current = false;
      if (restore) editButtonRef.current?.focus();
    }
  }, [draft]);
  useEffect(() => {
    if (!editing) return;
    pointerGestureRef.current = false;
    pendingCommitRef.current = false;
    let timer: number | undefined;
    const clearTimer = () => {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
    };
    const scheduleFallback = (delay: number) => {
      clearTimer();
      timer = window.setTimeout(() => {
        pointerGestureRef.current = false;
        timer = undefined;
        flushCommitRef.current();
      }, delay);
    };
    const onPointerDown = () => {
      clearTimer();
      pointerGestureRef.current = true;
      if (pendingCommitRef.current) scheduleFallback(3000);
    };
    const onPointerUp = () => {
      pointerGestureRef.current = true;
      scheduleFallback(1000);
    };
    const onPointerCancel = () => scheduleFallback(0);
    const onClick = () => {
      pointerGestureRef.current = false;
      scheduleFallback(0);
    };
    scheduleSafetyRef.current = () => {
      if (timer === undefined) scheduleFallback(3000);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', onPointerCancel, true);
    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', onPointerCancel, true);
      document.removeEventListener('click', onClick, true);
      clearTimer();
      scheduleSafetyRef.current = () => {};
    };
  }, [editing]);
  useEffect(
    () => () => {
      if (skipSaveRef.current || draftRef.current === undefined || !key) {
        return;
      }
      writeChannelAlias(key, draftRef.current.trim() || undefined);
    },
    [key],
  );
  useEffect(() => {
    if (editing || !focusedInputRef.current) return;
    unsetFocusedChannelAliasInput(focusedInputRef.current);
    focusedInputRef.current = null;
  }, [editing]);
  useEffect(
    () => () => {
      if (focusedInputRef.current) {
        unsetFocusedChannelAliasInput(focusedInputRef.current);
        focusedInputRef.current = null;
      }
    },
    [],
  );
  if (!key) return <>{children}</>;
  const validKey: string = key;
  const label = `${t('model.alias')} #${validKey.slice(0, 8)}`;
  function startEdit() {
    skipSaveRef.current = false;
    wasEditingRef.current = true;
    restoreFocusRef.current = false;
    const alias = channelAliasFor(validKey);
    draftRef.current = alias;
    setDraft(alias);
  }
  function persist(): boolean {
    if (skipSaveRef.current) return false;
    const value = (draftRef.current ?? '').trim();
    if (!writeChannelAlias(validKey, value || undefined)) return false;
    skipSaveRef.current = true;
    draftRef.current = undefined;
    return true;
  }
  function save() {
    if (persist()) setDraft(undefined);
  }
  flushCommitRef.current = () => {
    if (!pendingCommitRef.current) return;
    pendingCommitRef.current = false;
    if (persist()) setDraft(undefined);
  };
  return (
    <div ref={containerRef} className="flex min-w-0 shrink-0 items-center">
      {draft === undefined ? (
        <>
          <div className="min-w-0 flex-1">{children}</div>
          <Button
            key="edit"
            ref={editButtonRef}
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 text-muted-foreground"
            data-channel-alias
            aria-label={label}
            title={label}
            onClick={startEdit}
          >
            <PencilIcon />
          </Button>
        </>
      ) : (
        <>
          <Input
            autoFocus
            className="h-11 min-h-11 text-base md:text-base"
            data-channel-input
            aria-label={label}
            placeholder={label}
            maxLength={32}
            value={draft}
            onChange={(event) => {
              draftRef.current = event.target.value;
              setDraft(event.target.value);
            }}
            onFocus={(event) => {
              pendingCommitRef.current = false;
              focusedInputRef.current = event.currentTarget;
              setFocusedChannelAliasInput(event.currentTarget);
            }}
            onBlur={(event) => {
              focusedInputRef.current = null;
              unsetFocusedChannelAliasInput(event.currentTarget);
              if (skipSaveRef.current) return;
              const target = event.relatedTarget;
              const toSaveButton =
                target instanceof Element &&
                containerRef.current?.contains(target) === true &&
                target.closest('[data-channel-alias-save]') !== null;
              restoreFocusRef.current = toSaveButton;
              if (toSaveButton || !pointerGestureRef.current) {
                save();
                return;
              }
              pendingCommitRef.current = true;
              scheduleSafetyRef.current();
            }}
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                event.stopPropagation();
                return;
              }
              if (event.key === 'Tab') return;
              event.stopPropagation();
              if (event.key === 'Enter') {
                event.preventDefault();
                restoreFocusRef.current = true;
                save();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                restoreFocusRef.current = true;
                skipSaveRef.current = true;
                draftRef.current = undefined;
                setDraft(undefined);
              }
            }}
          />
          <Button
            key="save"
            type="button"
            variant="ghost"
            className="size-11"
            size="icon"
            data-channel-alias-save
            aria-label={t('common.save')}
            onFocus={(event) => {
              focusedInputRef.current = event.currentTarget;
              setFocusedChannelAliasInput(event.currentTarget);
            }}
            onBlur={(event) => {
              focusedInputRef.current = null;
              unsetFocusedChannelAliasInput(event.currentTarget);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              restoreFocusRef.current = true;
              skipSaveRef.current = true;
              draftRef.current = undefined;
              setDraft(undefined);
            }}
            onClick={save}
          >
            <CheckIcon />
          </Button>
        </>
      )}
    </div>
  );
}
