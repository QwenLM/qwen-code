/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ChartGanttIcon, PanelRightOpenIcon, XIcon } from 'lucide-react';
import { useIsLargeScreen } from '../../../hooks/useIsLargeScreen';
import { MODEL_SHEET_QUERY } from '../../../hooks/useIsTouchComposer';
import { languageDirection, useI18n } from '../../../i18n';
import { OpenTrajectory } from '../../../trajectory/TrajectoryLink';
import {
  delegateOverlayEscape,
  isImeComposingEscape,
  isTopOverlay,
  useOverlayLayer,
} from '../../overlays/overlay-stack';
import { RIGHT_PANEL_DRAWER_WIDTH_CLASSES } from '../../right-panel/RightPanelShell';
import { Button } from '../../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../../ui/drawer';
import { getMcpAppDisplay } from '../McpApp';
import { ToolFilePreviewButton } from '../ToolFilePreviewButton';
import {
  OptionalShellDetailsProvider,
  useShellDetails,
} from '../../../shellDetailsContext';
import {
  GenericToolDetails,
  getToolHeaderKind,
  hasDetailView,
  ToolLine,
} from '../ToolGroup';
import {
  getToolDescription,
  hasRecordedOutput,
  isActiveToolStatus,
  isWorkflowToolName,
} from '../toolFormatting';
import {
  ToolDetailsActionContext,
  ToolTurnContext,
  type ToolDetailsActionProps,
} from './ToolDetailsContext';
import { localizeToolDisplayName } from './toolDisplay';
import styles from './ToolChrome.module.css';

export function ToolDetailsDrawerScope({
  sessionId,
  workspaceCwd,
  children,
}: {
  sessionId?: string;
  workspaceCwd?: string;
  children: ReactNode;
}) {
  const value = useMemo(
    () =>
      sessionId
        ? {
            owner: JSON.stringify([workspaceCwd, sessionId]),
            workspaceCwd,
            collapsedTurns: new Map<string, HTMLElement>(),
            Action: ToolDetailsAction,
          }
        : undefined,
    [sessionId, workspaceCwd],
  );
  return (
    <ToolDetailsActionContext.Provider value={value}>
      {children}
    </ToolDetailsActionContext.Provider>
  );
}

function ToolDetailsAction(props: ToolDetailsActionProps) {
  const { tool } = props;
  const { t } = useI18n();
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  const close = useCallback(() => setTrigger(undefined), []);
  const kind = getToolHeaderKind(tool);
  const name = tool.toolName.toLowerCase();
  if (
    kind === 'agent' ||
    kind === 'ask' ||
    kind === 'todo' ||
    name === 'monitor' ||
    name === 'video_gen' ||
    isWorkflowToolName(name) ||
    getMcpAppDisplay(tool.rawOutput)
  )
    return null;
  return (
    <>
      {!props.groupSummary && (
        <button
          type="button"
          aria-haspopup="dialog"
          title={t('tools.details')}
          aria-label={t('tools.details')}
          className={styles.trajectoryLink}
          onClick={(event) => setTrigger(event.currentTarget)}
        >
          <PanelRightOpenIcon size={14} aria-hidden="true" />
        </button>
      )}
      {trigger && (
        <ToolDetailsDrawer {...props} trigger={trigger} close={close} />
      )}
    </>
  );
}

const statusKeys = {
  completed: 'turnCalls.completed',
  pending: 'turnCalls.pending',
  in_progress: 'turnCalls.running',
  failed: 'tool.status.failed',
};

