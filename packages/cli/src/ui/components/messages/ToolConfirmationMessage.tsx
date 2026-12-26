/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Box, Text } from 'ink';
import wrapAnsi from 'wrap-ansi';
import { DiffRenderer } from './DiffRenderer.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  ToolCallConfirmationDetails,
  ToolExecuteConfirmationDetails,
  ToolMcpConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { EditorType } from '@qwen-code/qwen-code-core/utils/editor.js';
import { IdeClient } from '@qwen-code/qwen-code-core/ide/ide-client.js';
import { isShellSandboxWritablePath } from '@qwen-code/qwen-code-core/sandbox/runtime-shell-policy.js';
import { buildHumanReadableRuleLabel } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { isEditorAvailable } from '@qwen-code/qwen-code-core/utils/editor.js';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { MaxSizedBox, MINIMUM_MAX_HEIGHT } from '../shared/MaxSizedBox.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { useLaunchEditor } from '../../hooks/useLaunchEditor.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { theme } from '../../semantic-colors.js';
import { t } from '../../../i18n/index.js';
import { AskUserQuestionDialog } from './AskUserQuestionDialog.js';

// Cap the body height of inline subagent approval banners so a
// multi-line command can't dominate the screen. MaxSizedBox renders
// a "... N more lines" footer past this cap.
const COMPACT_BODY_MAX_LINES = 5;

// The blank row and the header the "URLs to fetch:" block spends on itself.
const URL_BLOCK_CHROME_ROWS = 2;

export interface ToolConfirmationMessageProps {
  confirmationDetails: ToolCallConfirmationDetails;
  config: Config;
  isFocused?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  compactMode?: boolean;
}

export const ToolConfirmationMessage: React.FC<
  ToolConfirmationMessageProps
