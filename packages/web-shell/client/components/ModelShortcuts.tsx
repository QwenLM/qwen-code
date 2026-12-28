import { Star } from 'lucide-react';
import { Fragment, useContext, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { ModelChannelsEnabledContext } from '../ModelChannelsEnabledContext';
import { channelAliasFor, validChannelKey } from '../utils/model-channel';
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
  const showModelChannels = useContext(ModelChannelsEnabledContext);
  if (!item.section) return children;
  const pinned = item.section === 'model.favorites';
  const channelKey = showModelChannels
    ? validChannelKey(item.channelKey)
    : undefined;
  const alias = channelKey ? channelAliasFor(channelKey) : '';
  const name = channelKey
    ? `${item.label} ${alias ? `${alias} ` : ''}#${channelKey.slice(0, 8)}`
    : (item.accessibleName ?? item.label);
  const label = `${t(pinned ? 'model.unpin' : 'model.pin')}: ${name}`;
  return (
    <>
      {!item.flat && previous?.section !== item.section && (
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
