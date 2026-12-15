import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { PencilIcon, CheckIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  channelHealth,
  subscribeChannels,
  notifyChannels,
} from '../utils/model-channel';
import { Button } from './ui/button';
import { Input } from './ui/input';

function aliasKey(key: string) {
  return `qwen.modelAlias.v1.${key}`;
}
function aliasFor(key: string) {
  try {
    return localStorage.getItem(aliasKey(key))?.slice(0, 32) ?? '';
  } catch {
    return '';
  }
}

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
  const { count, rate, ms } = channelHealth(channelKey);
  const alias = aliasFor(channelKey);
  return (
    <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
      <span className="block">
        {label}{' '}
        <bdi className="font-mono text-xs text-muted-foreground">
          #{channelKey.slice(0, 8)}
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
  const label = `${t('model.alias')} #${channelKey.slice(0, 8)}`;
  function save() {
    const value = draft?.trim();
    try {
      if (value) localStorage.setItem(aliasKey(channelKey), value);
      else localStorage.removeItem(aliasKey(channelKey));
    } catch {
      return;
    }
    setDraft(undefined);
    notifyChannels();
  }
  return (
    <div className="flex min-w-0 shrink-0 items-center">
      {draft === undefined ? (
        <>
          <div className="min-w-0 flex-1">{children}</div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 text-muted-foreground"
            data-channel-alias
            aria-label={label}
            title={label}
            onClick={() => setDraft(aliasFor(channelKey))}
          >
            <PencilIcon />
          </Button>
        </>
      ) : (
        <>
          <Input
            autoFocus
            data-channel-input
            aria-label={label}
            placeholder={label}
            maxLength={32}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                save();
              }
              if (event.key === 'Escape') setDraft(undefined);
            }}
          />
          <Button
            type="button"
            variant="ghost"
            className="size-11"
            size="icon"
            aria-label={t('common.save')}
            onClick={save}
          >
            <CheckIcon />
          </Button>
        </>
      )}
    </div>
  );
}
