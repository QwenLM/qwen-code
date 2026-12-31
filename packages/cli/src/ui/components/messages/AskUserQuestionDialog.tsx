/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Box, Text, type DOMElement } from 'ink';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  ToolAskUserQuestionConfirmationDetails,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  QuestionDraftContext,
  type QuestionDraft,
} from '../../contexts/question-draft-context.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { useVirtualViewport } from '../../contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from '../../hooks/use-mouse-tracking-enabled.js';
import type { MouseEvent } from '../../utils/mouse.js';
import { RowMouseController } from '../shared/RowMouseController.js';
import { TextInput } from '../shared/TextInput.js';
import {
  getCachedStringWidth,
  truncateToWidth,
} from '../../utils/textUtils.js';
import { t } from '../../../i18n/index.js';

// Largest per-chip display width (cells) such that every header, clipped to it,
// lets the tab row fit within `available`. Headers narrower than the cap keep
// their full width and their slack is reclaimed for the longer ones (water-
// filling), so a header is clipped only when the row genuinely cannot fit it.
// Returns a very large number when every header already fits at natural width.
export function computeHeaderCap(
  headerWidths: number[],
  available: number,
): number {
  const ascending = [...headerWidths].sort((a, b) => a - b);
  let remaining = available;
  for (let i = 0; i < ascending.length; i++) {
    const cap = Math.floor(remaining / (ascending.length - i));
    if (ascending[i] > cap) {
      return Math.max(0, cap);
    }
    remaining -= ascending[i];
  }
  return Number.MAX_SAFE_INTEGER;
}

// One marker per match keeps the scan linear; a nested quantifier over the
// leading whitespace backtracks quadratically on long non-matching labels.
const TRAILING_RECOMMENDED_MARKER_RE =
  /[（(]\s*(?:recommended|推荐|推薦|推奨|おすすめ|empfohlen|recommandé|рекомендуется|موصى به|recomanat|recomendado)\s*[）)][\s.。!！?？,，、;；:：]*$/iu;
const MAX_TRAILING_RECOMMENDED_MARKERS = 8;

/** Drops legacy trailing recommendation markers from a display copy of a label. */
export function stripTrailingRecommendedMarkers(label: string): string {
  let stripped = label.trim();
  for (let i = 0; i < MAX_TRAILING_RECOMMENDED_MARKERS; i++) {
    const next = stripped.replace(TRAILING_RECOMMENDED_MARKER_RE, '');
    if (next === stripped) break;
    stripped = next.trim();
  }
  return stripped;
}

export function formatRecommendedOptionLabel(
  label: string,
  recommended?: boolean,
): string {
  if (recommended !== true) return label;
  const badge = t('(Recommended)');
  const stripped = stripTrailingRecommendedMarkers(label);
  if (!stripped) return badge;
  const separator = badge.startsWith('（') ? '' : ' ';
  return `${stripped}${separator}${badge}`;
}

export interface StructuredAnswerDisplay {
  /** Selected preset option labels (verbatim). */
  selectedOptions: readonly string[];
  /** User-typed free text, never decorated with recommendation badges. */
  customText?: string;
}

/**
 * Renders a review-row answer from structured selection state rather than
 * splitting the joined answer string on ', ', so option labels containing
 * commas (e.g. "API, v2") still get their badge and free text matching an
 * option label is never decorated.
 */
