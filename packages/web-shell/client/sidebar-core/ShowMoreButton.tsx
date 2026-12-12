import { buttonVariants } from '../components/ui/button';

export interface ShowMoreButtonProps {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  ariaLabel?: string;
  /** Host styling override; defaults to the shared ghost button look. */
  className?: string;
}

/**
 * The shared "reveal more" affordance. Hosts keep their own pagination
 * logic (preview expansion vs cursor paging) and pass only the display.
 */
export function ShowMoreButton({
  label,
  onClick,
  disabled,
  ariaLabel,
  className,
}: ShowMoreButtonProps) {
  return (
    <button
      type="button"
      className={className ?? buttonVariants({ variant: 'ghost' })}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
