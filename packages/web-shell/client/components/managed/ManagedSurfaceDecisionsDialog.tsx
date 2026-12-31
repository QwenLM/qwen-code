import { useEffect, useId, type RefObject } from 'react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { useFilterInput } from '../../hooks/useFilterInput';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import {
  MANAGED_SURFACE_CATEGORY_LABELS,
  MANAGED_SURFACE_DECISIONS,
  type ManagedSurfaceCategory,
} from './managed-surface-decisions';

const CATEGORIES: readonly ManagedSurfaceCategory[] = [
  'configuration',
  'knowledge',
  'conversation',
  'files',
  'runtime',
];

const TEXT = {
  title: [
    'Managed capabilities',
    'Managed 功能说明',
    'Managed 功能說明',
    'Возможности Managed',
  ],
  description: [
    'Daemon surfaces that differ in Managed, with their current owner. Tracked makes a gap visible; it does not mean permanent exclusion.',
    '此处列出 Managed 与 daemon 的界面差异及当前归属。「已跟踪」表示缺口可见，不表示永久排除。',
    '此處列出 Managed 與 daemon 的介面差異及目前歸屬。「已追蹤」表示缺口可見，不表示永久排除。',
    'Различия интерфейсов daemon и Managed с текущим владельцем. «Отслеживается» показывает пробел, а не окончательное исключение.',
  ],
  search: ['Search surfaces', '搜索界面', '搜尋介面', 'Поиск интерфейсов'],
  empty: [
    'No surfaces match this search.',
    '没有符合搜索条件的界面。',
    '沒有符合搜尋條件的介面。',
    'Интерфейсы по этому запросу не найдены.',
  ],
  tracked: ['Tracked', '已跟踪', '已追蹤', 'Отслеживается'],
  trackedIn: ['Tracked in', '跟踪于', '追蹤於', 'Отслеживается в'],
} as const;

function localized(
  value: readonly [string, ...string[]],
  language: WebShellLanguage,
): string {
  const index = ['en', 'zh-CN', 'zh-TW', 'ru'].indexOf(language);
  return value[index] ?? value[0];
}

export function managedSurfaceDecisionsTitle(
  language: WebShellLanguage,
): string {
  return localized(TEXT.title, language);
}

function ManagedSurfaceDecisionsContent() {
  const { language } = useI18n();
  const id = useId();
  useEffect(() => {
    // Radix dismisses on document capture and prevents the native IME
    // cancellation. Mask that listener only, then restore the key for the input.
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, []);
  const openExternalLink = useExternalLinkOpener();
  const { filterValue: query, inputProps } = useFilterInput();
  const text = (value: readonly [string, ...string[]]) =>
    localized(value, language);
  const normalized = query.trim().toLowerCase();
  const visible = MANAGED_SURFACE_DECISIONS.filter((surface) =>
    [
      ...surface.label,
      ...surface.reason,
      ...MANAGED_SURFACE_CATEGORY_LABELS[surface.category],
      ...TEXT.tracked,
      ...TEXT.trackedIn,
      String(surface.issue),
      `#${surface.issue}`,
    ]
      .join(' ')
      .toLowerCase()
      .includes(normalized),
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>{text(TEXT.title)}</DialogTitle>
        <DialogDescription>{text(TEXT.description)}</DialogDescription>
      </DialogHeader>
      <Input
        {...inputProps}
        type="search"
        placeholder={text(TEXT.search)}
        aria-label={text(TEXT.search)}
      />
      {CATEGORIES.map((category) => {
        const surfaces = visible.filter(
          (surface) => surface.category === category,
        );
        if (surfaces.length === 0) return null;
        return (
          <section
            key={category}
            aria-labelledby={`${id}-${category}`}
            className="space-y-3"
          >
            <h3 id={`${id}-${category}`} className="text-sm font-medium">
              {text(MANAGED_SURFACE_CATEGORY_LABELS[category])}
            </h3>
            <ul className="space-y-3">
              {surfaces.map((surface) => (
                <li
                  key={surface.id}
                  data-managed-surface={surface.id}
                  className="space-y-2 rounded-lg border p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-medium">
                      {text(surface.label)}
                    </h4>
                    <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                      {text(TEXT.tracked)}
                    </span>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {text(surface.reason)}
                  </p>
                  <a
                    className="inline-flex text-xs underline underline-offset-3 hover:text-foreground"
                    href={`https://github.com/QwenLM/qwen-code/issues/${surface.issue}`}
                    onClick={(event) =>
                      openExternalLink(
                        event,
                        `https://github.com/QwenLM/qwen-code/issues/${surface.issue}`,
                      )
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    {text(TEXT.trackedIn)} #{surface.issue}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {visible.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          {text(TEXT.empty)}
        </p>
      )}
    </>
  );
}

export interface ManagedSurfaceDecisionsDialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** When false, renders only the controlled dialog without a built-in button trigger. */
  showTrigger?: boolean;
  /** Focus target to restore when closed after being opened from a menu or external button. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function ManagedSurfaceDecisionsDialog({
  open,
  onOpenChange,
  showTrigger = true,
  returnFocusRef,
}: ManagedSurfaceDecisionsDialogProps = {}) {
  const { language, t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {showTrigger && (
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-managed-surface-decisions-trigger
          >
            {localized(TEXT.title, language)}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        className="max-h-[calc(85vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
        data-managed-surface-decisions
        closeLabel={t('common.close')}
        onCloseAutoFocus={
          returnFocusRef
            ? (event) => {
                const target = returnFocusRef.current;
                if (!target?.isConnected) return;
                event.preventDefault();
                target.focus();
              }
            : undefined
        }
      >
        <ManagedSurfaceDecisionsContent />
      </DialogContent>
    </Dialog>
  );
}
