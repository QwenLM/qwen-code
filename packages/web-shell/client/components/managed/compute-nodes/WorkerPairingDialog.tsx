/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCopiedFlash } from '../../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../../utils/clipboard';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/tabs';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes-messages';
import {
  buildLoopbackReverseTunnelCommand,
  buildWorkerEnrollCommand,
  formatCountdownMmSs,
  hasEnrollControlChars,
  hasWindowsEnrollShellSpecials,
  isPairingLoopbackHost,
  isWorkerEnrollCommandError,
  isWorkerGatewayClientError,
  type EnrollmentTokenResponse,
  type LoopbackTunnelGuidance,
  type WorkerGatewayClient,
  type WorkerGatewayNode,
} from './worker-gateway-client';
import { withWorkerTimeout } from './personal-worker-binding';
import { WorkerRegistrationSteps } from './WorkerRegistrationSteps';

const PAIRING_STATUS_POLL_INTERVAL_MS = 2_500;
const PAIRING_STATUS_REQUEST_TIMEOUT_MS = 10_000;

function validGateway(value: string) {
  if (
    hasEnrollControlChars(value) ||
    value.includes('?') ||
    value.includes('#')
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && isPairingLoopbackHost(url.hostname)))
    );
  } catch {
    return false;
  }
}

function validRootPath(value: string) {
  if (hasEnrollControlChars(value)) return false;
  return /^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/])[^\r\n]+$/i.test(value);
}

export interface WorkerPairingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly client: WorkerGatewayClient;
  readonly gatewayOrigin?: string;
  readonly onPairingChanged?: () => void;
  readonly onConnected?: (node: WorkerGatewayNode) => void;
}

export const WorkerPairingDialog = React.forwardRef<
  HTMLDivElement,
  WorkerPairingDialogProps