> = ({
  confirmationDetails,
  config,
  isFocused = true,
  availableTerminalHeight,
  contentWidth,
  compactMode = false,
}) => {
  const { onConfirm } = confirmationDetails;
  const autoModeFallback = confirmationDetails.autoModeFallback;
  const offersSwitchToDefault =
    autoModeFallback?.reason === 'classifier_unavailable' ||
    autoModeFallback?.reason === 'consecutive_unavailable';
  const hidesAlwaysAllow =
    ('hideAlwaysAllow' in confirmationDetails &&
      confirmationDetails.hideAlwaysAllow === true) ||
    (confirmationDetails.type === 'info' &&
      confirmationDetails.permissionRules?.length === 0);

  // An open right-click context menu owns the keyboard while it is up. The
  // dispatch in KeypressContext is a broadcast that discards return values,
  // so an overlay cannot consume a key for the dialog — the dialog has to go
  // quiet itself, or one Enter aimed at "Open Link" also approves the
  // pending tool call. Mirrors the main view's InputPrompt gate; the
  // teammate tab renders this same dialog (via HistoryItemDisplay).
  const { menu: contextMenu } = useContextMenu();
  const inputActive = isFocused && contextMenu === null;

  const settings = useSettings();
  const preferredEditor = settings.merged.general?.preferredEditor as
    | EditorType
    | undefined;
  const hideModify =
    confirmationDetails.type === 'edit'
      ? confirmationDetails.hideModify
      : false;
  // Offering "Modify with external editor" for an editor that is not installed
  // only leads to a failed launch (#10745), so probe availability first.
  // `isEditorAvailable` shells out to look the binary up on PATH, hence the
  // memo and the guards that skip the probe when the option can't be offered
  // anyway (compact mode renders a fixed option list, non-edit confirmations
  // and `hideModify` never offer it).
  const editorAvailable = useMemo(
    () =>
      !compactMode &&
      confirmationDetails.type === 'edit' &&
      !hideModify &&
      preferredEditor !== undefined &&
      isEditorAvailable(preferredEditor),
    [compactMode, confirmationDetails.type, hideModify, preferredEditor],
  );

  const [ideClient, setIdeClient] = useState<IdeClient | null>(null);
  const [isDiffingEnabled, setIsDiffingEnabled] = useState(false);

  const shellSandbox = config.getShellExecutionSandbox?.();
  const isIdeDiffAllowedForFile =
    !shellSandbox ||
    (confirmationDetails.type === 'edit' &&
      isShellSandboxWritablePath(shellSandbox, confirmationDetails.filePath));
  const canUseIdeDiff =
    config.getIdeMode() && isDiffingEnabled && isIdeDiffAllowedForFile;

  useEffect(() => {
    let isMounted = true;
    if (config.getIdeMode()) {
      const getIdeClient = async () => {
        const client = await IdeClient.getInstance({
          sandboxed: Boolean(config.getShellExecutionSandbox?.()),
        });
        if (isMounted) {
          setIdeClient(client);
          setIsDiffingEnabled(client?.isDiffingEnabled() ?? false);
        }
      };
      getIdeClient();
    }
    return () => {
      isMounted = false;
    };
  }, [config]);

  const handleConfirm = async (outcome: ToolConfirmationOutcome) => {
    // Call onConfirm before resolving the IDE diff so that the CLI outcome
    // (e.g. ProceedAlways) is processed first.  resolveDiffFromCli would
    // otherwise trigger the scheduler's ideConfirmation .then() handler
    // with ProceedOnce, racing with the intended CLI outcome.
    //
    // Hold the rejection here: the scheduler re-throws after terminalizing a
    // call the trust gate refused, and an unhandled rejection trips the
    // process-level handler (llm.tsx), which shows a "file a bug report"
    // banner and opens the debug console over a correctly-refused action.
    void Promise.resolve(onConfirm(outcome)).catch(() => {});

    if (
      confirmationDetails.type === 'edit' &&
      !confirmationDetails.skipIdeDiff
    ) {
      if (canUseIdeDiff) {
        const cliOutcome =
          outcome === ToolConfirmationOutcome.Cancel ? 'rejected' : 'accepted';
        await ideClient?.resolveDiffFromCli(
          confirmationDetails.filePath,
          cliOutcome,
        );
      }
    }
  };

  const isTrustedFolder = config.isTrustedFolder();

  const launchEditor = useLaunchEditor();
  const [planViewError, setPlanViewError] = useState<string | null>(null);

  // #7001: a long plan can exceed the confirmation dialog's height budget and
  // get truncated (with a "... N more lines not shown ..." cue since #6882),
  // yet the user is asked to approve it. `o` writes the FULL plan to a temp
  // file and opens it in the configured editor so the decision is informed;
  // the dialog stays open (nothing is confirmed) while the user reads.
  const openFullPlanInEditor = () => {
    if (confirmationDetails.type !== 'plan') return;
    setPlanViewError(null);
    const openPlan = async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-plan-'));
      const planPath = path.join(dir, 'plan.md');
      await fs.writeFile(planPath, confirmationDetails.plan);
      await launchEditor(planPath);
    };
    void openPlan().catch((err: unknown) => {
      setPlanViewError(err instanceof Error ? err.message : String(err));
    });
  };

  useKeypress(
    (key) => {
      if (!inputActive) return;
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        handleConfirm(ToolConfirmationOutcome.Cancel);
        return;
      }
      if (
        key.name === 'o' &&
        !key.ctrl &&
        !key.meta &&
        confirmationDetails.type === 'plan'
      ) {
        openFullPlanInEditor();
      }
    },
    { isActive: inputActive },
  );

  const handleSelect = (item: ToolConfirmationOutcome) => handleConfirm(item);

  let bodyContent: React.ReactNode | null = null; // Removed contextDisplay here
  let question: string;

  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = new Array<
    RadioSelectItem<ToolConfirmationOutcome>
  >();

  // Body content is now the DiffRenderer, passing filename to it
  // The bordered box is removed from here and handled within DiffRenderer

  function availableBodyContentHeight() {
    if (options.length === 0) {
      // This should not happen in practice as options are always added before this is called.
      throw new Error('Options not provided for confirmation message');
    }

    if (availableTerminalHeight === undefined) {
      return undefined;
    }

    // Calculate the vertical space (in lines) consumed by UI elements
    // surrounding the main body content. Compact mode drops outer padding
    // and inter-section margins, and renders a reduced option list rather
    // than the full options array.
    const PADDING_OUTER_Y = compactMode ? 0 : 2;
    const MARGIN_BODY_BOTTOM = compactMode ? 0 : 1;
    const HEIGHT_QUESTION = 1;
    const MARGIN_QUESTION_BOTTOM = compactMode ? 0 : 1;
    const HEIGHT_OPTIONS = compactMode
      ? 2 + (offersSwitchToDefault ? 1 : 0) + (hidesAlwaysAllow ? 0 : 1)
      : options.length + (offersSwitchToDefault ? 1 : 0);
    const surroundingElementsHeight =
      PADDING_OUTER_Y +
      MARGIN_BODY_BOTTOM +
      HEIGHT_QUESTION +
      MARGIN_QUESTION_BOTTOM +
      HEIGHT_OPTIONS +
      autoModeFallbackHeight;
    return Math.max(availableTerminalHeight - surroundingElementsHeight, 1);
  }

  // The warning box uses marginLeft={1} and paddingX={1}. Regular mode also
  // renders inside the outer box's padding={1}.
  const warningContentWidth = Math.max(
    contentWidth - 3 - (compactMode ? 0 : 2),
    1,
  );

  // The banner is chrome, so every body budget subtracts it. Measuring it here
  // once keeps that subtraction from drifting from what actually gets drawn.
  const autoModeFallbackHeight = autoModeFallback
    ? wrapAnsi(`⚠ ${autoModeFallback.message}`, warningContentWidth, {
        trim: false,
        hard: true,
      }).split('\n').length + 1
    : 0;

  function compactClamp(height: number | undefined) {
    // An undefined grant means full-detail mode: clamping it would hide rows no
    // shortcut can bring back.
    return compactMode && height !== undefined
      ? Math.min(height, COMPACT_BODY_MAX_LINES)
      : height;
  }

  function warningsHeight(warnings: string[]): number {
    if (warnings.length === 0) return 0;
    const wrappedRows = warnings.reduce(
      (sum, warning) =>
        sum +
        wrapAnsi(`⚠ ${warning}`, warningContentWidth, {
          trim: false,
          hard: true,
        }).split('\n').length,
      0,
    );
    return wrappedRows + 1;
  }

  if (confirmationDetails.type === 'edit') {
    if (confirmationDetails.isModifying) {
      return (
        <Box
          minWidth="90%"
          borderStyle="round"
          borderColor={theme.border.default}
          justifyContent="space-around"
          padding={1}
          overflow="hidden"
        >
          <Text color={theme.text.primary}>{t('Modify in progress:')} </Text>
          <Text color={theme.status.success}>
            {t('Save and close external editor to continue')}
          </Text>
        </Box>
      );
    }

    question = t('Apply this change?');
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !hidesAlwaysAllow) {
      options.push({
        label: t('Yes, allow always'),
        value: ToolConfirmationOutcome.ProceedAlways,
        key: 'Yes, allow always',
      });
    }
    if (!confirmationDetails.hideModify && !canUseIdeDiff && editorAvailable) {
      options.push({
        label: t('Modify with external editor'),
        value: ToolConfirmationOutcome.ModifyWithEditor,
        key: 'Modify with external editor',
      });
    }

    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    const warnings = confirmationDetails.warnings ?? [];
    let bodyHeight = availableBodyContentHeight();
    if (compactMode) {
      bodyHeight = Math.min(
        bodyHeight ?? COMPACT_BODY_MAX_LINES,
        COMPACT_BODY_MAX_LINES,
      );
    }

    const constrainWarnings =
      warnings.length > 0 &&
      bodyHeight !== undefined &&
      warningsHeight(warnings) + MINIMUM_MAX_HEIGHT > bodyHeight;
    let warningMaxHeight: number | undefined;
    let warningMarginBottom = warnings.length > 0 ? 1 : 0;
    let diffHeight = bodyHeight;
    if (constrainWarnings && bodyHeight !== undefined) {
      const desiredWarningHeight = Math.max(
        warnings.length,
        MINIMUM_MAX_HEIGHT,
      );
      warningMarginBottom =
        bodyHeight >= desiredWarningHeight + MINIMUM_MAX_HEIGHT + 1 ? 1 : 0;
      warningMaxHeight = Math.min(
        desiredWarningHeight,
        Math.max(
          bodyHeight - MINIMUM_MAX_HEIGHT - warningMarginBottom,
          MINIMUM_MAX_HEIGHT,
        ),
        bodyHeight,
      );
      diffHeight = bodyHeight - warningMaxHeight - warningMarginBottom;
    } else if (diffHeight !== undefined) {
      diffHeight = Math.max(diffHeight - warningsHeight(warnings), 1);
    }

    const renderedDiff =
      diffHeight === undefined || diffHeight >= MINIMUM_MAX_HEIGHT ? (
        <DiffRenderer
          diffContent={confirmationDetails.fileDiff}
          filename={confirmationDetails.fileName}
          availableTerminalHeight={diffHeight}
          contentWidth={contentWidth}
          settings={settings}
        />
      ) : diffHeight === 1 ? (
        <Text color={theme.text.secondary} wrap="truncate">
          ... diff hidden ...
        </Text>
      ) : null;

    bodyContent = (
      <Box flexDirection="column">
        {warnings.length > 0 ? (
          <Box
            flexDirection="column"
            paddingX={1}
            marginLeft={1}
            marginBottom={warningMarginBottom}
          >
            {constrainWarnings && warningMaxHeight === 1 ? (
              <Text color={theme.status.warning} wrap="truncate">
                ⚠ {warnings.at(-1)?.replace(/\r\n?|\n/g, ' ↵ ')}
              </Text>
            ) : constrainWarnings ? (
              <MaxSizedBox
                maxHeight={warningMaxHeight}
                maxWidth={warningContentWidth}
                overflowDirection="bottom"
              >
                {warnings.map((warning, idx) => (
                  <Box key={idx}>
                    <Text color={theme.status.warning} wrap="truncate">
                      ⚠ {warning.replace(/\r\n?|\n/g, ' ↵ ')}
                    </Text>
                  </Box>
                ))}
              </MaxSizedBox>
            ) : (
              warnings.map((warning, idx) => (
                <Text key={idx} color={theme.status.warning}>
                  ⚠ {warning}
                </Text>
              ))
            )}
          </Box>
        ) : null}
        {renderedDiff}
      </Box>
    );
  } else if (confirmationDetails.type === 'exec') {
    const executionProps =
      confirmationDetails as ToolExecuteConfirmationDetails;

    question = t("Allow execution of: '{{command}}'?", {
      command: executionProps.rootCommand,
    });
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !hidesAlwaysAllow) {
      const friendlyLabel = executionProps.permissionRules?.length
        ? ` ${buildHumanReadableRuleLabel(executionProps.permissionRules)}`
        : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    // Warnings render as a sibling Box *below* the MaxSizedBox-capped
    // command body, with marginTop={1}. They sit outside the MaxSizedBox
    // cap, so we have to reserve their footprint up-front; otherwise the
    // overall exec block can exceed availableTerminalHeight /
    // COMPACT_BODY_MAX_LINES on small terminals and push the options
    // list off-screen.
    //
    // Each warning may wrap across multiple visual rows on a narrow
    // terminal. Account for the warning container's effective content width
    // and use the same wrapping semantics as Ink's Text renderer.
    const warnings = executionProps.warnings ?? [];
    const warningsCount = warnings.length;
    const reservedWarningsHeight = warningsHeight(warnings);

    let bodyContentHeight = availableBodyContentHeight();
    if (bodyContentHeight !== undefined) {
      bodyContentHeight -= 2; // Account for padding;
    }
    if (compactMode) {
      bodyContentHeight = Math.min(
        bodyContentHeight ?? COMPACT_BODY_MAX_LINES,
        COMPACT_BODY_MAX_LINES,
      );
    }
    // Subtract the warnings footprint last so it applies in both the
    // normal-height and compact-cap paths. Floor at 1 so a long warning
    // list never zeroes out the command body.
    if (bodyContentHeight !== undefined && reservedWarningsHeight > 0) {
      bodyContentHeight = Math.max(
        bodyContentHeight - reservedWarningsHeight,
        1,
      );
    }
    bodyContent = (
      <Box flexDirection="column">
        <Box paddingX={1} marginLeft={1}>
          <MaxSizedBox
            maxHeight={bodyContentHeight}
            maxWidth={warningContentWidth}
            overflowDirection="bottom"
          >
            <Box>
              <Text color={theme.text.link}>{executionProps.command}</Text>
            </Box>
          </MaxSizedBox>
        </Box>
        {warningsCount > 0 ? (
          <Box flexDirection="column" paddingX={1} marginLeft={1} marginTop={1}>
            {warnings.map((warning, idx) => (
              <Text key={idx} color={theme.status.warning}>
                ⚠ {warning}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  } else if (confirmationDetails.type === 'plan') {
    const planProps = confirmationDetails;

    question = planProps.title;
    options.push({
      key: 'restore-previous',
      label: t('Yes, restore previous mode ({{mode}})', {
        mode: planProps.prePlanMode ?? 'default',
      }),
      value: ToolConfirmationOutcome.RestorePrevious,
    });
    // "Auto-accept edits" is a privileged escalation (AUTO_EDIT): in an
    // untrusted folder the trust gate refuses it, so exit_plan_mode would only
    // ever answer "Failed to exit plan mode". The two remaining exits
    // (proceed once / restore previous) both stay available untrusted.
    if (isTrustedFolder) {
      options.push({
        key: 'proceed-always',
        label: t('Yes, and auto-accept edits'),
        value: ToolConfirmationOutcome.ProceedAlways,
      });
    }
    options.push({
      key: 'proceed-once',
      label: t('Yes, and manually approve edits'),
      value: ToolConfirmationOutcome.ProceedOnce,
    });
    options.push({
      key: 'cancel',
      label: t('No, keep planning (esc)'),
      value: ToolConfirmationOutcome.Cancel,
    });

    // Reserve one row for the "o open full plan" hint below the plan body.
    const rawPlanHeight = compactMode
      ? Math.min(
          availableBodyContentHeight() ?? COMPACT_BODY_MAX_LINES,
          COMPACT_BODY_MAX_LINES,
        )
      : availableBodyContentHeight();
    const planHeight =
      rawPlanHeight === undefined ? undefined : Math.max(rawPlanHeight - 1, 1);
    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        <MarkdownDisplay
          text={planProps.plan}
          isPending={false}
          availableTerminalHeight={planHeight}
          contentWidth={contentWidth}
          // Live pending items render inside MainContent's maxHeight +
          // overflow="hidden" wrapper, and Ink clips the BOTTOM. Without a
          // height-aware pre-slice, a long plan silently loses its tail
          // (including the option buttons below). Opt into the same pre-slice
          // the streaming path uses so the body respects the viewport budget.
          // See #6867.
          enforceHeightBudget
        />
        {/* The plan can be height-truncated above, and the user is about to
            approve it — always offer a way to read the WHOLE thing. See #7001. */}
        {planViewError ? (
          <Text color={theme.status.error} wrap="truncate">
            {planViewError}
          </Text>
        ) : (
          <Text color={theme.text.secondary} wrap="truncate">
            {t('o open full plan in editor')}
          </Text>
        )}
      </Box>
    );
  } else if (confirmationDetails.type === 'info') {
    const infoProps = confirmationDetails;
    const displayUrls =
      infoProps.urls &&
      !(infoProps.urls.length === 1 && infoProps.urls[0] === infoProps.prompt);

    question = t('Do you want to proceed?');
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !hidesAlwaysAllow) {
      const friendlyLabel =
        'permissionRules' in infoProps &&
        (infoProps as { permissionRules?: string[] }).permissionRules?.length
          ? ` ${buildHumanReadableRuleLabel((infoProps as { permissionRules?: string[] }).permissionRules!)}`
          : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    // The hosts about to be authorized outrank the prose that only describes
    // the request, so the URL block keeps its rows and the prose takes the
    // remainder. The list is sliced by hand — cut between whole URLs, and
    // counted — because MaxSizedBox's row walker skips non-<Text> rows.
    const grantedBodyHeight = compactClamp(availableBodyContentHeight());
    const urlEntries = displayUrls && infoProps.urls ? infoProps.urls : [];
    // A host wider than the body column paints on more than one row, so the
    // block is costed by the rows its entries spend, not by their count.
    const rowsOf = (text: string) =>
      wrapAnsi(text, warningContentWidth, { trim: false, hard: true }).split(
        '\n',
      ).length;
    const entryCosts = urlEntries.map((url) => rowsOf(` - ${url}`));
    const hostRows = (count: number) =>
      entryCosts.slice(0, count).reduce((sum, rows) => sum + rows, 0);
    const hostsThatFit = (rows: number) => {
      let count = 0;
      while (count < entryCosts.length && hostRows(count + 1) <= rows) count++;
      return count;
    };
    const hostBudget =
      grantedBodyHeight === undefined
        ? undefined
        : Math.max(grantedBodyHeight - URL_BLOCK_CHROME_ROWS, 0);
    // The counted footer costs rows of its own, and is only worth paying for
    // beside a named host, so a host yields to it before the block surrenders
    // more hosts — and never surrenders every host.
    const footerCost = rowsOf(`... ${urlEntries.length} more URLs hidden ...`);
    const shownUrlCount =
      hostBudget === undefined || hostRows(urlEntries.length) <= hostBudget
        ? urlEntries.length
        : Math.max(hostsThatFit(hostBudget - footerCost), 1);
    const hiddenUrlCount = urlEntries.length - shownUrlCount;
    const countHiddenUrls =
      hiddenUrlCount > 0 &&
      hostBudget !== undefined &&
      hostRows(shownUrlCount) + footerCost <= hostBudget;
    const urlRows =
      shownUrlCount === 0
        ? 0
        : hostRows(shownUrlCount) +
          URL_BLOCK_CHROME_ROWS +
          (countHiddenUrls ? footerCost : 0);
    const proseHeight =
      grantedBodyHeight === undefined
        ? undefined
        : Math.max(grantedBodyHeight - urlRows, 0);
    // MaxSizedBox keeps a row for its own hidden-lines footer, so a prose
    // budget below that floor cannot hold the prose and announce losing it.
    const proseCut =
      infoProps.renderPromptAsPlainText &&
      proseHeight !== undefined &&
      proseHeight < MINIMUM_MAX_HEIGHT;
    // A row still spare announces the cut; with none spare, only the reveal
    // hint can say anything was lost.
    const proseAnnounced =
      proseCut && proseHeight !== undefined && proseHeight > 0;

    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        {infoProps.renderPromptAsPlainText ? (
          proseAnnounced ? (
            <Text color={theme.text.link} wrap="truncate">
              ... prompt hidden ...
            </Text>
          ) : proseCut ? null : (
            <MaxSizedBox
              maxHeight={proseHeight}
              maxWidth={warningContentWidth}
              overflowDirection="bottom"
            >
              {infoProps.prompt.split('\n').map((line, index) => (
                <Box key={index}>
                  <Text color={theme.text.link} wrap="wrap">
                    {line}
                  </Text>
                </Box>
              ))}
            </MaxSizedBox>
          )
        ) : (
          <Text color={theme.text.link}>
            <RenderInline text={infoProps.prompt} textColor={theme.text.link} />
          </Text>
        )}
        {shownUrlCount > 0 && (
          <Box flexDirection="column" marginTop={1} flexShrink={0}>
            <Text color={theme.text.primary}>{t('URLs to fetch:')}</Text>
            {urlEntries.slice(0, shownUrlCount).map((url) => (
              <Text key={url}>
                {' '}
                - <RenderInline text={url} />
              </Text>
            ))}
            {countHiddenUrls && (
              <Text color={theme.text.secondary}>
                ... {hiddenUrlCount} more URL{hiddenUrlCount === 1 ? '' : 's'}{' '}
                hidden ...
              </Text>
            )}
          </Box>
        )}
      </Box>
    );
  } else if (confirmationDetails.type === 'ask_user_question') {
    // Use dedicated dialog for ask_user_question type
    return (
      <AskUserQuestionDialog
        confirmationDetails={confirmationDetails}
        isFocused={inputActive}
        availableWidth={contentWidth}
        onConfirm={onConfirm}
      />
    );
  } else {
    // mcp tool confirmation
    const mcpProps = confirmationDetails as ToolMcpConfirmationDetails;

    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        <Text color={theme.text.link}>
          {t('MCP Server: {{server}}', { server: mcpProps.serverName })}
        </Text>
        <Text color={theme.text.link}>
          {t('Tool: {{tool}}', { tool: mcpProps.toolName })}
        </Text>
      </Box>
    );

    question = t(
      'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?',
      {
        tool: mcpProps.toolName,
        server: mcpProps.serverName,
      },
    );
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !hidesAlwaysAllow) {
      const friendlyLabel = mcpProps.permissionRules?.length
        ? ` ${buildHumanReadableRuleLabel(mcpProps.permissionRules)}`
        : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });
  }

  if (offersSwitchToDefault) {
    const cancelIndex = options.findIndex(
      (option) => option.value === ToolConfirmationOutcome.Cancel,
    );
    const switchOption: RadioSelectItem<ToolConfirmationOutcome> = {
      key: 'switch-default-and-proceed-once',
      label: t('Switch to Default Mode and allow once (recommended)'),
      value: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    };
    options.splice(
      cancelIndex === -1 ? options.length : cancelIndex,
      0,
      switchOption,
    );
  }

  if (autoModeFallback) {
    bodyContent = (
      <Box flexDirection="column">
        <Box paddingX={1} marginLeft={1} marginBottom={1}>
          <Text color={theme.status.warning}>
            ⚠ {autoModeFallback.message}
          </Text>
        </Box>
        {bodyContent}
      </Box>
    );
  }

  // For exec/mcp confirmations the type-specific question text would
  // restate what the body already shows (the full command, or the labeled
  // server + tool). Use the generic prompt so the question line acts as a
  // body→options transition without duplicating information.
  const renderedQuestion =
    compactMode &&
    (confirmationDetails.type === 'exec' || confirmationDetails.type === 'mcp')
      ? t('Do you want to proceed?')
      : question;

  // Compact mode trims the option list to a fixed 3-option set (the
  // project/user-scope "Always allow" variants would clutter the inline
  // subagent banner) but still shows the per-type body and question so the
  // parent knows what is being approved.
  const renderedOptions: Array<RadioSelectItem<ToolConfirmationOutcome>> =
    compactMode
      ? [
          {
            key: 'proceed-once',
            label: t('Yes, allow once'),
            value: ToolConfirmationOutcome.ProceedOnce,
          },
          ...(offersSwitchToDefault
            ? [
                {
                  key: 'switch-default-and-proceed-once',
                  label: t(
                    'Switch to Default Mode and allow once (recommended)',
                  ),
                  value: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
                },
              ]
            : []),
          ...(isTrustedFolder && !hidesAlwaysAllow
            ? [
                {
                  key: 'proceed-always',
                  label: t('Allow always'),
                  value: ToolConfirmationOutcome.ProceedAlways,
                },
              ]
            : []),
          {
            key: 'cancel',
            label: t('No'),
            value: ToolConfirmationOutcome.Cancel,
          },
        ]
      : options;

  // Compact mode strips outer padding, inter-section margins, and explicit
  // width — the parent (SubagentExecutionRenderer) already provides those.
  const outerPadding = compactMode ? 0 : 1;
  const sectionMargin = compactMode ? 0 : 1;
  const outerWidth = compactMode ? undefined : contentWidth;

  return (
    <Box flexDirection="column" padding={outerPadding} width={outerWidth}>
      <Box
        flexGrow={1}
        flexShrink={1}
        overflow="hidden"
        marginBottom={sectionMargin}
      >
        {bodyContent}
      </Box>

      <Box marginBottom={sectionMargin} flexShrink={0}>
        <Text color={theme.text.primary} wrap="truncate">
          {renderedQuestion}
        </Text>
      </Box>

      <Box flexShrink={0}>
        <RadioButtonSelect
          items={renderedOptions}
          onSelect={handleSelect}
          isFocused={inputActive}
        />
      </Box>
    </Box>
  );
};
