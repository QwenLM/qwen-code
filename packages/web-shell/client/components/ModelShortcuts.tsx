import { Clock3, Star } from 'lucide-react';
import { Fragment, useEffect, useReducer, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import {
  channelAliasFor,
  subscribeChannelAliases,
  validChannelKey,
} from '../utils/model-channel';
import type { ModelShortcutItem } from './model-shortcuts';
import { Button } from './ui/button';
import styles from './ChatEditor.module.css';

export function ModelShortcutRow({
  item,
  previous,
  children,
  mobile,
}: {
  item: ModelShortcutItem;
  previous?: ModelShortcutItem;
  children: ReactNode;
  mobile: boolean;
}) {
  const { t } = useI18n();
  if (!item.section) return children;
  const pinned = item.section === 'model.favorites';
  const name = item.accessibleName ?? item.label;
  const label = `${t(pinned ? 'model.unpin' : 'model.pin')}: ${name}`;
  return (
    <>
      {previous?.section !== item.section && (
        <div className={styles.modelSectionTitle}>{t(item.section)}</div>
      )}
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center">
        {children}
        {item.toggleFavorite && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={mobile ? 'size-11' : 'text-muted-foreground'}
            data-model-favorite=""
            title={label}
            aria-label={label}
            aria-pressed={pinned}
            onClick={item.toggleFavorite}
          >
            <Star aria-hidden="true" fill={pinned ? 'currentColor' : 'none'} />
          </Button>
        )}
      </div>
    </>
  );
}

export function ModelShortcutRows<T extends ModelShortcutItem>({
  items,
  recentChoices,
  pickerContext,
  renderItem,
}: {
  items: readonly T[];
  recentChoices?: ReactNode;
  pickerContext?: boolean;
  renderItem: (item: T, previous?: T) => ReactNode;
}) {
  const { t } = useI18n();
  const rows: ReactNode[] = [];
  let presetsRendered = false;
  let modelTitleShown = false;
  items.forEach((item, index) => {
    if (
      recentChoices &&
      !presetsRendered &&
      item.section !== 'model.favorites'
    ) {
      rows.push(
        <Fragment key="recent-presets">
          <div className={styles.modelSectionTitle}>{t('model.recent')}</div>
          {recentChoices}
        </Fragment>,
      );
      presetsRendered = true;
    }
    if (pickerContext && !item.section && !modelTitleShown) {
      rows.push(
        <div key="model-section-title" className={styles.modelSectionTitle}>
          {t('model.section')}
        </div>,
      );
      modelTitleShown = true;
    }
    const previous =
      recentChoices && item.section === 'model.recent'
        ? item
        : items[index - 1];
    rows.push(renderItem(item, previous));
  });
  if (recentChoices && !presetsRendered) {
    rows.push(
      <Fragment key="recent-presets">
        <div className={styles.modelSectionTitle}>{t('model.recent')}</div>
        {recentChoices}
      </Fragment>,
    );
  }
  return <>{rows}</>;
}

export function ModelShortcuts({
  items,
  activeId,
  disabled,
  onSelect,
}: {
  items: ModelShortcutItem[];
  activeId: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const [, refresh] = useReducer((n) => n + 1, 0);
  useEffect(() => subscribeChannelAliases(refresh), []);
  if (!items.length) return null;
  const channelTag = (channelKey: string | undefined) => {
    const key = validChannelKey(channelKey);
    if (!key) return '';
    const alias = channelAliasFor(key);
    return alias ? `${alias} #${key.slice(0, 8)}` : `#${key.slice(0, 8)}`;
  };
  return (
    <div
      className="flex min-w-0 gap-1 px-2 py-1"
      role="group"
      aria-label={t('model.shortcuts')}
      data-model-shortcuts=""
    >
      {items.map((item) => {
        const pinned = item.section === 'model.favorites';
        const active = item.id === activeId;
        const tag = channelTag(item.channelKey);
        const name = `${item.accessibleName ?? item.label}${tag ? ` ${tag}` : ''}`;
        return (
          <Button
            key={item.id}
            type="button"
            variant={active ? 'secondary' : 'ghost'}
            size="sm"
            className="min-w-0 shrink max-w-[25%] overflow-hidden"
            aria-label={name}
            aria-pressed={active}
            disabled={disabled}
            title={name}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(item.id)}
          >
            {pinned ? (
              <Star aria-hidden="true" fill="currentColor" />
            ) : (
              <Clock3 aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{item.label}</span>
            {tag && (
              <bdi
                className="min-w-0 max-w-[45%] shrink truncate font-mono text-[10px] text-muted-foreground"
                data-model-channel-tag=""
              >
                {tag}
              </bdi>
            )}
          </Button>
        );
      })}
    </div>
  );
}
