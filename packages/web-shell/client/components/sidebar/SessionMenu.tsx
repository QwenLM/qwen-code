import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { DropdownMenu, DropdownMenuContent } from '../ui/dropdown-menu';

export const SESSION_MENU_PORTAL_STYLE: CSSProperties = {
  zIndex: 'calc(var(--web-shell-popover-z-index, 1000) + 1)',
};

export interface SessionMenuRowAnchor {
  open: () => number | null;
  release: (token: number | null) => void;
}

const SessionMenuAnchorContext = createContext<(() => void) | null>(null);

export function SessionMenu({
  onOpenChange,
  rowAnchor,
  children,
}: {
  onOpenChange: (open: boolean) => void;
  rowAnchor?: SessionMenuRowAnchor;
  children: ReactNode;
}) {
  const openRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const rowAnchorRef = useRef(rowAnchor);
  rowAnchorRef.current = rowAnchor;
  const tokenRef = useRef<number | null>(null);
  const currentToken = tokenRef.current;
  const releaseContentToken = useCallback(() => {
    if (currentToken === null) return;
    if (tokenRef.current === currentToken) tokenRef.current = null;
    rowAnchorRef.current?.release(currentToken);
  }, [currentToken]);
  useEffect(
    () => () => {
      // Radix emits no onOpenChange(false) when an open menu unmounts (its
      // row removed by a poll or preview slice); without the close signal the
      // collapsed surface's dismissal guards stay blocked forever.
      if (openRef.current) onOpenChangeRef.current(false);
      const token = tokenRef.current;
      tokenRef.current = null;
      rowAnchorRef.current?.release(token);
    },
    [],
  );
  return (
    <SessionMenuAnchorContext.Provider value={releaseContentToken}>
      <DropdownMenu
        onOpenChange={(open) => {
          openRef.current = open;
          if (open) {
            const previousToken = tokenRef.current;
            if (previousToken !== null) {
              tokenRef.current = null;
              rowAnchorRef.current?.release(previousToken);
            }
            tokenRef.current = rowAnchorRef.current?.open() ?? null;
          }
          onOpenChange(open);
        }}
      >
        {children}
      </DropdownMenu>
    </SessionMenuAnchorContext.Provider>
  );
}

export function SessionMenuContent({
  onCloseAutoFocus,
  ...props
}: ComponentProps<typeof DropdownMenuContent>) {
  const releaseAnchor = useContext(SessionMenuAnchorContext);
  return (
    <DropdownMenuContent
      {...props}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        releaseAnchor?.();
      }}
    />
  );
}
