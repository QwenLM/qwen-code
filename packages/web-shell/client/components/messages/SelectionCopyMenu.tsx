import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CopyIcon,
  FileCodeIcon,
  MessageCirclePlusIcon,
  QuoteIcon,
} from 'lucide-react';
import { Button } from '../ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import { useI18n } from '../../i18n';
import {
  writeClipboardText,
  warnClipboardWriteFailure,
} from '../../utils/clipboard';
import { createReplyQuote, type ReplyQuote } from '../../utils/reply-quote';
import {
  extractSelectionQuoteContext,
  getReplySelectionRange,
  getSelectedReplyContent,
} from '../../utils/selectionClipboard';
import { isQuotableText } from '../../utils/quoteReference';
import { AskInSideTaskContext } from './askInSideTaskContext';
import { QuoteToComposerContext } from './quoteToComposerContext';

export interface SelectionCopyValue {
  text: string;
  markdown: string;
}

export interface SelectionCopyContext {
  range: Range;
  root: HTMLDivElement | null;
}

export interface SelectionCopyMenuProps {
  children: ReactNode;
  className: string;
  content: string;
  enabled: boolean;
  ariaLabel?: string;
  onContainerElement?: (node: HTMLDivElement | null) => void;
  renderExtra?: (
    selection: SelectionCopyValue,
    dismiss: () => void,
    context: SelectionCopyContext,
  ) => ReactNode;
  messageId?: string;
  recordId?: string;
  onQuote?: (quote: ReplyQuote) => void;
}

interface SelectedMenuState {
  text: string;
  markdown: string;
  range: Range;
  source: 'mouse' | 'touch';
  quote: ReplyQuote | null;
}