export function formatStructuredAnswerDisplay(
  selection: StructuredAnswerDisplay,
  options: ReadonlyArray<{ label: string; recommended?: boolean }>,
): string | undefined {
  const recommendedLabels = new Set(
    options
      .filter((option) => option.recommended === true)
      .map((option) => option.label),
  );
  const parts = selection.selectedOptions.map((label) =>
    recommendedLabels.has(label)
      ? formatRecommendedOptionLabel(label, true)
      : label,
  );
  const trimmedCustom = selection.customText?.trim();
  if (trimmedCustom) {
    parts.push(trimmedCustom);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

interface AskUserQuestionDialogProps {
  confirmationDetails: ToolAskUserQuestionConfirmationDetails;
  isFocused?: boolean;
  /** Width (cells) of the box the dialog is rendered into; sizes the header
   * tab row. */
  availableWidth: number;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

/**
 * A double-click aimed at one option row can straddle the 150ms auto-advance:
 * the second press lands on the next question's first row, at the same screen
 * cell, and would record an answer the user never saw. Only guard that cell
 * after a mouse-driven advance.
 */
export const AUTO_ADVANCE_CLICK_GUARD_MS = 400;

export const AskUserQuestionDialog: React.FC<AskUserQuestionDialogProps> = (
  props,
) => {
  const pending = useContext(QuestionDraftContext)?.(props.confirmationDetails);
  return <QuestionForm key={pending?.key} {...props} pending={pending} />;
};

const QuestionForm = ({
  confirmationDetails,
  isFocused = true,
  availableWidth,
  onConfirm,
  pending,
}: AskUserQuestionDialogProps & { pending?: { draft?: QuestionDraft } }) => {
  const draft = pending?.draft;
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(
    draft?.currentQuestionIndex ?? 0,
  );
  const [selectedOptions, setSelectedOptions] = useState<
    Record<number, string>
  >(draft?.selectedOptions ?? {});
  const [selectedOptionIsCustom, setSelectedOptionIsCustom] = useState<
    Record<number, boolean>
  >(draft?.selectedOptionIsCustom ?? {});
  const [customInputValues, setCustomInputValues] = useState<
    Record<number, string>
  >(draft?.customInputValues ?? {});
  const customInputValuesRef = useRef(customInputValues);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advanceClickRef = useRef<MouseEvent | undefined>(undefined);
  const guardUntilRef = useRef(0);
  const cancelPendingAdvance = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    advanceClickRef.current = undefined;
  }, []);
  useEffect(() => cancelPendingAdvance, [cancelPendingAdvance]);
  const [selectedIndex, setSelectedIndex] = useState(draft?.selectedIndex ?? 0);
  const [multiSelectedOptions, setMultiSelectedOptions] = useState<
    Record<number, string[]>
  >(draft?.multiSelectedOptions ?? {});
  const [customInputChecked, setCustomInputChecked] = useState<
    Record<number, boolean>
  >(draft?.customInputChecked ?? {});

  useLayoutEffect(() => {
    if (!pending) return;
    return () => {
      // TextInput can report its final edit before the parent commits another
      // render. Read the live value when the row leaves the viewport.
      const values = customInputValuesRef.current;
      const latest = values[currentQuestionIndex];
      const checked =
        confirmationDetails.questions[currentQuestionIndex]?.multiSelect &&
        latest !== undefined &&
        latest !== customInputValues[currentQuestionIndex]
          ? {
              ...customInputChecked,
              [currentQuestionIndex]: latest.trim().length > 0,
            }
          : customInputChecked;
      pending.draft = {
        currentQuestionIndex,
        selectedIndex,
        selectedOptions,
        selectedOptionIsCustom,
        multiSelectedOptions,
        customInputValues: values,
        customInputChecked: checked,
      };
    };
  }, [
    pending,
    currentQuestionIndex,
    selectedIndex,
    selectedOptions,
    selectedOptionIsCustom,
    multiSelectedOptions,
    customInputValues,
    customInputChecked,
    confirmationDetails,
  ]);

  const settings = useContext(SettingsContext);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const mouseEnabled =
    useVirtualViewport(settings?.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const tabsContainerRef = useRef<DOMElement | null>(null);
  const tabRefs = useRef<Array<DOMElement | null>>([]);
  const optionsContainerRef = useRef<DOMElement | null>(null);
  const optionRefs = useRef<Array<DOMElement | null>>([]);
  const submitOptionsContainerRef = useRef<DOMElement | null>(null);
  const submitOptionRefs = useRef<Array<DOMElement | null>>([]);

  const hasMultipleQuestions = confirmationDetails.questions.length > 1;
  const totalTabs = hasMultipleQuestions
    ? confirmationDetails.questions.length + 1
    : confirmationDetails.questions.length; // +1 for Submit tab
  const isSubmitTab =
    hasMultipleQuestions && currentQuestionIndex === totalTabs - 1;

  const currentQuestion = isSubmitTab
    ? null
    : confirmationDetails.questions[currentQuestionIndex];
  const isMultiSelect = currentQuestion?.multiSelect ?? false;
  // Options + custom input ("Other")
  const totalOptions = currentQuestion ? currentQuestion.options.length + 1 : 2;

  // Check if the custom input option is selected
  const isCustomInputSelected =
    !isSubmitTab &&
    currentQuestion &&
    selectedIndex === currentQuestion.options.length;

  const getCustomInputValue = (idx: number) =>
    customInputValuesRef.current[idx] ?? customInputValues[idx] ?? '';
  const currentCustomInputValue = getCustomInputValue(currentQuestionIndex);
  const isCustomInputAnswer =
    !isSubmitTab &&
    currentQuestion &&
    !isMultiSelect &&
    selectedOptions[currentQuestionIndex] !== undefined &&
    selectedOptionIsCustom[currentQuestionIndex] === true;

  // Compute the current answer for a question, considering multi-select state
  const getAnswerForQuestion = (idx: number): string | undefined => {
    const q = confirmationDetails.questions[idx];
    if (q?.multiSelect) {
      const selections = [...(multiSelectedOptions[idx] ?? [])];
      const customValue = getCustomInputValue(idx).trim();
      if (customInputChecked[idx] && customValue) {
        selections.push(customValue);
      }
      return selections.length > 0 ? selections.join(', ') : undefined;
    }
    return selectedOptions[idx];
  };

  const getAnswerDisplayForQuestion = (idx: number): string | undefined => {
    const q = confirmationDetails.questions[idx];
    if (!q) return undefined;
    if (q.multiSelect) {
      const customValue = getCustomInputValue(idx).trim();
      return formatStructuredAnswerDisplay(
        {
          selectedOptions: multiSelectedOptions[idx] ?? [],
          customText: customInputChecked[idx] ? customValue : undefined,
        },
        q.options,
      );
    }
    const value = selectedOptions[idx];
    if (value === undefined) return undefined;
    return formatStructuredAnswerDisplay(
      selectedOptionIsCustom[idx]
        ? { selectedOptions: [], customText: value }
        : { selectedOptions: [value] },
      q.options,
    );
  };

  // Headers render as chips in a horizontal tab row. The 12-char schema limit is
  // only guidance to the model, so at display time each header is shown in full
  // whenever the row has room and clipped with an ellipsis only when the headers
  // would otherwise overflow.
  const numHeaders = confirmationDetails.questions.length;
  const answeredHeaders = confirmationDetails.questions.filter(
    (_, idx) => getAnswerForQuestion(idx) !== undefined,
  ).length;
  // Cells the row spends outside the header text, matching what it renders.
  // Recomputed each render, so answering a question re-fits the row.
  const dialogPadding = 2;
  // "▸ " when the Submit tab is active, a single leading space otherwise, plus
  // the (locale-dependent) label.
  const submitChipWidth =
    (isSubmitTab ? 2 : 1) + getCachedStringWidth(t('Submit'));
  const chipGaps = numHeaders; // gap={1} between each chip and the Submit chip
  const headerPrefixes = 2 * numHeaders; // "▸ " or "  " before each header
  const answeredMarks = 2 * answeredHeaders; // " ✓" after answered headers
  const rowOverhead =
    dialogPadding + submitChipWidth + chipGaps + headerPrefixes + answeredMarks;
  const headerCap = computeHeaderCap(
    confirmationDetails.questions.map((q) => getCachedStringWidth(q.header)),
    availableWidth - rowOverhead,
  );

  const handleSubmit = async () => {
    const answers: Record<string, string> = {};
    confirmationDetails.questions.forEach((_, idx) => {
      const answer = getAnswerForQuestion(idx);
      if (answer !== undefined) {
        answers[idx] = answer;
      }
    });

    await onConfirm(ToolConfirmationOutcome.ProceedOnce, { answers });
  };

  // Select a value for the current question, then submit (single question) or advance to the next tab (multi-question).
  const selectAndAdvance = (
    value: string,
    isCustom = false,
    click?: MouseEvent,
  ) => {
    setSelectedOptions((prev) => ({ ...prev, [currentQuestionIndex]: value }));
    setSelectedOptionIsCustom((prev) => ({
      ...prev,
      [currentQuestionIndex]: isCustom,
    }));

    if (!hasMultipleQuestions) {
      void onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        answers: { [currentQuestionIndex]: value },
      });
    } else if (currentQuestionIndex < totalTabs - 1) {
      // Coalesce repeated activations (a double-click, or two fast number keys)
      // into one advance; stacking a second timer would skip the next question.
      advanceClickRef.current = click;
      guardUntilRef.current = 0;
      if (advanceTimerRef.current !== null) return;
      advanceTimerRef.current = setTimeout(() => {
        advanceTimerRef.current = null;
        guardUntilRef.current = Date.now() + AUTO_ADVANCE_CLICK_GUARD_MS;
        setCurrentQuestionIndex((prev) => Math.min(prev + 1, totalTabs - 1));
        setSelectedIndex(0);
      }, 150);
    }
  };

  const getCurrentMultiSelectAnswer = (
    includeCustomInput = customInputChecked[currentQuestionIndex],
    inputValue = currentCustomInputValue,
  ): string | undefined => {
    if (!currentQuestion) return;
    const selections = [...(multiSelectedOptions[currentQuestionIndex] ?? [])];
    const customValue = inputValue.trim();
    if (includeCustomInput && customValue) {
      selections.push(customValue);
    }
    return selections.length > 0 ? selections.join(', ') : undefined;
  };

  const handleMultiSelectSubmit = () => {
    const answer = getCurrentMultiSelectAnswer();
    if (!answer) return;

    selectAndAdvance(answer);
  };

  const handleCustomInputSubmit = (inputValue: string) => {
    const trimmedValue = inputValue.trim();

    if (isMultiSelect) {
      // Toggle custom input checked state, then submit/advance if non-empty
      setCustomInputChecked((prev) => ({
        ...prev,
        [currentQuestionIndex]: trimmedValue.length > 0,
      }));
      if (trimmedValue) {
        selectAndAdvance(getCurrentMultiSelectAnswer(true, inputValue)!);
      }
      return;
    }

    if (!trimmedValue) return;
    selectAndAdvance(trimmedValue, true);
  };

  const toggleMultiSelectOption = (index: number) => {
    if (
      !currentQuestion ||
      index < 0 ||
      index >= currentQuestion.options.length
    )
      return;
    const option = currentQuestion.options[index];
    if (!option) return;
    // Derived inside the updater: presses from one stdin chunk batch into a
    // single render, so reading the render-time array lets the last click win.
    setMultiSelectedOptions((prev) => {
      const current = prev[currentQuestionIndex] ?? [];
      return {
        ...prev,
        [currentQuestionIndex]: current.includes(option.label)
          ? current.filter((l) => l !== option.label)
          : [...current, option.label],
      };
    });
  };

  const handleSelectTab = (tabIndex: number) => {
    if (tabIndex < 0 || tabIndex >= totalTabs) return;
    cancelPendingAdvance();
    setCurrentQuestionIndex(tabIndex);
    setSelectedIndex(0);
  };

  const handleHoverOption = (index: number) => {
    if (
      isCustomInputSelected ||
      !currentQuestion ||
      index < 0 ||
      index >= currentQuestion.options.length
    ) {
      return;
    }
    setSelectedIndex(index);
  };

  // The second half of a double-click that answered the previous question
  // arrives after the auto-advance rendered the next screen, on the same cell
  // — an option row, a multi-select checkbox, the custom-input row, or a row
  // of the Submit tab, depending on where the layout moved it. Drop the whole
  // press: no highlight change, no checkbox toggle, no TextInput focus, no
  // submit/cancel action.
  const dropsPostAdvanceClick = ({ col, row }: MouseEvent): boolean => {
    const click = advanceClickRef.current;
    return (
      click?.col === col &&
      click.row === row &&
      Date.now() < guardUntilRef.current
    );
  };

  const handleClickOption = (index: number, event: MouseEvent) => {
    if (!currentQuestion || index < 0 || index >= totalOptions) return;
    if (dropsPostAdvanceClick(event)) return;
    setSelectedIndex(index);
    if (index === currentQuestion.options.length) {
      cancelPendingAdvance();
      return;
    }
    if (isMultiSelect) {
      toggleMultiSelectOption(index);
      return;
    }
    const option = currentQuestion.options[index];
    if (option) {
      selectAndAdvance(option.label, false, event);
    }
  };

  const handleClickSubmitOption = (index: number, event: MouseEvent) => {
    if (dropsPostAdvanceClick(event)) return;
    setSelectedIndex(index);
    if (index === 0) {
      void handleSubmit();
    } else if (index === 1) {
      void onConfirm(ToolConfirmationOutcome.Cancel);
    }
  };

  tabRefs.current.length = hasMultipleQuestions ? totalTabs : 0;
  optionRefs.current.length = isSubmitTab ? 0 : totalOptions;
  submitOptionRefs.current.length = isSubmitTab ? 2 : 0;

  // Handle navigation and selection
  useKeypress(
    (key) => {
      // When the custom-input TextInput is focused, we must NOT match bare
      // letter keys (k/j) for option navigation — those characters are being
      // typed into the input. Only honor unambiguous shortcuts: arrow keys
      // and the readline-style Ctrl+P/Ctrl+N. TextInput itself doesn't bind
      // those, so there's no double-fire.
      if (isCustomInputSelected) {
        const isOptionUp = key.name === 'up' || (key.ctrl && key.name === 'p');
        const isOptionDown =
          key.name === 'down' || (key.ctrl && key.name === 'n');
        if (isOptionUp) {
          setSelectedIndex(Math.max(0, selectedIndex - 1));
          return;
        }
        if (isOptionDown) {
          setSelectedIndex(Math.min(totalOptions - 1, selectedIndex + 1));
          return;
        }
        if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
          void onConfirm(ToolConfirmationOutcome.Cancel);
          return;
        }
        // TextInput owns Enter and submits its live buffer, including restored text.
        return;
      }

      const input = key.sequence;

      // Tab navigation (left/right arrows)
      if (key.name === 'left' && hasMultipleQuestions) {
        handleSelectTab(currentQuestionIndex - 1);
        return;
      }
      if (key.name === 'right' && hasMultipleQuestions) {
        handleSelectTab(currentQuestionIndex + 1);
        return;
      }

      // Option navigation (up/down arrows and Ctrl+P/N)
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex(Math.max(0, selectedIndex - 1));
        return;
      }
      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        if (selectedIndex + 1 === currentQuestion?.options.length) {
          cancelPendingAdvance();
        }
        setSelectedIndex(Math.min(totalOptions - 1, selectedIndex + 1));
        return;
      }

      // Number key selection
      const numKey = input && /^[1-9]\d*$/.test(input) ? Number(input) : NaN;
      if (Number.isSafeInteger(numKey) && numKey <= totalOptions) {
        const targetIndex = numKey - 1;
        if (targetIndex === currentQuestion?.options.length) {
          cancelPendingAdvance();
        }
        setSelectedIndex(targetIndex);

        // For single-select, auto-submit when selecting a predefined option (not "Other")
        if (
          !isMultiSelect &&
          !isSubmitTab &&
          currentQuestion &&
          targetIndex < currentQuestion.options.length
        ) {
          const option = currentQuestion.options[targetIndex];
          if (option) {
            selectAndAdvance(option.label);
          }
        }
        return;
      }

      // Space to toggle multi-select
      if (key.name === 'space' && isMultiSelect && currentQuestion) {
        toggleMultiSelectOption(selectedIndex);
        return;
      }

      // Enter to select
      if (key.name === 'return') {
        // Handle Submit tab
        if (isSubmitTab) {
          if (selectedIndex === 0) {
            // Submit
            void handleSubmit();
          } else {
            // Cancel
            void onConfirm(ToolConfirmationOutcome.Cancel);
          }
          return;
        }

        // Handle multi-select: Enter advances to next question / submits
        if (isMultiSelect && currentQuestion) {
          // Custom input is handled by TextInput's onSubmit
          if (selectedIndex === currentQuestion.options.length) {
            return;
          }
          handleMultiSelectSubmit();
          return;
        }

        // Handle question options (not custom input - that's handled by TextInput)
        if (currentQuestion && selectedIndex < currentQuestion.options.length) {
          const option = currentQuestion.options[selectedIndex];
          if (option) {
            selectAndAdvance(option.label);
          }
        }
        return;
      }

      // Cancel
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        void onConfirm(ToolConfirmationOutcome.Cancel);
        return;
      }
    },
    { isActive: isFocused },
  );

  // Submit tab (for multiple questions)
  if (isSubmitTab) {
    return (
      <Box flexDirection="column" padding={1}>
        {mouseEnabled && isFocused && hasMultipleQuestions && (
          <RowMouseController
            containerRef={tabsContainerRef}
            itemRefs={tabRefs}
            hitMode="rect"
            onSelectIndex={handleSelectTab}
          />
        )}
        {mouseEnabled && isFocused && (
          <RowMouseController
            containerRef={submitOptionsContainerRef}
            itemRefs={submitOptionRefs}
            onHoverIndex={setSelectedIndex}
            onSelectIndex={handleClickSubmitOption}
          />
        )}
        {/* Tabs */}
        <Box
          ref={tabsContainerRef}
          marginBottom={1}
          flexDirection="row"
          gap={1}
        >
          {confirmationDetails.questions.map((q, idx) => {
            const isAnswered = getAnswerForQuestion(idx) !== undefined;
            return (
              <Box
                key={idx}
                ref={(node) => {
                  tabRefs.current[idx] = node;
                }}
              >
                <Text dimColor>
                  {'  '}
                  {truncateToWidth(q.header, headerCap)}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
            );
          })}
          <Box
            ref={(node) => {
              tabRefs.current[confirmationDetails.questions.length] = node;
            }}
          >
            <Text color={theme.text.accent} bold>
              ▸ {t('Submit')}
            </Text>
          </Box>
        </Box>

        {/* Show selected answers */}
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>{t('Your answers:')}</Text>
          {confirmationDetails.questions.map((q, idx) => {
            const answerDisplay = getAnswerDisplayForQuestion(idx);
            return (
              <Box key={idx} marginLeft={2}>
                <Text>
                  {q.header}:{' '}
                  {answerDisplay ? (
                    <Text color={theme.text.accent}>{answerDisplay}</Text>
                  ) : (
                    <Text dimColor>{t('(not answered)')}</Text>
                  )}
                </Text>
              </Box>
            );
          })}
        </Box>

        <Box marginTop={1} marginBottom={1}>
          <Text>{t('Ready to submit your answers?')}</Text>
        </Box>

        {/* Submit/Cancel options */}
        <Box ref={submitOptionsContainerRef} flexDirection="column">
          <Box
            ref={(node) => {
              submitOptionRefs.current[0] = node;
            }}
          >
            <Text
              color={
                selectedIndex === 0 ? theme.text.accent : theme.text.primary
              }
              bold={selectedIndex === 0}
            >
              {selectedIndex === 0 ? '❯ ' : '  '}1. {t('Submit answers')}
            </Text>
          </Box>
          <Box
            ref={(node) => {
              submitOptionRefs.current[1] = node;
            }}
          >
            <Text
              color={
                selectedIndex === 1 ? theme.text.accent : theme.text.primary
              }
              bold={selectedIndex === 1}
            >
              {selectedIndex === 1 ? '❯ ' : '  '}2. {t('Cancel')}
            </Text>
          </Box>
        </Box>

        <Box marginTop={1}>
          <Text dimColor>
            {t('↑/↓: Navigate | ←/→: Switch tabs | Enter: Select')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Question tab
  return (
    <Box flexDirection="column" padding={1}>
      {mouseEnabled && isFocused && hasMultipleQuestions && (
        <RowMouseController
          containerRef={tabsContainerRef}
          itemRefs={tabRefs}
          hitMode="rect"
          onSelectIndex={handleSelectTab}
        />
      )}
      {mouseEnabled && isFocused && (
        <RowMouseController
          containerRef={optionsContainerRef}
          itemRefs={optionRefs}
          onHoverIndex={handleHoverOption}
          onSelectIndex={handleClickOption}
        />
      )}
      {/* Tabs for multiple questions */}
      {hasMultipleQuestions && (
        <Box
          ref={tabsContainerRef}
          marginBottom={1}
          flexDirection="row"
          gap={1}
        >
          {confirmationDetails.questions.map((q, idx) => {
            const isAnswered = getAnswerForQuestion(idx) !== undefined;
            return (
              <Box
                key={idx}
                ref={(node) => {
                  tabRefs.current[idx] = node;
                }}
              >
                <Text
                  color={
                    idx === currentQuestionIndex
                      ? theme.text.accent
                      : theme.text.primary
                  }
                  bold={idx === currentQuestionIndex}
                  dimColor={idx !== currentQuestionIndex}
                >
                  {idx === currentQuestionIndex ? '▸ ' : '  '}
                  {truncateToWidth(q.header, headerCap)}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
            );
          })}
          <Box
            ref={(node) => {
              tabRefs.current[confirmationDetails.questions.length] = node;
            }}
          >
            <Text dimColor> {t('Submit')}</Text>
          </Box>
        </Box>
      )}

      {/* Question */}
      <Box flexDirection="column" marginBottom={1}>
        {!hasMultipleQuestions && (
          <Box marginBottom={1}>
            <Text color={theme.text.accent} bold>
              {currentQuestion!.header}
            </Text>
          </Box>
        )}
        <Text>{currentQuestion!.question}</Text>
      </Box>

      {/* Options */}
      <Box ref={optionsContainerRef} flexDirection="column" marginBottom={1}>
        {currentQuestion!.options.map((opt, index) => {
          const isSelected = selectedIndex === index;
          const isMultiChecked =
            isMultiSelect &&
            (multiSelectedOptions[currentQuestionIndex] ?? []).includes(
              opt.label,
            );
          const isAnswered =
            !isMultiSelect &&
            !selectedOptionIsCustom[currentQuestionIndex] &&
            selectedOptions[currentQuestionIndex] === opt.label;
          const isHighlighted = isSelected || isAnswered || isMultiChecked;
          // Calculate prefix width for description alignment:
          // 2 (cursor) + checkbox (4 if multi) + number + ". " (2)
          const prefixWidth =
            2 + (isMultiSelect ? 4 : 0) + String(index + 1).length + 2;
          return (
            <Box
              key={index}
              flexDirection="column"
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
            >
              <Box>
                <Text
                  color={isHighlighted ? theme.text.accent : theme.text.primary}
                  bold={isHighlighted}
                >
                  {isSelected ? '❯ ' : '  '}
                  {isMultiSelect ? (isMultiChecked ? '[✓] ' : '[ ] ') : ''}
                  {index + 1}.{' '}
                  {formatRecommendedOptionLabel(opt.label, opt.recommended)}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
              {opt.description && (
                <Box marginLeft={prefixWidth}>
                  <Text dimColor>{opt.description}</Text>
                </Box>
              )}
            </Box>
          );
        })}

        {/* Type something option/input */}
        <Box
          flexDirection="column"
          ref={(node) => {
            optionRefs.current[currentQuestion!.options.length] = node;
          }}
        >
          {isCustomInputSelected ? (
            // Inline TextInput replaces the option text
            <Box>
              <Text color={theme.text.accent} bold>
                ❯{' '}
                {isMultiSelect
                  ? customInputChecked[currentQuestionIndex]
                    ? '[✓] '
                    : '[ ] '
                  : ''}
                {currentQuestion!.options.length + 1}.{' '}
              </Text>
              <TextInput
                value={currentCustomInputValue}
                initialCursorOffset={currentCustomInputValue.length}
                onChange={(value: string) => {
                  const oldValue =
                    customInputValuesRef.current[currentQuestionIndex] ??
                    customInputValues[currentQuestionIndex] ??
                    '';
                  customInputValuesRef.current = {
                    ...customInputValuesRef.current,
                    [currentQuestionIndex]: value,
                  };
                  if (isMultiSelect && value !== oldValue) {
                    setCustomInputChecked((prevChecked) => ({
                      ...prevChecked,
                      [currentQuestionIndex]: value.trim().length > 0,
                    }));
                  }
                  setCustomInputValues((prev) => ({
                    ...prev,
                    [currentQuestionIndex]: value,
                  }));
                }}
                onSubmit={handleCustomInputSubmit}
                placeholder={t('Type something...')}
                isActive={isFocused}
                inputWidth={50}
              />
            </Box>
          ) : (
            // Show typed value or placeholder when not selected
            <Box>
              <Text
                color={
                  isCustomInputAnswer ||
                  customInputChecked[currentQuestionIndex]
                    ? theme.text.accent
                    : theme.text.primary
                }
                bold={
                  !!(
                    isCustomInputAnswer ||
                    customInputChecked[currentQuestionIndex]
                  )
                }
                dimColor={
                  !currentCustomInputValue &&
                  !isCustomInputAnswer &&
                  !customInputChecked[currentQuestionIndex]
                }
              >
                {'  '}
                {isMultiSelect
                  ? customInputChecked[currentQuestionIndex]
                    ? '[✓] '
                    : '[ ] '
                  : ''}
                {currentQuestion!.options.length + 1}.{' '}
                {currentCustomInputValue || t('Type something...')}
                {isCustomInputAnswer ? ' ✓' : ''}
              </Text>
            </Box>
          )}
        </Box>
      </Box>

      {/* Help text */}
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text dimColor>
            {hasMultipleQuestions
              ? isMultiSelect
                ? t(
                    '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel',
                  )
                : t(
                    '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel',
                  )
              : isMultiSelect
                ? t(
                    '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel',
                  )
                : t('↑/↓: Navigate | Enter: Select | Esc: Cancel')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
};
