import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { DropdownMenu } from '../ui/dropdown-menu';
import {
  SIDEBAR_ACTION_MENU_PORTAL_STYLE,
  SidebarActionMenuContent,
} from '../../sidebar-core/SidebarActionMenu';

export const SESSION_MENU_PORTAL_STYLE = SIDEBAR_ACTION_MENU_PORTAL_STYLE;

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
  const [currentToken, setCurrentToken] = useState<number | null>(null);
  const releaseToken = useCallback((token: number | null) => {
    if (token === null) return;
    if (tokenRef.current === token) {
      tokenRef.current = null;
      setCurrentToken(null);
    }
    rowAnchorRef.current?.release(token);
  }, []);
  const releaseContentToken = useCallback(() => {
    releaseToken(currentToken);
  }, [currentToken, releaseToken]);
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
            const nextToken = rowAnchorRef.current?.open() ?? null;
            tokenRef.current = nextToken;
            setCurrentToken(nextToken);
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
}: ComponentProps<typeof SidebarActionMenuContent>) {
  const releaseAnchor = useContext(SessionMenuAnchorContext);
  return (
    <SidebarActionMenuContent
      {...props}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        releaseAnchor?.();
      }}
    />
  );
}
