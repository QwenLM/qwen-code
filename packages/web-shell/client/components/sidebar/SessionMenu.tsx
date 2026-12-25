import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { DropdownMenu } from '../ui/dropdown-menu';

export const SESSION_MENU_PORTAL_STYLE: CSSProperties = {
  zIndex: 'calc(var(--web-shell-popover-z-index, 1000) + 1)',
};

export function SessionMenu({
  onOpenChange,
  children,
}: {
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const openRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(
    () => () => {
      // Radix emits no onOpenChange(false) when an open menu unmounts (its
      // row removed by a poll or preview slice); without the close signal the
      // collapsed surface's dismissal guards stay blocked forever.
      if (openRef.current) onOpenChangeRef.current(false);
    },
    [],
  );
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        openRef.current = open;
        onOpenChange(open);
      }}
    >
      {children}
    </DropdownMenu>
  );
}
