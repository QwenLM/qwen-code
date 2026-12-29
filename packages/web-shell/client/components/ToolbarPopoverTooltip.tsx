import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

interface ToolbarPopoverTooltipProps {
  open: boolean;
  content: ReactNode;
  children: ReactElement;
}

export function ToolbarPopoverTooltip({
  open,
  content,
  children,
}: ToolbarPopoverTooltipProps) {
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const suppressTooltipRef = useRef(false);

  // Suppress the trigger tooltip while the popover is open and across the
  // focus-return on dismiss (e.g. Escape), matching GitModePopover and
  // WorkspaceSelector so the floating tooltip does not cover the composer.
  useLayoutEffect(() => {
    if (open) {
      suppressTooltipRef.current = true;
      setTooltipOpen(false);
    }
  }, [open]);

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip
        open={!open && tooltipOpen}
        onOpenChange={(next) => {
          if (next && (openRef.current || suppressTooltipRef.current)) return;
          setTooltipOpen(next);
        }}
      >
        <TooltipTrigger
          asChild
          onPointerEnter={() => {
            if (!openRef.current) {
              suppressTooltipRef.current = false;
            }
          }}
          onPointerLeave={() => {
            setTooltipOpen(false);
          }}
          onBlur={() => {
            if (!openRef.current) {
              suppressTooltipRef.current = false;
              setTooltipOpen(false);
            }
          }}
        >
          {children}
        </TooltipTrigger>
        <TooltipContent side="top" className="pointer-events-none">
          {content}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
