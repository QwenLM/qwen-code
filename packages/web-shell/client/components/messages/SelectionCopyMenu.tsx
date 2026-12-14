import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { CopyIcon, FileCodeIcon, LightbulbIcon, SplitIcon } from 'lucide-react';
import { Button } from '../ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import { useI18n } from '../../i18n';
import {
  writeClipboardText,
  warnClipboardWriteFailure,
} from '../../utils/clipboard';
import {
  BTW_MAX_INPUT_LENGTH,
  formatContextualSelectionQuestion,
} from '../../utils/contextualSelectionQuestion';
import { isEditableTarget } from '../../utils/dom';
import {
  getReplySelectionRange,
  getSelectedReplyContent,
} from '../../utils/selectionClipboard';

export interface SelectionCopyMenuProps {
  children: ReactNode;
  className: string;
  content: string;
  enabled: boolean;
  isStreaming?: boolean;
  onExplainSelection?: (text: string) => void;
  onExplainWithoutContext?: (text: string) => void;
  branchSelection?:
    | ((text: string) => void)
    | 'assistant.branchSelectionBusy'
    | 'assistant.branchSelectionPending'
    | 'assistant.branchSelectionNoCheckpoint'
    | 'assistant.branchSelectionUnavailable';
}

type Selected = {
  text: string;
  markdown: string;
  rect: DOMRect;
  range: Range;
  live: boolean;
};

