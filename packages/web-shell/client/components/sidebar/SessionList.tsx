import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
} from 'react';
import styles from './WebShellSidebar.module.css';
import workspaceStyles from './WorkspaceSection.module.css';

const ListScope = createContext<string | null>('');
// Prevent Chromium scroll anchoring from latching onto a promoted row and
// snapping the sidebar scroll container back to the top of the workspace when
// React moves preceding siblings past it.
const SESSION_LIST_STYLE: CSSProperties = { overflowAnchor: 'none' };

type Positions = Map<HTMLElement, number>;

export function sessionMoves(before: Positions, after: Positions) {
  const ranks = new Map<HTMLElement, number>();
  for (const row of before.keys()) {
    if (after.has(row)) ranks.set(row, ranks.size);
  }
  const moves = [];
  let index = 0;
  for (const [row, top] of after) {
    const rank = ranks.get(row);
    if (rank === undefined) continue;
    const change = rank - index;
    const delta = before.get(row)! - top;
    if (change && Math.abs(delta) >= 1) {
      const promoted = delta > 0 && (index === 0 || change > 1);
      moves.push({ row, delta, promoted });
    }
    index++;
  }
  return moves;
}

export const SessionList = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { scope?: string | null }
>(function SessionList({ scope, style, ...props }, forwardedRef) {
  const parent = useContext(ListScope);
  const key = scope === undefined ? parent : scope;
  const ref = useRef<HTMLDivElement>(null);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef],
  );
  const previous = useRef<Positions>(new Map());
  const cleanups = useRef<Array<() => void>>([]);
  const preference = useRef<MediaQueryList | undefined>(undefined);

  const cancelAll = () => {
    for (const cleanup of cleanups.current) cleanup();
    cleanups.current = [];
  };

  useLayoutEffect(() => {
    if (key === null || typeof ref.current?.animate !== 'function') return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    preference.current = motion;
    const reset = () => {
      cancelAll();
      previous.current.clear();
    };
    motion?.addEventListener?.('change', reset);
    return () => {
      motion?.removeEventListener?.('change', reset);
      reset();
    };
  }, [key]);

  useLayoutEffect(() => {
    const list = ref.current;
    if (
      !list ||
      key === null ||
      typeof list.animate !== 'function' ||
      preference.current?.matches
    )
      return;
    const rows = Array.from(list.children).filter(
      (node): node is HTMLElement =>
        node.classList.contains(styles.sessionRow) ||
        node.classList.contains(workspaceStyles.sessionItemReadOnly),
    );
    const before = previous.current;
    const order = before.keys();
    if (
      before.size === rows.length &&
      rows.every((row) => order.next().value === row)
    )
      return;

    cancelAll();
    const listRect = list.getBoundingClientRect();
    if (rows.length > 0 && listRect.height === 0) {
      previous.current.clear();
      return;
    }
    const origin = listRect.top;
    const after: Positions = new Map();
    for (const row of rows)
      after.set(row, row.getBoundingClientRect().top - origin);
    previous.current = after;
    for (const { row, delta, promoted } of sessionMoves(before, after)) {
      const offset = Math.sign(delta) * Math.min(Math.abs(delta), 320);
      row.dataset.sessionReorder = promoted ? 'promoted' : 'moving';
      const glide = row.animate(
        [{ transform: `translateY(${offset}px)` }, { transform: 'none' }],
        { duration: 200, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
      let active = true;
      const clear = () => {
        if (!active) return;
        active = false;
        delete row.dataset.sessionReorder;
      };
      glide.onfinish = clear;
      glide.oncancel = clear;
      cleanups.current.push(() => {
        glide.onfinish = null;
        glide.oncancel = null;
        glide.cancel();
        clear();
      });
      if (promoted && !Number(row.dataset.sessionTreeDepth)) {
        const animation = row.animate(
          [
            {
              boxShadow:
                'inset 0 0 0 999px color-mix(in srgb, var(--primary) 10%, transparent)',
            },
            { boxShadow: 'inset 0 0 0 999px transparent' },
          ],
          { duration: 700, easing: 'ease-out' },
        );
        cleanups.current.push(() => animation.cancel());
      }
    }
  });

  return (
    <ListScope.Provider value={key}>
      <div
        ref={setRef}
        style={style ? { ...SESSION_LIST_STYLE, ...style } : SESSION_LIST_STYLE}
        {...props}
      />
    </ListScope.Provider>
  );
});
