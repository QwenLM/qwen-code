import { Box, Text, type DOMElement } from 'ink';
import type React from 'react';
import { useContext, useRef, useState } from 'react';
import { t } from '../i18n/index.js';
import { ICON } from './constants.js';
import { SettingsContext } from './contexts/SettingsContext.js';
import { UIActionsContext } from './contexts/UIActionsContext.js';
import { useVirtualViewport } from './contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from './hooks/use-mouse-tracking-enabled.js';
import { RowMouseController } from './components/shared/RowMouseController.js';

export const FEEDBACK_OPTIONS = {
  GOOD: 1,
  BAD: 2,
  FINE: 3,
  DISMISS: 0,
} as const;

const FEEDBACK_OPTION_KEYS = {
  [FEEDBACK_OPTIONS.GOOD]: '1',
  [FEEDBACK_OPTIONS.BAD]: '2',
  [FEEDBACK_OPTIONS.FINE]: '3',
  [FEEDBACK_OPTIONS.DISMISS]: '0',
} as const;

export const FEEDBACK_DIALOG_KEYS = ['1', '2', '3', '0'] as const;

export interface FeedbackDialogProps {
  onSelect?: (rating: number) => void;
}

export const FeedbackDialog: React.FC<FeedbackDialogProps> = ({ onSelect }) => {
  const settings = useContext(SettingsContext);
  const uiActions = useContext(UIActionsContext);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const mouseEnabled =
    useVirtualViewport(settings?.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const handleSelect = onSelect ?? uiActions?.submitFeedback;

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const submittedRef = useRef(false);
  const optionsContainerRef = useRef<DOMElement | null>(null);
  const optionRefs = useRef<Array<DOMElement | null>>([]);

  const options = [
    { rating: FEEDBACK_OPTIONS.GOOD, label: t('Good') },
    { rating: FEEDBACK_OPTIONS.BAD, label: t('Bad') },
    { rating: FEEDBACK_OPTIONS.FINE, label: t('Fine') },
    { rating: FEEDBACK_OPTIONS.DISMISS, label: t('Dismiss') },
  ] as const;
  optionRefs.current.length = options.length;

  return (
    <Box flexDirection="column" marginY={1}>
      {mouseEnabled && handleSelect && (
        <RowMouseController
          containerRef={optionsContainerRef}
          itemRefs={optionRefs}
          hitMode="rect"
          onHoverIndex={setHoveredIndex}
          onHoverLeave={() => setHoveredIndex(null)}
          onSelectIndex={(index) => {
            if (submittedRef.current) return;
            const option = options[index];
            if (option) {
              submittedRef.current = true;
              handleSelect(option.rating);
            }
          }}
        />
      )}
      <Box>
        <Text color="cyan">{ICON.CIRCLE_FILLED + ' '}</Text>
        <Text bold>{t('How is Qwen doing this session? (optional)')}</Text>
      </Box>
      <Box ref={optionsContainerRef} marginTop={1} flexDirection="row">
        {options.map((option, index) => {
          const isHovered = hoveredIndex === index;
          return (
            <Box
              key={option.rating}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              marginRight={1}
            >
              <Text color="cyan" bold={isHovered}>
                {FEEDBACK_OPTION_KEYS[option.rating]}:{' '}
              </Text>
              <Text color={isHovered ? 'cyan' : undefined} bold={isHovered}>
                {option.label}
              </Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
};
