import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
} from 'react';
import { EllipsisVerticalIcon } from 'lucide-react';
import styles from '../components/sidebar/WebShellSidebar.module.css';

export function SessionActionsSlot({
  className,
  onClick,
  onDoubleClick,
  onKeyDown,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={[styles.sessionActions, className].filter(Boolean).join(' ')}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        onDoubleClick?.(event);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        onKeyDown?.(event);
      }}
    />
  );
}

export const SessionMenuTrigger = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>
>(function SessionMenuTrigger({ className, ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      className={[styles.sessionActionButton, className]
        .filter(Boolean)
        .join(' ')}
    >
      <EllipsisVerticalIcon aria-hidden="true" />
    </button>
  );
});