function ToolDetailsDrawer({
  tool,
  target,
  groupSummary,
  onTurnOutputOpen,
  trigger,
  close,
}: ToolDetailsActionProps & { trigger: HTMLButtonElement; close: () => void }) {
  const { t, language } = useI18n();
  const mobile = useIsLargeScreen(MODEL_SHEET_QUERY);
  const trajectory = useContext(OpenTrajectory);
  const navigating = useRef(false);
  const openOutput = useMemo<ToolDetailsActionProps['onTurnOutputOpen']>(
    () =>
      onTurnOutputOpen &&
      ((request) => {
        navigating.current = true;
        close();
        onTurnOutputOpen(request);
      }),
    [close, onTurnOutputOpen],
  );
  const scope = useContext(ToolDetailsActionContext);
  const turnId = useContext(ToolTurnContext);
  const layer = useOverlayLayer({ band: 'drawer', preserveImeEscape: true });
  const shell = useShellDetails();
  const drawer = useRef<HTMLDivElement>(null);
  const specialized = hasDetailView(tool);
  const raw = tool.rawOutput;
  // Cancelled daemon calls may repeat the input dump in reason and text.
  if (
    specialized &&
    tool.wasCancelled &&
    raw &&
    typeof raw === 'object' &&
    'status' in raw &&
    (raw.status === 'cancelled' || raw.status === 'canceled') &&
    'reason' in raw &&
    typeof raw.reason === 'string'
  ) {
    const output = { ...raw, reason: undefined };
    if ('text' in output && output.text === raw.reason) output.text = undefined;
    tool = { ...tool, rawOutput: output };
  }
  const pending = isActiveToolStatus(tool.status);
  return (
    <Drawer
      open
      autoFocus
      direction={
        mobile
          ? 'bottom'
          : languageDirection(language) === 'rtl'
            ? 'left'
            : 'right'
      }
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DrawerContent
        aria-describedby={undefined}
        className={
          mobile
            ? 'pb-[env(safe-area-inset-bottom)]'
            : RIGHT_PANEL_DRAWER_WIDTH_CLASSES
        }
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const doc = trigger.ownerDocument;
          if (navigating.current || doc.activeElement !== doc.body) return;
          const destination = trigger.isConnected
            ? trigger
            : (groupSummary?.current ??
              (turnId && scope?.collapsedTurns.get(turnId)));
          if (destination) destination.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          if (isImeComposingEscape(event)) event.preventDefault();
          else if (!isTopOverlay(layer)) delegateOverlayEscape(event);
        }}
      >
        <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
          <DrawerTitle>{t('tools.details')}</DrawerTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('common.close')}
            onClick={close}
          >
            <XIcon />
          </Button>
        </div>
        <div
          ref={drawer}
          className="min-h-0 space-y-4 overflow-auto p-4 [overflow-wrap:anywhere]"
          data-vaul-no-drag=""
        >
          <div>
            <div className="font-medium">
              {localizeToolDisplayName(tool.toolName, t)} ·{' '}
              {t(
                tool.wasCancelled
                  ? 'turnCalls.cancelled'
                  : statusKeys[tool.status],
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              {t('trajectory.inspector.callId')}:{' '}
              <bdi className="font-mono">{target.callId}</bdi>
            </div>
          </div>
          {getToolHeaderKind(tool) === 'read' && (
            <bdi className="block font-mono text-xs">
              {getToolDescription(tool, scope?.workspaceCwd)}
            </bdi>
          )}
          {specialized ? (
            <OptionalShellDetailsProvider
              value={
                shell && {
                  ...shell,
                  onOpen: async (request) => {
                    const opened = await shell.onOpen(request);
                    if (opened && drawer.current) {
                      navigating.current = true;
                      close();
                    }
                    return opened;
                  },
                }
              }
            >
              <ToolLine
                tool={tool}
                forceExpanded
                hideHeader
                workspaceCwd={scope?.workspaceCwd}
                onTurnOutputOpen={openOutput}
              />
            </OptionalShellDetailsProvider>
          ) : (
            <>
              {['display_image', 'zoom_image'].includes(
                tool.toolName.toLowerCase(),
              ) && (
                <ToolFilePreviewButton
                  tool={tool}
                  workspaceCwd={scope?.workspaceCwd}
                  onOpen={openOutput}
                />
              )}
              <GenericToolDetails
                tool={tool}
                pending={pending}
                cancelled={!!tool.wasCancelled}
              />
              {!pending && !tool.wasCancelled && !hasRecordedOutput(tool) && (
                <p className="text-muted-foreground">
                  {t('shell.result.unavailable')}
                </p>
              )}
            </>
          )}
        </div>
        {trajectory && (
          <div className="border-t p-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                navigating.current = true;
                close();
                trajectory(target);
              }}
            >
              <ChartGanttIcon />
              {t('trajectory.link.open')}
            </Button>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
}