export function SelectionCopyMenu({
  children,
  className,
  content,
  enabled,
  isStreaming = false,
  onExplainSelection,
  onExplainWithoutContext,
  branchSelection,
}: SelectionCopyMenuProps) {
  const { t } = useI18n();
  const branchReason =
    typeof branchSelection === 'string' ? branchSelection : undefined;
  const branchReasonId = useId();
  const explainReasonId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const rect = selected?.rect;
  const anchor = useMemo(
    () => ({ current: { getBoundingClientRect: () => rect ?? new DOMRect() } }),
    [rect],
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const selectedText = selected?.text.trim() ? selected.text : undefined;
  const explainQuoteTooLong =
    selectedText !== undefined &&
    onExplainSelection !== undefined &&
    formatContextualSelectionQuestion(t, selectedText).length >
      BTW_MAX_INPUT_LENGTH;
  const showActions =
    selectedText !== undefined &&
    Boolean(onExplainSelection || onExplainWithoutContext || branchSelection);

  useEffect(() => {
    setSelected((current) =>
      current?.live && isStreaming && enabled ? current : null,
    );
  }, [content, enabled, isStreaming]);
  useEffect(() => {
    // Streaming Markdown can replace the range and scroll while the user is
    // trying to click an action. Keep the captured live selection in that case.
    if (!selected) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    const close = () => setSelected(null);
    const view = document.defaultView;
    view?.addEventListener('resize', close);
    if (selected.live) {
      if (!view) return;
      const checks = new Set<number>();
      const onKeyDown = (event: KeyboardEvent) => {
        if (
          !event.shiftKey ||
          !event.key.startsWith('Arrow') ||
          event.isComposing ||
          event.defaultPrevented ||
          event.composedPath().some(isEditableTarget)
        ) {
          return;
        }
        const range = getReplySelectionRange(body, { allowCollapsed: true });
        if (!range) return;
        const { startContainer, startOffset, endContainer, endOffset } = range;
        const startValue = startContainer.nodeValue;
        const endValue = endContainer.nodeValue;
        // Wait for the native key action, but ignore streaming rewrites of the endpoints.
        const check = view.setTimeout(() => {
          checks.delete(check);
          if (
            event.defaultPrevented ||
            !body.contains(startContainer) ||
            !body.contains(endContainer) ||
            startContainer.nodeValue !== startValue ||
            endContainer.nodeValue !== endValue
          ) {
            return;
          }
          const root = body.getRootNode() as Document | ShadowRoot;
          const nativeSelection =
            (root as Document).getSelection?.() ?? document.getSelection();
          if (nativeSelection?.rangeCount !== 1) return;
          const next = getReplySelectionRange(body, { allowCollapsed: true });
          if (
            !next ||
            next.startContainer !== startContainer ||
            next.startOffset !== startOffset ||
            next.endContainer !== endContainer ||
            next.endOffset !== endOffset
          ) {
            setSelected((current) => (current === selected ? null : current));
          }
        }, 0);
        checks.add(check);
      };
      document.addEventListener('keydown', onKeyDown, true);
      return () => {
        for (const check of checks) view.clearTimeout(check);
        document.removeEventListener('keydown', onKeyDown, true);
        view.removeEventListener('resize', close);
      };
    }
    const onSelectionChange = () => {
      const menu = menuRef.current;
      const root = menu?.getRootNode() as Document | ShadowRoot | undefined;
      if (menu?.contains(root?.activeElement ?? null)) return;
      const range = getReplySelectionRange(body);
      if (
        !range ||
        range.compareBoundaryPoints(Range.START_TO_START, selected.range) !==
          0 ||
        range.compareBoundaryPoints(Range.END_TO_END, selected.range) !== 0
      )
        close();
    };
    const rect = body.getBoundingClientRect();
    const observer = new ResizeObserver(() => {
      const next = body.getBoundingClientRect();
      if (next.width !== rect.width || next.height !== rect.height) close();
    });
    observer.observe(body);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', close, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', close, true);
      document.defaultView?.removeEventListener('resize', close);
    };
  }, [selected]);

  const showSelection = useCallback(() => {
    const body = bodyRef.current;
    const range = body ? getReplySelectionRange(body) : null;
    const value = range && body ? getSelectedReplyContent(body, range) : null;
    setSelected(
      range && value
        ? {
            ...value,
            live: isStreamingRef.current,
            range: range.cloneRange(),
            rect: range.getBoundingClientRect(),
          }
        : null,
    );
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    let gesture: 'reply' | 'control' | undefined;
    const onPointerDown = (event: PointerEvent) => {
      gesture = undefined;
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      const path = event.composedPath();
      const menu = menuRef.current;
      if (menu) {
        if (path.includes(menu)) return;
        setSelected((current) => (current?.live ? null : current));
      }
      const selectingControl = path.some(
        (node) =>
          node instanceof Element &&
          (node.hasAttribute('data-selection-copy-table') ||
            node.hasAttribute('data-selection-copy-gesture')),
      );
      if (selectingControl) gesture = 'control';
      else if (path.includes(body)) gesture = 'reply';
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      const current = gesture;
      gesture = undefined;
      const path = event.composedPath();
      const menu = menuRef.current;
      if (menu && path.includes(menu)) return;
      if (current === 'control') {
        setSelected(null);
        return;
      }
      if (current === 'reply' || path.includes(body)) showSelection();
    };
    const cancel = () => {
      gesture = undefined;
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', cancel, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', cancel, true);
    };
  }, [enabled, showSelection]);
  const copy = (value: string, button: HTMLButtonElement) => {
    let previousFocus = button.ownerDocument.activeElement;
    while (previousFocus?.shadowRoot?.activeElement)
      previousFocus = previousFocus.shadowRoot.activeElement;
    button.focus({ preventScroll: true });
    void writeClipboardText(value)
      .then(() => {
        setSelected((current) => (current === selected ? null : current));
        if (
          previousFocus instanceof HTMLElement &&
          !menuRef.current?.contains(previousFocus)
        )
          previousFocus.focus({ preventScroll: true });
      })
      .catch((error: unknown) => {
        const body = bodyRef.current;
        if (
          body &&
          menuRef.current &&
          selected &&
          body.contains(selected.range.commonAncestorContainer)
        ) {
          const root = body.getRootNode() as Document | ShadowRoot;
          const selection =
            (root as Document).getSelection?.() ??
            body.ownerDocument.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(selected.range);
        }
        warnClipboardWriteFailure(error);
      });
  };

  const runAction = (action: (text: string) => void, text: string) => {
    setSelected(null);
    action(text);
  };

  return (
    <div ref={bodyRef} className={className}>
      {children}
      <Popover
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <PopoverAnchor virtualRef={anchor} />
        {selected && (
          <PopoverContent
            ref={menuRef}
            className="w-auto gap-0.5 p-1"
            side="top"
            data-keyboard-scope="reply-selection"
            aria-label={t(
              showActions
                ? 'assistant.selectionActions'
                : 'assistant.selectionCopy',
            )}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onPointerDown={(event) => {
              if (event.pointerType === 'mouse') event.preventDefault();
            }}
          >
            {selectedText !== undefined && onExplainSelection && (
              <>
                <Button
                  variant="ghost"
                  className="justify-start font-normal"
                  disabled={explainQuoteTooLong}
                  aria-describedby={
                    explainQuoteTooLong ? explainReasonId : undefined
                  }
                  onClick={() => runAction(onExplainSelection, selectedText)}
                >
                  <LightbulbIcon strokeWidth={1.5} />
                  {t('assistant.explainSelection')}
                </Button>
                {explainQuoteTooLong && (
                  <p
                    id={explainReasonId}
                    className="max-w-56 px-3 pb-1 text-xs text-muted-foreground"
                  >
                    {t('assistant.explainSelectionQuoteTooLong')}
                  </p>
                )}
              </>
            )}
            {selectedText !== undefined && onExplainWithoutContext && (
              <Button
                variant="ghost"
                className="justify-start font-normal"
                onClick={() => runAction(onExplainWithoutContext, selectedText)}
              >
                <LightbulbIcon strokeWidth={1.5} />
                {t('assistant.explainWithoutContext')}
              </Button>
            )}
            {selectedText !== undefined && branchSelection && (
              <>
                <Button
                  variant="ghost"
                  className="justify-start font-normal"
                  disabled={!!branchReason}
                  aria-describedby={branchReason ? branchReasonId : undefined}
                  onClick={
                    typeof branchSelection === 'function'
                      ? () => runAction(branchSelection, selectedText)
                      : undefined
                  }
                >
                  <SplitIcon strokeWidth={1.5} />
                  {t('assistant.branchSelection')}
                </Button>
                {branchReason && (
                  <p
                    id={branchReasonId}
                    className="max-w-56 px-3 pb-1 text-xs text-muted-foreground"
                  >
                    {t(branchReason)}
                  </p>
                )}
              </>
            )}
            <Button
              variant="ghost"
              className="justify-start font-normal"
              disabled={selectedText === undefined}
              onClick={(event) => copy(selected.text, event.currentTarget)}
            >
              <CopyIcon strokeWidth={1.5} />
              {t('assistant.copyPlainText')}
            </Button>
            <Button
              variant="ghost"
              className="justify-start font-normal"
              onClick={(event) => copy(selected.markdown, event.currentTarget)}
            >
              <FileCodeIcon strokeWidth={1.5} />
              {t('assistant.copyMarkdown')}
            </Button>
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