>(function WorkerPairingDialog(
  { open, onOpenChange, client, gatewayOrigin, onPairingChanged, onConnected },
  ref,
) {
  const copy = useComputeNodesMessages();
  const [activeTab, setActiveTab] = useState('enrollment');
  const [manualServer, setManualServer] = useState<string>();
  const [discoveredGatewayOrigin, setDiscoveredGatewayOrigin] = useState<
    string | null
  >(null);
  const server =
    manualServer ??
    discoveredGatewayOrigin ??
    (gatewayOrigin || client.baseUrl);
  const [root, setRoot] = useState('');
  const [lookupError, setLookupError] = useState<
    'invalid' | 'unsupported' | 'transient' | null
  >(null);
  const [registered, setRegistered] = useState(false);

  const [userCodeInput, setUserCodeInput] = useState('');
  const [approveDisplayName, setApproveDisplayName] = useState('');
  const [approveBusy, setApproveBusy] = useState<'approve' | 'deny' | null>(
    null,
  );
  const [approveFeedback, setApproveFeedback] = useState<string | null>(null);
  const [approveError, setApproveError] = useState<string | null>(null);

  const [enrollName, setEnrollName] = useState('');
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<EnrollmentTokenResponse | null>(
    null,
  );
  const [enrollError, setEnrollError] = useState<string | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const resultRef = useRef<HTMLDivElement>(null);
  const [tokenCopied, flashTokenCopied] = useCopiedFlash();
  const [cmdCopied, flashCmdCopied] = useCopiedFlash();
  const [tunnelCopied, flashTunnelCopied] = useCopiedFlash();
  const enrollmentExpired =
    enrollment !== null &&
    (nowMs >= enrollment.expiresAt || lookupError === 'invalid');
  const canRetry =
    lookupError === 'transient' ||
    (lookupError === 'unsupported' && (!enrollmentExpired || registered));

  const [source, setSource] = useState({ open, client, gatewayOrigin });
  if (
    source.open !== open ||
    source.client !== client ||
    source.gatewayOrigin !== gatewayOrigin
  ) {
    setSource({ open, client, gatewayOrigin });
    setManualServer(undefined);
    setDiscoveredGatewayOrigin(null);
    setEnrollment(null);
    setEnrollError(null);
    setEnrollBusy(false);
    setLookupError(null);
    setRegistered(false);
  }

  const enrollmentRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setEnrollBusy(false);
    setEnrollError(null);
    return () => {
      enrollmentRequest.current?.abort();
      enrollmentRequest.current = null;
    };
  }, [source, manualServer]);

  const serverEdited = manualServer !== undefined;
  useEffect(() => {
    if (!open || serverEdited || !client.getGatewayPublicUrl) return;
    const controller = new AbortController();
    void client
      .getGatewayPublicUrl(controller.signal)
      .then((origin) => {
        if (controller.signal.aborted || !origin) return;
        setDiscoveredGatewayOrigin(origin);
      })
      .catch(() => {
        // Best-effort discovery; fall back to gatewayOrigin / client.baseUrl.
      });
    return () => controller.abort();
  }, [open, client, gatewayOrigin, serverEdited]);

  useEffect(() => {
    if (open && enrollment) resultRef.current?.focus();
  }, [open, enrollment]);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    if (!enrollment || enrollmentExpired) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, enrollment, enrollmentExpired]);

  useEffect(() => {
    if (!open || !enrollment || lookupError || !onConnected) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const poll = async () => {
      const requestController = new AbortController();
      let rejectAborted: ((reason?: unknown) => void) | undefined;
      const abortedPromise = new Promise<never>((_, reject) => {
        rejectAborted = reject;
      });
      const abortRequest = () => {
        requestController.abort();
        rejectAborted?.(new Error('Worker pairing status request aborted'));
      };
      if (signal.aborted) {
        abortRequest();
      } else {
        signal.addEventListener('abort', abortRequest, { once: true });
      }
      let timeoutId: number | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = window.setTimeout(() => {
            requestController.abort();
            reject(new Error('Worker pairing status request timed out'));
          }, PAIRING_STATUS_REQUEST_TIMEOUT_MS);
        });
        const node = await Promise.race([
          client.getPairingNode(enrollment.pairingId, requestController.signal),
          timeoutPromise,
          abortedPromise,
        ]);
        if (signal.aborted) return;
        if (
          node?.online &&
          node.status === 'ACTIVE' &&
          !node.draining &&
          node.allowedRoots.length > 0
        ) {
          onConnected(node);
          return;
        }
        if (node) setRegistered(true);
        timer = window.setTimeout(
          () => void poll(),
          PAIRING_STATUS_POLL_INTERVAL_MS,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (isWorkerGatewayClientError(error)) {
          if (
            error.status === 410 ||
            (error.isNotFound &&
              error.code === 'personal_worker_pairing_not_found')
          ) {
            setLookupError('invalid');
            return;
          }
          if (error.isUnsupported) {
            setLookupError('unsupported');
            return;
          }
        }
        setLookupError('transient');
      } finally {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        signal.removeEventListener('abort', abortRequest);
      }
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, enrollment, enrollmentExpired, lookupError, client, onConnected]);

  const handleCopy = useCallback(async (text: string, onFlash: () => void) => {
    try {
      await writeClipboardText(text);
      onFlash();
    } catch (error) {
      warnClipboardWriteFailure(error);
    }
  }, []);

  const handleApproveCode = async () => {
    const cleanCode = userCodeInput.trim();
    if (!cleanCode) return;
    setApproveBusy('approve');
    setApproveError(null);
    setApproveFeedback(null);
    try {
      const approved = await client.approveDeviceCode({
        userCode: cleanCode,
        ...(approveDisplayName.trim()
          ? { displayName: approveDisplayName.trim() }
          : {}),
      });
      setApproveFeedback(copy.pairingApprovedFeedback(approved.displayName));
      onPairingChanged?.();
    } catch (error) {
      setApproveError(formatWorkerGatewayError(error, copy));
    } finally {
      setApproveBusy(null);
    }
  };

  const handleDenyCode = async () => {
    const cleanCode = userCodeInput.trim();
    if (!cleanCode) return;
    setApproveBusy('deny');
    setApproveError(null);
    setApproveFeedback(null);
    try {
      await client.denyDeviceCode(cleanCode);
      setApproveFeedback(copy.pairingDeniedFeedback);
    } catch (error) {
      setApproveError(formatWorkerGatewayError(error, copy));
    } finally {
      setApproveBusy(null);
    }
  };

  const handleGenerateEnrollment = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (enrollBusy) return;
    const preflightOrigin = server.trim();
    if (
      !validGateway(preflightOrigin) ||
      !validRootPath(root.trim()) ||
      hasWindowsEnrollShellSpecials(root.trim(), preflightOrigin)
    ) {
      setEnrollError(copy.invalidSettings);
      return;
    }
    setLookupError(null);
    setRegistered(false);
    setEnrollBusy(true);
    setEnrollError(null);
    const controller = new AbortController();
    enrollmentRequest.current = controller;
    try {
      const issued = await withWorkerTimeout(controller.signal, (signal) =>
        client.createEnrollmentToken(
          enrollName.trim() || undefined,
          signal,
          serverEdited ? 'manual' : 'default',
        ),
      );
      if (controller.signal.aborted) return;
      const targetOrigin = serverEdited
        ? preflightOrigin
        : issued.gatewayOrigin || preflightOrigin;
      try {
        buildWorkerEnrollCommand(
          issued.enrollmentToken,
          targetOrigin,
          root.trim(),
        );
      } catch (error) {
        setEnrollError(
          isWorkerEnrollCommandError(error) && error.reason === 'arguments'
            ? copy.invalidSettings
            : copy.invalidEnrollmentToken,
        );
        return;
      }
      setEnrollment({ ...issued, gatewayOrigin: targetOrigin });
      setNowMs(Date.now());
    } catch (error) {
      if (!controller.signal.aborted) {
        setEnrollError(
          error instanceof DOMException && error.name === 'TimeoutError'
            ? copy.errTimeout
            : formatWorkerGatewayError(error, copy),
        );
      }
    } finally {
      if (enrollmentRequest.current === controller) {
        enrollmentRequest.current = null;
        setEnrollBusy(false);
      }
    }
  };

  const resolvedOrigin = enrollment?.gatewayOrigin ?? server.trim();
  const setupTunnelGuidance = buildLoopbackReverseTunnelCommand(server);
  const activeTunnelGuidance =
    buildLoopbackReverseTunnelCommand(resolvedOrigin);
  const invalidSettings = enrollError === copy.invalidSettings;
  let enrollCommand = '';
  if (enrollment && !enrollmentExpired && !registered) {
    try {
      enrollCommand = buildWorkerEnrollCommand(
        enrollment.enrollmentToken,
        resolvedOrigin,
        root.trim(),
      );
    } catch {
      enrollCommand = '';
    }
  }

  const renderLoopbackTunnelGuidance = (guidance: LoopbackTunnelGuidance) => (
    <div
      data-testid="loopback-tunnel-guidance"
      className="min-w-0 space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {copy.loopbackTunnelTitle}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void handleCopy(guidance.command, flashTunnelCopied)}
        >
          {tunnelCopied ? copy.copied : copy.loopbackTunnelCopyCommand}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {copy.loopbackTunnelDescription(guidance.port)}
      </p>
      <pre
        data-testid="loopback-tunnel-command"
        className="min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded bg-background p-2 font-mono text-xs text-foreground ring-1 ring-border"
      >
        <code>{guidance.command}</code>
      </pre>
    </div>
  );

  let status = registered ? copy.waitingForConnection : copy.waitingForWorker;
  if (canRetry) {
    status = copy.checkFailed;
  } else if (lookupError === 'invalid' && registered) {
    status = copy.pairingInvalid;
  } else if (enrollmentExpired && !registered) {
    status = copy.pairingExpired;
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={ref}
        data-testid="worker-pairing-dialog"
        className="sm:max-w-xl"
      >
        <DialogHeader className="min-w-0">
          <DialogTitle>{copy.pairingTitle}</DialogTitle>
          <DialogDescription
            className={
              activeTab === 'device-code' || enrollment ? 'sr-only' : undefined
            }
          >
            {copy.pairingDescription}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={setActiveTab}
          className="min-w-0 w-full"
        >
          {!enrollment && (
            <TabsList className="w-full">
              <TabsTrigger
                value="enrollment"
                className="flex-1"
                disabled={approveBusy !== null}
              >
                {copy.pairingTabEnrollmentToken}
              </TabsTrigger>
              <TabsTrigger
                value="device-code"
                className="flex-1"
                disabled={enrollBusy}
              >
                {copy.pairingTabDeviceCode}
              </TabsTrigger>
            </TabsList>
          )}

          <TabsContent value="device-code" className="mt-3 min-w-0 space-y-3">
            <p className="text-xs text-muted-foreground">
              {copy.pairingDeviceCodeHint}
            </p>
            {activeTunnelGuidance &&
              renderLoopbackTunnelGuidance(activeTunnelGuidance)}
            <section className="space-y-2.5 rounded-lg border border-border p-3">
              <h4 className="text-xs font-semibold text-foreground">
                {copy.pairingApproveSectionTitle}
              </h4>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="worker-pairing-user-code">
                    {copy.pairingUserCodeLabel}
                  </Label>
                  <Input
                    id="worker-pairing-user-code"
                    value={userCodeInput}
                    onChange={(event) =>
                      setUserCodeInput(event.target.value.toUpperCase())
                    }
                    placeholder={copy.pairingUserCodePlaceholder}
                    className="font-mono tracking-wider"
                    autoComplete="off"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="worker-pairing-display-name">
                    {copy.pairingDisplayNameLabel}
                  </Label>
                  <Input
                    id="worker-pairing-display-name"
                    value={approveDisplayName}
                    onChange={(event) =>
                      setApproveDisplayName(event.target.value)
                    }
                    placeholder={copy.pairingDisplayNamePlaceholder}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={approveBusy !== null || !userCodeInput.trim()}
                  onClick={() => void handleApproveCode()}
                >
                  {approveBusy === 'approve'
                    ? copy.pairingApproving
                    : copy.pairingApprove}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={approveBusy !== null || !userCodeInput.trim()}
                  onClick={() => void handleDenyCode()}
                >
                  {approveBusy === 'deny'
                    ? copy.pairingDenying
                    : copy.pairingDeny}
                </Button>
              </div>
              {approveFeedback && (
                <p
                  role="status"
                  data-testid="pairing-approval-feedback"
                  className="rounded border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-foreground"
                >
                  {approveFeedback}
                </p>
              )}
              {approveError && (
                <p
                  role="alert"
                  className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                >
                  {approveError}
                </p>
              )}
            </section>
          </TabsContent>

          <TabsContent value="enrollment" className="mt-3 min-w-0 space-y-3">
            <div className="pb-2">
              <WorkerRegistrationSteps step={enrollment ? 2 : 1} />
            </div>
            {!enrollment && (
              <form
                onSubmit={(event) => void handleGenerateEnrollment(event)}
                className="space-y-3"
              >
                <fieldset disabled={enrollBusy} className="min-w-0 space-y-3">
                  <div className="space-y-1">
                    <Label htmlFor="worker-enrollment-name">
                      {copy.pairingDisplayNameLabel}
                    </Label>
                    <Input
                      id="worker-enrollment-name"
                      value={enrollName}
                      onChange={(event) => setEnrollName(event.target.value)}
                      placeholder={copy.pairingDisplayNamePlaceholder}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="worker-enrollment-root">
                      {copy.workspacePathLabel}
                    </Label>
                    <Input
                      id="worker-enrollment-root"
                      required
                      value={root}
                      onChange={(event) => setRoot(event.target.value)}
                      placeholder={copy.workspacePathPlaceholder}
                      aria-invalid={invalidSettings || undefined}
                      aria-describedby={
                        invalidSettings ? 'worker-enrollment-error' : undefined
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="worker-enrollment-server">
                      {copy.gatewayAddress}
                    </Label>
                    <Input
                      id="worker-enrollment-server"
                      required
                      type="url"
                      value={server}
                      onChange={(event) => setManualServer(event.target.value)}
                      placeholder="https://gateway.example.com"
                      aria-invalid={invalidSettings || undefined}
                      aria-describedby={
                        invalidSettings
                          ? 'worker-server-hint worker-enrollment-error'
                          : 'worker-server-hint'
                      }
                    />
                    <p
                      id="worker-server-hint"
                      className="text-xs text-muted-foreground"
                    >
                      {copy.gatewayHint}
                    </p>
                    {setupTunnelGuidance &&
                      renderLoopbackTunnelGuidance(setupTunnelGuidance)}
                  </div>
                </fieldset>
                <Button
                  type="submit"
                  size="sm"
                  disabled={enrollBusy || !root.trim() || !server.trim()}
                >
                  {enrollBusy
                    ? copy.enrollmentGenerating
                    : copy.enrollmentGenerate}
                </Button>
                {enrollError && (
                  <p
                    id="worker-enrollment-error"
                    role="alert"
                    className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                  >
                    {enrollError}
                  </p>
                )}
              </form>
            )}

            {enrollment && (
              <div
                ref={resultRef}
                tabIndex={-1}
                data-testid="enrollment-token-result"
                className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
              >
                {enrollCommand && (
                  <>
                    <p className="text-xs text-muted-foreground">
                      {copy.enrollmentTokenDescription}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {copy.pairingExpiresIn(
                          formatCountdownMmSs(enrollment.expiresAt, nowMs),
                        )}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void handleCopy(
                            enrollment.enrollmentToken,
                            flashTokenCopied,
                          )
                        }
                      >
                        {tokenCopied ? copy.copied : copy.enrollmentCopyToken}
                      </Button>
                    </div>

                    {activeTunnelGuidance &&
                      renderLoopbackTunnelGuidance(activeTunnelGuidance)}

                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground">
                          {copy.enrollmentCommandLabel}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() =>
                            void handleCopy(enrollCommand, flashCmdCopied)
                          }
                        >
                          {cmdCopied ? copy.copied : copy.enrollmentCopyCommand}
                        </Button>
                      </div>
                      <pre
                        data-testid="enrollment-command-value"
                        className="min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded bg-background p-2 font-mono text-xs text-foreground ring-1 ring-border"
                      >
                        <code>{enrollCommand}</code>
                      </pre>
                    </div>
                  </>
                )}
                <p role="status" className="text-sm">
                  {status}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEnrollment(null)}
                  >
                    {copy.editSettings}
                  </Button>
                  {canRetry && (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setLookupError(null)}
                    >
                      {copy.retry}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {copy.close}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
