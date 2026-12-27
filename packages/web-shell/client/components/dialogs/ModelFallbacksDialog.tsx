import { useMemo, useState } from 'react';
import { ArrowDownIcon, ArrowUpIcon, SearchIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useFilterInput } from '../../hooks/useFilterInput';
import styles from './ModelFallbacksDialog.module.css';

export interface FallbackModelOption {
  /** Base model id persisted in the modelFallbacks setting. */
  baseId: string;
  label: string;
  /** Optional provider/host summary disambiguating configured routes. */
  providerHint?: string;
}

export interface ModelFallbacksDialogProps {
  models: FallbackModelOption[];
  /** Currently configured fallback base ids, in priority order. */
  current: string[];
  max: number;
  onConfirm: (baseIds: string[]) => void;
  onClose: () => void;
  loading?: boolean;
  error?: Error;
}

const FALLBACKS_FILTER_THRESHOLD = 6;

export function ModelFallbacksDialog({
  models,
  current,
  max,
  onConfirm,
  onClose,
  loading = false,
  error,
}: ModelFallbacksDialogProps) {
  const { t } = useI18n();
  // Normalize the persisted value on open — trim, drop blanks/dupes, and apply
  // max — so a hand-edited or oversized setting doesn't open as N/max and get
  // written back verbatim.
  const [selected, setSelected] = useState<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of current) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= max) break;
    }
    return out;
  });

  // Show the available models plus any already-configured fallback whose model
  // is no longer available, so the user can still see and remove it.
  const rows = useMemo<FallbackModelOption[]>(() => {
    const known = new Set(models.map((m) => m.baseId));
    const extra: FallbackModelOption[] = selected
      .filter((id) => !known.has(id))
      .map((id) => ({ baseId: id, label: id }));
    return [...models, ...extra];
  }, [models, selected]);

  const rowById = useMemo(
    () => new Map(rows.map((row) => [row.baseId, row])),
    [rows],
  );

  const showFilter = rows.length > FALLBACKS_FILTER_THRESHOLD;
  const { filterValue, inputProps } = useFilterInput();
  const normalizedQuery = showFilter ? filterValue.trim().toLowerCase() : '';
  const visibleRows = useMemo(
    () =>
      normalizedQuery
        ? rows.filter((row) =>
            [row.label, row.baseId, row.providerHint ?? '']
              .join('\n')
              .toLowerCase()
              .includes(normalizedQuery),
          )
        : rows,
    [rows, normalizedQuery],
  );

  const toggle = (baseId: string) => {
    setSelected((prev) => {
      if (prev.includes(baseId)) return prev.filter((x) => x !== baseId);
      if (prev.length >= max) return prev;
      return [...prev, baseId];
    });
  };

  const moveSelected = (index: number, delta: -1 | 1) => {
    setSelected((prev) => {
      const target = index + delta;
      if (
        index < 0 ||
        index >= prev.length ||
        target < 0 ||
        target >= prev.length
      ) {
        return prev;
      }
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      return next;
    });
  };

  return (
    // No data-keyboard-scope here: the wrapping DialogShell already provides the
    // keyboard scope + role="dialog". A second scope on this inner div becomes
    // the last [data-keyboard-scope] match in DialogShell's close cleanup, whose
    // role="dialog" lookup then fails (it's the parent <section>), dropping focus
    // when this dialog closes while another DialogShell is stacked.
    <div className={styles.body}>
      <div className={styles.hint}>
        {t('settings.models.fallbacks.hint', { max })}
      </div>
      {!loading && !error && selected.length > 0 && (
        <div className={styles.selectedSection}>
          <div className={styles.selectedHeader}>
            {t('settings.models.fallbacks.selectedOrder')}
          </div>
          <div
            className={styles.selectedList}
            role="list"
            aria-label={t('settings.models.fallbacks.selectedOrder')}
          >
            {selected.map((baseId, index) => {
              const label = rowById.get(baseId)?.label ?? baseId;
              const moveUpLabel = t('settings.models.fallbacks.moveUp', {
                model: label,
              });
              const moveDownLabel = t('settings.models.fallbacks.moveDown', {
                model: label,
              });
              const removeLabel = t('settings.models.fallbacks.remove', {
                model: label,
              });
              return (
                <div
                  key={baseId}
                  className={styles.selectedItem}
                  role="listitem"
                >
                  <span className={styles.selectedBadge}>{index + 1}</span>
                  <span className={styles.selectedLabel}>{label}</span>
                  <div className={styles.selectedControls}>
                    <button
                      type="button"
                      className={styles.reorderButton}
                      disabled={index === 0}
                      aria-label={moveUpLabel}
                      title={moveUpLabel}
                      onClick={() => moveSelected(index, -1)}
                    >
                      <ArrowUpIcon size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.reorderButton}
                      disabled={index === selected.length - 1}
                      aria-label={moveDownLabel}
                      title={moveDownLabel}
                      onClick={() => moveSelected(index, 1)}
                    >
                      <ArrowDownIcon size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.reorderButton}
                      aria-label={removeLabel}
                      title={removeLabel}
                      onClick={() => toggle(baseId)}
                    >
                      <XIcon size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {showFilter && (
        <div className={styles.searchWrap}>
          <SearchIcon
            size={14}
            className={styles.searchIcon}
            aria-hidden="true"
          />
          <input
            type="search"
            className={styles.searchInput}
            aria-label={t('settings.models.filter')}
            placeholder={t('settings.models.filter')}
            {...inputProps}
          />
        </div>
      )}
      <div
        className={styles.list}
        role="group"
        aria-label={t('settings.models.fallbacks.title')}
        aria-busy={loading || undefined}
      >
        {(error || rows.length === 0) && (
          <div className={styles.empty} {...(error ? { role: 'alert' } : {})}>
            {error
              ? error.message
              : loading
                ? t('settings.models.loading')
                : t('settings.models.fallbacks.empty')}
          </div>
        )}
        {!error && rows.length > 0 && visibleRows.length === 0 && (
          <div className={styles.empty} role="status">
            {t('settings.models.noMatches')}
          </div>
        )}
        {visibleRows.map((model) => {
          const order = selected.indexOf(model.baseId);
          const isSelected = order >= 0;
          const atLimit = selected.length >= max && !isSelected;
          return (
            <button
              key={model.baseId}
              type="button"
              aria-pressed={isSelected}
              className={`${styles.row} ${isSelected ? styles.rowSelected : ''}`}
              // aria-disabled (not the native `disabled`) so the button still
              // receives hover/focus and can surface the "limit reached" title —
              // disabled buttons fire no events, so the tooltip never shows. The
              // toggle() handler already no-ops when at the max.
              aria-disabled={atLimit || undefined}
              title={
                atLimit
                  ? t('settings.models.fallbacks.limitReached', { max })
                  : undefined
              }
              onClick={() => toggle(model.baseId)}
            >
              <span className={styles.badge}>
                {isSelected ? order + 1 : ''}
              </span>
              <span className={styles.rowText}>
                <span className={styles.label}>{model.label}</span>
                {model.providerHint ? (
                  <span className={styles.providerHint}>
                    {model.providerHint}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      <div className={styles.footer}>
        <span className={styles.count}>
          {selected.length}/{max}
        </span>
        <div className={styles.actions}>
          <button type="button" className={styles.cancel} onClick={onClose}>
            {t('settings.models.cancel')}
          </button>
          <button
            type="button"
            className={styles.confirm}
            disabled={loading || Boolean(error)}
            onClick={() => onConfirm(selected)}
          >
            {t('settings.models.fallbacks.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