export function SelectionCopyMenu({
  children,
  className,
  content,
  enabled,
  ariaLabel,
  onContainerElement,
  renderExtra,
  messageId,
  recordId,
  onQuote,
}: SelectionCopyMenuProps) {
  const { t } = useI18n();
  const quoteToComposer = useContext(QuoteToComposerContext);
  const askInSideTask = useContext(AskInSideTaskContext);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const setBodyRef = useCallback(
    (node: HTMLDivElement | null) => {
      bodyRef.current = node;
      onContainerElement?.(node);
    },
    [onContainerElement],
  );
  const [selected, setSelected] = useState<SelectedMenuState | null>(null);
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect() });
  const menuRef = useRef<HTMLDivElement>(null);
  const interactingWithMenuRef = useRef(false);
  const touchSelectingRef = useRef(false);
  const dismiss = useCallback(() => setSelected(null), []);
  const canQuote = Boolean(enabled && messageId && onQuote);

  useEffect(() => setSelected(null), [content, enabled]);

  const showSelection = useCallback(
    (source: 'mouse' | 'touch') => {
      const body = bodyRef.current;
      const range = enabled && body ? getReplySelectionRange(body) : null;
      const value = range && body ? getSelectedReplyContent(body, range) : null;
      if (!range || !value) {
        setSelected(null);
        return;
      }
      let quote: ReplyQuote | null = null;
      if (canQuote && messageId && body) {
        const ctx = extractSelectionQuoteContext(body, range);
        const quoteBody = value.markdown.trim() || value.text.trim();
        quote = createReplyQuote({
          messageId,
          text: quoteBody,
          matchText: ctx?.renderedText,
          prefix: ctx?.prefix,
          suffix: ctx?.suffix,
          recordId,
        });
      }
      if (source === 'touch' && !quote) {
        setSelected(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      anchor.current = { getBoundingClientRect: () => rect };
      setSelected({
        ...value,
        range: range.cloneRange(),
        source,
        quote,
      });
    },
    [canQuote, enabled, messageId, recordId],
  );

  useEffect(() => {
    if (!selected) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    const close = () => setSelected(null);
    const onMenuPointerRelease = () => {
      interactingWithMenuRef.current = false;
    };
    const onScroll = (event: Event) => {
      const menu = menuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) {
        return;
      }
      close();
    };
    const onSelectionChange = () => {
      const menu = menuRef.current;
      const root = menu?.getRootNode() as Document | ShadowRoot | undefined;
      if (
        interactingWithMenuRef.current ||
        menu?.contains(root?.activeElement ?? null)
      ) {
        return;
      }
      const range = getReplySelectionRange(body);
      if (selected.source === 'touch') {
        if (!range) {
          close();
          return;
        }
        if (
          range.compareBoundaryPoints(Range.START_TO_START, selected.range) !==
            0 ||
          range.compareBoundaryPoints(Range.END_TO_END, selected.range) !== 0
        ) {
          showSelection('touch');
        }
        return;
      }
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
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('pointerup', onMenuPointerRelease, true);
    document.addEventListener('pointercancel', onMenuPointerRelease, true);
    document.defaultView?.addEventListener('resize', close);
    return () => {
      interactingWithMenuRef.current = false;
      observer.disconnect();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('pointerup', onMenuPointerRelease, true);
      document.removeEventListener('pointercancel', onMenuPointerRelease, true);
      document.defaultView?.removeEventListener('resize', close);
    };
  }, [selected, showSelection]);

  useEffect(() => {
    if (!enabled) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    let selecting = false;
    touchSelectingRef.current = false;
    let selectingControl = false;
    const isIgnoredControl = (path: EventTarget[]) =>
      path.some(
        (node) =>
          node instanceof Element &&
          (node.hasAttribute('data-selection-copy-table') ||
            node.hasAttribute('data-selection-copy-gesture')),
      );
    const onPointerDown = (event: PointerEvent) => {
      selecting = false;
      selectingControl = false;
      if (event.pointerType === 'mouse') {
        touchSelectingRef.current = false;
        if (event.button !== 0) return;
        const path = event.composedPath();
        selectingControl = isIgnoredControl(path);
        selecting = path.includes(body) && !selectingControl;
        return;
      }
      if (
        canQuote &&
        (event.pointerType === 'touch' || event.pointerType === 'pen')
      ) {
        const path = event.composedPath();
        if (menuRef.current && path.includes(menuRef.current)) return;
        selectingControl = isIgnoredControl(path);
        touchSelectingRef.current = path.includes(body) && !selectingControl;
      }
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') {
        if (event.button !== 0) return;
        if (selectingControl) {
          selectingControl = false;
          setSelected(null);
          return;
        }
        const belongsToReply = selecting || event.composedPath().includes(body);
        selecting = false;
        if (belongsToReply) showSelection('mouse');
        return;
      }
      if (
        canQuote &&
        (event.pointerType === 'touch' || event.pointerType === 'pen')
      ) {
        const path = event.composedPath();
        if (menuRef.current && path.includes(menuRef.current)) return;
        if (selectingControl) {
          selectingControl = false;
          touchSelectingRef.current = false;
          setSelected(null);
          return;
        }
        const belongsToReply = touchSelectingRef.current || path.includes(body);
        if (belongsToReply) showSelection('touch');
      }
    };
    const onTouchSelectionChange = () => {
      if (!canQuote || !touchSelectingRef.current || selectingControl) return;
      const menu = menuRef.current;
      const root = menu?.getRootNode() as Document | ShadowRoot | undefined;
      if (menu?.contains(root?.activeElement ?? null)) return;
      showSelection('touch');
    };
    const cancel = () => {
      selecting = false;
      selectingControl = false;
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', cancel, true);
    if (canQuote) {
      document.addEventListener('selectionchange', onTouchSelectionChange);
    }
    return () => {
      touchSelectingRef.current = false;
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', cancel, true);
      if (canQuote) {
        document.removeEventListener('selectionchange', onTouchSelectionChange);
      }
    };
  }, [canQuote, enabled, showSelection]);

  const clearNativeSelection = () => {
    const body = bodyRef.current;
    if (!body) return;
    const root = body.getRootNode() as Document | ShadowRoot;
    const selection =
      (root as Document).getSelection?.() ?? body.ownerDocument.getSelection();
    selection?.removeAllRanges();
  };

  const handleQuote = () => {
    const quote = selected?.quote;
    if (!quote || !onQuote) return;
    touchSelectingRef.current = false;
    clearNativeSelection();
    setSelected(null);
    onQuote(quote);
  };

  const copy = (value: string, button: HTMLButtonElement) => {
    let previousFocus = button.ownerDocument.activeElement;
    while (previousFocus?.shadowRoot?.activeElement)
      previousFocus = previousFocus.shadowRoot.activeElement;
    button.focus({ preventScroll: true });
    void writeClipboardText(value)
      .then(() => {
        setSelected(null);
        if (
          previousFocus instanceof HTMLElement &&
          !menuRef.current?.contains(previousFocus)
        )
          previousFocus.focus({ preventScroll: true });
      })
      .catch((error: unknown) => {
        const body = bodyRef.current;
        if (body && menuRef.current && selected) {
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

  const isTouchQuoteOnly = selected?.source === 'touch';

  return (
    <div ref={setBodyRef} className={className}>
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
            side={isTouchQuoteOnly ? 'bottom' : 'top'}
            sideOffset={isTouchQuoteOnly ? 8 : 4}
            aria-label={ariaLabel ?? t('assistant.selectionCopy')}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onPointerDown={(event) => {
              interactingWithMenuRef.current = true;
              if (
                (event.pointerType === 'mouse' ||
                  event.pointerType === 'touch' ||
                  event.pointerType === 'pen') &&
                !(
                  event.target instanceof HTMLElement &&
                  event.target.closest(
                    'input, textarea, [contenteditable="true"]',
                  )
                )
              ) {
                event.preventDefault();
              }
            }}
          >
            {selected.quote && onQuote && (
              <Button
                variant="ghost"
                size={isTouchQuoteOnly ? 'sm' : undefined}
                className="justify-start font-normal"
                data-selection-quote-action=""
                onClick={handleQuote}
              >
                <QuoteIcon strokeWidth={1.5} />
                {t('replyQuote.action')}
              </Button>
            )}
            {!isTouchQuoteOnly && (
              <>
                <Button
                  variant="ghost"
                  className="justify-start font-normal"
                  disabled={!selected.text.trim()}
                  onClick={(event) => copy(selected.text, event.currentTarget)}
                >
                  <CopyIcon strokeWidth={1.5} />
                  {t('assistant.copyPlainText')}
                </Button>
                <Button
                  variant="ghost"
                  className="justify-start font-normal"
                  onClick={(event) =>
                    copy(selected.markdown, event.currentTarget)
                  }
                >
                  <FileCodeIcon strokeWidth={1.5} />
                  {t('assistant.copyMarkdown')}
                </Button>
                {renderExtra?.(
                  { text: selected.text, markdown: selected.markdown },
                  dismiss,
                  { range: selected.range, root: bodyRef.current },
                )}
                {quoteToComposer && (
                  <Button
                    variant="ghost"
                    className="justify-start font-normal"
                    disabled={!isQuotableText(selected.text)}
                    onClick={(event) => {
                      event.preventDefault();
                      quoteToComposer(selected.text);
                      setSelected(null);
                    }}
                  >
                    <QuoteIcon strokeWidth={1.5} />
                    {t('assistant.quoteToComposer')}
                  </Button>
                )}
                {askInSideTask && (
                  <Button
                    variant="ghost"
                    className="justify-start font-normal"
                    disabled={!isQuotableText(selected.text)}
                    onClick={(event) => {
                      event.preventDefault();
                      askInSideTask(selected.text);
                      setSelected(null);
                    }}
                  >
                    <MessageCirclePlusIcon strokeWidth={1.5} />
                    {t('assistant.askInSideTask')}
                  </Button>
                )}
              </>
            )}
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
