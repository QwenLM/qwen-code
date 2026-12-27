import { useContext, useMemo, useRef, useState } from 'react';
import type { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import {
  McpAppHostContext,
  useMcpAppAdmission,
  isBuiltInGeneratedUi,
  isBundledGeneratedUi,
  McpAppMessagesContext,
  McpAppReadOnlyContext,
  McpAppSessionContext,
  McpAppToolsContext,
  McpAppModelContextContext,
  GENERATED_UI_MESSAGE_META,
  generatedUiContextTagId,
  McpAppGeneratedUiOwnerContext,
  McpAppVisibilityContext,
} from '../../mcpAppHostContext';
import { useI18n } from '../../i18n';
import { composeSignals } from '../../utils/compose-signals';
import {
  McpAppFrame,
  type FrameHost,
  type FrameResource,
} from '../../mcp-app/McpAppFrame';
import frameStyles from '../../mcp-app/McpAppFrame.module.css';
import styles from './McpApp.module.css';
import {
  GeneratedUiSlot,
  useGeneratedUiRetention,
} from '../../generated-ui/GeneratedUiRuntimeProvider';
import { Button } from '../ui/button';
import { GeneratedUiCardMenu } from '../../generated-ui/GeneratedUiCardMenu';
import type { GeneratedUiInstance } from '../../generated-ui/instance-store';
import {
  generatedUiCardId,
  VIEW_STATE_CAPABILITY,
  VIEW_STATE_LOAD,
  VIEW_STATE_SAVE,
  ViewStateCoordinator,
  type ViewStateStatus,
} from '../../generated-ui/view-state';
import {
  COPY_CAPABILITY,
  COPY_WRITE,
  copyRequestText,
  downloadRequestFile,
  startDownload,
  writeClipboard,
  type EffectStatus,
} from '../../generated-ui/effects';

declare const __QWEN_HTML_EXPORT__: true | undefined;

type HostRequestResult = Awaited<
  ReturnType<NonNullable<AppBridge['fallbackRequestHandler']>>
>;

export interface McpAppDisplay extends FrameResource {
  type: 'mcp_app';
  requiredFeature?: 'generated-ui';
  serverName: string;
  resourceUri: string;
  permissions?: Parameters<
    AppBridge['sendSandboxResourceReady']
  >[0]['permissions'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getMcpAppDisplay(value: unknown): McpAppDisplay | undefined {
  if (!isRecord(value) || value['type'] !== 'mcp_app') return undefined;
  if (
    typeof value['serverName'] !== 'string' ||
    typeof value['resourceUri'] !== 'string' ||
    typeof value['html'] !== 'string' ||
    typeof value['fallbackText'] !== 'string' ||
    !isRecord(value['toolResult']) ||
    !isRecord(value['toolArguments'])
  ) {
    return undefined;
  }
  return value as unknown as McpAppDisplay;
}

// Share the limit across cards so App requests leave HTTP/1.1 connections for
// session events and approval requests. Hold the slot until the request settles.
let activeAppToolCalls = 0;
const waitingAppToolCalls = new Set<() => void>();

function acquireAppToolSlot(signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      waitingAppToolCalls.delete(start);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      activeAppToolCalls += 1;
      resolve(() => {
        activeAppToolCalls -= 1;
        const next = waitingAppToolCalls.values().next().value;
        if (next) {
          waitingAppToolCalls.delete(next);
          next();
        }
      });
    };
    if (signal.aborted) reject(signal.reason);
    else if (activeAppToolCalls < 2) start();
    else {
      waitingAppToolCalls.add(start);
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
}

// The readable title and summary a Generated UI result carries; the raw
// fallback text also contains its structured JSON for the model.
function generatedUiSummary(
  display: McpAppDisplay,
): { title: string; summary: string } | undefined {
  const structured = display.toolResult['structuredContent'];
  if (!structured || typeof structured !== 'object') return undefined;
  const { title, summary } = structured as Record<string, unknown>;
  return typeof title === 'string' && typeof summary === 'string'
    ? { title, summary }
    : undefined;
}

function generatedUiDocumentId(display: McpAppDisplay): string | undefined {
  const structured = display.toolResult['structuredContent'];
  const id =
    structured && typeof structured === 'object'
      ? (structured as Record<string, unknown>)['documentId']
      : undefined;
  return typeof id === 'string' && id ? id : undefined;
}

/** The saved title and summary of a Generated UI card, as readable text. */
export function GeneratedUiSummary({ display }: { display: McpAppDisplay }) {
  const readable = generatedUiSummary(display);
  return readable ? (
    <>
      <div className={styles.fallbackTitle}>{readable.title}</div>
      <div className={styles.fallbackSummary}>{readable.summary}</div>
    </>
  ) : (
    <div>{display.fallbackText}</div>
  );
}

export function GeneratedUiFallback({ display }: { display: McpAppDisplay }) {
  const { t } = useI18n();
  return (
    <div className={frameStyles.fallback}>
      <GeneratedUiSummary display={display} />
      <div className={styles.fallbackNote}>
        {t('mcpApp.generatedUi.unavailable')}
      </div>
    </div>
  );
}

/** A card a later version replaced: readable, but nothing runs for it. */
export function GeneratedUiReplaced({
  display,
  replacedBy,
  onLocate,
}: {
  display: McpAppDisplay;
  /** The tool call id of the card that replaced this one. */
  replacedBy: string;
  onLocate?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className={frameStyles.fallback}
      data-generated-ui-replaced-by={replacedBy}
    >
      <GeneratedUiSummary display={display} />
      <div className={styles.replacedNote}>
        <span>{t('mcpApp.generatedUi.replaced')}</span>
        {onLocate && (
          <Button variant="ghost" size="sm" onClick={onLocate}>
            {t('mcpApp.generatedUi.goToNewer')}
          </Button>
        )}
      </div>
    </div>
  );
}

export function McpApp({
  display,
  toolId,
  visible = true,
}: {
  display: McpAppDisplay;
  toolId?: string;
  visible?: boolean;
}) {
  const allowed = useMcpAppAdmission(display);
  const retention = useGeneratedUiRetention();
  const owner = useContext(McpAppGeneratedUiOwnerContext)?.source;
  const sessionId = useContext(McpAppSessionContext);
  const surfaceVisible = useContext(McpAppVisibilityContext);
  const readOnly = useContext(McpAppReadOnlyContext);
  if (typeof __QWEN_HTML_EXPORT__ !== 'undefined' || readOnly) {
    return (
      <div className={frameStyles.fallback}>
        {isBundledGeneratedUi(display) ? (
          <GeneratedUiSummary display={display} />
        ) : (
          display.fallbackText
        )}
      </div>
    );
  }
  if (
    import.meta.env.MODE !== 'transcript' &&
    allowed &&
    retention &&
    toolId &&
    isBuiltInGeneratedUi(display) &&
    owner?.eventEpoch &&
    owner.sessionId === sessionId
  )
    return surfaceVisible ? (
      <GeneratedUiSlot display={display} toolId={toolId} visible={visible} />
    ) : (
      <GeneratedUiFallback display={display} />
    );
  return allowed ? (
    <McpAppRuntime display={display} />
  ) : (
    <GeneratedUiFallback display={display} />
  );
}

export function McpAppRuntime({
  display,
  retained,
}: {
  display: McpAppDisplay;
  retained?: GeneratedUiInstance['runtime'];
}) {
  const { t } = useI18n();
  const builtInGeneratedUi = isBundledGeneratedUi(display);
  const daemonBaseUrl = useContext(McpAppHostContext);
  const sessionId = useContext(McpAppSessionContext);
  const tools = useContext(McpAppToolsContext);
  const messages = useContext(McpAppMessagesContext);
  const modelContext = useContext(McpAppModelContextContext);
  const modelContextRef = useRef(modelContext);
  modelContextRef.current = modelContext;
  const messageHost =
    sessionId && messages?.sessionId === sessionId ? messages : undefined;
  const requestMessage =
    import.meta.env.MODE === 'transcript'
      ? undefined
      : messageHost?.requestMessage;
  const callTool =
    sessionId && tools?.sessionId === sessionId ? tools.callTool : undefined;
  // Only the bundled card keeps state, under the id its server minted.
  const cardId =
    builtInGeneratedUi && import.meta.env.MODE !== 'transcript'
      ? generatedUiCardId(display.toolResult)
      : undefined;
  const viewStateHost =
    cardId && sessionId && tools?.sessionId === sessionId
      ? tools.viewState
      : undefined;
  const viewStateAvailable = Boolean(
    import.meta.env.MODE !== 'transcript' && viewStateHost,
  );
  const viewStateRef = useRef<ViewStateCoordinator | undefined>(undefined);
  const [viewStateStatus, setViewStateStatus] = useState<ViewStateStatus>();
  // A click's copy or download, performed here rather than by the card. The
  // count makes a repeated outcome a new observation.
  const effectsAllowed =
    builtInGeneratedUi && import.meta.env.MODE !== 'transcript';
  const [effectOutcome, setEffectOutcome] = useState<{
    status: EffectStatus;
    count: number;
    filename?: string;
  }>();
  const effectCountRef = useRef(0);
  // Text the browser refused to copy, kept for the bar's own Copy button.
  const pendingCopyRef = useRef<string | undefined>(undefined);
  const retryCopyRef = useRef<(() => void) | undefined>(undefined);
  const displayRef = useRef(display);
  displayRef.current = display;
  const { serverName, resourceUri } = display;
  const host = useMemo<FrameHost>(() => {
    function bind(bridge: AppBridge, appSignal: AbortSignal) {
      setViewStateStatus(undefined);
      setEffectOutcome(undefined);
      const viewState =
        import.meta.env.MODE !== 'transcript' &&
        viewStateHost &&
        cardId &&
        sessionId
          ? new ViewStateCoordinator(
              { sessionId, ...viewStateHost },
              cardId,
              (status) => {
                if (!appSignal.aborted) setViewStateStatus(status);
              },
            )
          : undefined;
      viewStateRef.current = viewState;
      appSignal.addEventListener(
        'abort',
        () => {
          bridge.oncalltool = undefined;
          bridge.onmessage = undefined;
          bridge.onupdatemodelcontext = undefined;
          bridge.fallbackRequestHandler = undefined;
          bridge.ondownloadfile = undefined;
          retryCopyRef.current = undefined;
          pendingCopyRef.current = undefined;
        },
        { once: true },
      );
      let messagePending = false;
      if (requestMessage) {
        bridge.onmessage = async (params, extra) => {
          const signal = composeSignals([
            extra.signal,
            appSignal,
            ...(retained ? [retained.getSignal()] : []),
          ]);
          const content = params.content;
          if (
            signal.aborted ||
            messagePending ||
            params.role !== 'user' ||
            content.length !== 1 ||
            content[0]?.type !== 'text' ||
            content[0].text.length > 16 * 1024 ||
            !content[0].text.trim() ||
            new TextEncoder().encode(content[0].text).byteLength > 16 * 1024
          ) {
            return { isError: true };
          }
          const shown = displayRef.current;
          const documentId = generatedUiDocumentId(shown);
          const card =
            builtInGeneratedUi &&
            documentId &&
            content[0]._meta?.[GENERATED_UI_MESSAGE_META] === true
              ? { title: generatedUiSummary(shown)?.title ?? '', documentId }
              : undefined;
          messagePending = true;
          try {
            return await requestMessage({
              serverName,
              resourceUri,
              ...(builtInGeneratedUi
                ? { requiredFeature: 'generated-ui' as const }
                : {}),
              text: content[0].text,
              ...(card ? { card } : {}),
              signal,
            });
          } catch {
            return { isError: true };
          } finally {
            messagePending = false;
          }
        };
      }
      if (builtInGeneratedUi && requestMessage) {
        bridge.onupdatemodelcontext = async (params) => {
          const host = modelContextRef.current;
          const shown = displayRef.current;
          const id = generatedUiDocumentId(shown);
          const text = (params.content ?? [])
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('\n\n');
          if (
            !appSignal.aborted &&
            host &&
            host.sessionId === sessionId &&
            (!retained || retained.isVisible()) &&
            id &&
            text.trim() &&
            text.length <= 16 * 1024
          ) {
            host.attach({
              id: generatedUiContextTagId(id),
              title: generatedUiSummary(shown)?.title ?? '',
              text,
            });
          }
          return {};
        };
      }
      // One effect at a time, only for a card the user can see; the request is
      // validated here whatever the App checked.
      let effectBusy = false;
      const admitEffect = () =>
        !appSignal.aborted &&
        !effectBusy &&
        (!retained || retained.isVisible());
      const report = (status: EffectStatus, filename?: string) => {
        if (!appSignal.aborted)
          setEffectOutcome({
            status,
            count: ++effectCountRef.current,
            filename,
          });
      };
      const copy = async (text: string, retry = false) => {
        effectBusy = true;
        try {
          const copied = await writeClipboard(text);
          if (appSignal.aborted || (retry && pendingCopyRef.current !== text))
            return;
          pendingCopyRef.current = copied ? undefined : text;
          report(copied ? 'copied' : 'copy-pending');
        } finally {
          effectBusy = false;
        }
      };
      if (effectsAllowed) {
        retryCopyRef.current = () => {
          const text = pendingCopyRef.current;
          if (text !== undefined && admitEffect()) void copy(text, true);
        };
        bridge.ondownloadfile = async (params) => {
          const file = admitEffect() ? downloadRequestFile(params) : undefined;
          if (!effectBusy) pendingCopyRef.current = undefined;
          if (!file) {
            report('refused');
            return { isError: true };
          }
          try {
            startDownload(file);
          } catch {
            report('refused');
            return { isError: true };
          }
          report('downloaded', file.filename);
          return {};
        };
      }
      if (viewState || effectsAllowed) {
        // The App names no card: the host answers for the one it mounted.
        bridge.fallbackRequestHandler = async (request, extra) => {
          if (appSignal.aborted) throw new Error('The card was unmounted.');
          if (effectsAllowed && request.method === COPY_WRITE) {
            const text = admitEffect()
              ? copyRequestText(request.params)
              : undefined;
            if (!effectBusy) pendingCopyRef.current = undefined;
            if (text === undefined) {
              report('refused');
              throw new Error('The copy was refused.');
            }
            await copy(text);
            return {} as HostRequestResult;
          }
          if (!viewState)
            throw new Error(`Unsupported request: ${request.method}`);
          if (request.method === VIEW_STATE_LOAD)
            return {
              value: await viewState.load(extra?.signal),
            } as HostRequestResult;
          if (request.method === VIEW_STATE_SAVE) {
            viewState.save((request.params as { value?: unknown })?.value);
            return {} as HostRequestResult;
          }
          throw new Error(`Unsupported request: ${request.method}`);
        };
      }
      if (callTool) {
        bridge.oncalltool = async (params, extra) => {
          const signal = composeSignals([
            extra.signal,
            appSignal,
            ...(retained ? [retained.getSignal()] : []),
          ]);
          let progress = 0;
          const progressToken = params._meta?.progressToken;
          // ext-apps omits the base MCP progress notification from its union.
          const sendProgress =
            extra.sendNotification as unknown as (notification: {
              method: 'notifications/progress';
              params: { progressToken: string | number; progress: number };
            }) => Promise<void>;
          const heartbeat =
            signal.aborted ||
            (typeof progressToken !== 'string' &&
              typeof progressToken !== 'number')
              ? undefined
              : setInterval(() => {
                  void sendProgress({
                    method: 'notifications/progress',
                    params: { progressToken, progress: ++progress },
                  }).catch(() => {});
                }, 30_000);
          const stopHeartbeat = () => clearInterval(heartbeat);
          signal.addEventListener('abort', stopHeartbeat, { once: true });
          let releaseSlot: (() => void) | undefined;
          try {
            releaseSlot = await acquireAppToolSlot(signal);
            signal.throwIfAborted();
            const result = await callTool(
              {
                serverName,
                resourceUri,
                name: params.name,
                arguments: params.arguments ?? {},
              },
              signal,
            );
            return result as FrameResource['toolResult'];
          } finally {
            releaseSlot?.();
            stopHeartbeat();
            signal.removeEventListener('abort', stopHeartbeat);
          }
        };
      }
    }
    return {
      bind,
      isVisible: retained?.isVisible,
      capabilities: {
        ...(callTool ? { serverTools: {} } : {}),
        ...(requestMessage ? { message: { text: {} } } : {}),
        // Only the built-in card attaches its values to the next message.
        ...(builtInGeneratedUi && requestMessage
          ? { updateModelContext: { text: {} } }
          : {}),
        ...(effectsAllowed ? { downloadFile: {} } : {}),
        ...(viewStateAvailable || effectsAllowed
          ? {
              experimental: {
                ...(viewStateAvailable ? { [VIEW_STATE_CAPABILITY]: {} } : {}),
                ...(effectsAllowed ? { [COPY_CAPABILITY]: {} } : {}),
              },
            }
          : {}),
      },
    };
  }, [
    callTool,
    requestMessage,
    sessionId,
    serverName,
    resourceUri,
    builtInGeneratedUi,
    retained,
    cardId,
    viewStateHost,
    viewStateAvailable,
    effectsAllowed,
  ]);

  const saveFailed =
    viewStateStatus !== undefined &&
    viewStateStatus !== 'saving' &&
    viewStateStatus !== 'saved';
  return (
    <McpAppFrame
      resource={display}
      baseUrl={daemonBaseUrl}
      host={host}
      serverName={builtInGeneratedUi ? undefined : display.serverName}
      header={(ready) =>
        builtInGeneratedUi ? (
          // No MCP framing: the host's own action stays out of sight until the
          // card is hovered or focused.
          import.meta.env.MODE !== 'transcript' &&
          retained && (
            <GeneratedUiCardMenu
              // Saved frames may still have Stop in this corner. Host loading
              // and fallback text also need the space above the frame.
              overlay={
                ready &&
                display.html.includes(
                  '<meta name="qwen-generated-ui-menu-corner" content="reserved"',
                )
              }
              getSignal={retained.getSignal}
              resetNotice={t(
                viewStateHost
                  ? 'mcpApp.generatedUi.resetNotice'
                  : 'mcpApp.generatedUi.reopenNotice',
              )}
              onReset={() => {
                pendingCopyRef.current = undefined;
                setEffectOutcome(undefined);
                const viewState = viewStateRef.current;
                // Reset also clears what the card saved; if that fails,
                // the card stays as it is and the bar says so.
                retained.reset(viewState ? () => viewState.clear() : undefined);
              }}
            />
          )
        ) : (
          <>
            <div className={styles.header}>
              <span>MCP App</span>
              <span className={styles.server}>{display.serverName}</span>
              {retained && (
                <Button
                  variant="ghost"
                  size="sm"
                  title={t('mcpApp.generatedUi.reopenNotice')}
                  onClick={() => retained.reset()}
                >
                  {t('mcpApp.generatedUi.reset')}
                </Button>
              )}
            </div>
            {retained?.reopened && (
              <div className={frameStyles.fallback}>
                {t('mcpApp.generatedUi.reopenNotice')}
              </div>
            )}
          </>
        )
      }
    >
      {import.meta.env.MODE !== 'transcript' &&
        (viewStateStatus || effectOutcome) && (
          // The host's own outcomes, which the generated content cannot
          // imitate. Below the frame, so showing one never moves the view. A
          // save that works is only announced to assistive technology.
          <div
            className={
              saveFailed || effectOutcome ? styles.builtInBar : 'sr-only'
            }
          >
            {viewStateStatus && (
              <span
                role="status"
                className={saveFailed ? undefined : 'sr-only'}
                data-generated-ui-save={viewStateStatus}
              >
                {t(`mcpApp.generatedUi.state.${viewStateStatus}`)}
              </span>
            )}
            {effectOutcome && (
              <span
                role="status"
                data-generated-ui-effect={effectOutcome.status}
                data-generated-ui-effect-count={effectOutcome.count}
              >
                {t(`mcpApp.generatedUi.effect.${effectOutcome.status}`, {
                  name: effectOutcome.filename ?? '',
                })}
              </span>
            )}
            {effectOutcome?.status === 'copy-pending' && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => retryCopyRef.current?.()}
              >
                {t('mcpApp.generatedUi.effect.copy')}
              </Button>
            )}
          </div>
        )}
    </McpAppFrame>
  );
}
