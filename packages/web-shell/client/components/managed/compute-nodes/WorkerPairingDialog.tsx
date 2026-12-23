/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { useCopiedFlash } from '../../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../../utils/clipboard';
import { Badge } from '../../ui/badge';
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
  buildWorkerEnrollCommand,
  formatCountdownMmSs,
  type DeviceCodePollResponse,
  type DeviceCodeStartResponse,
  type EnrollmentTokenResponse,
  type WorkerGatewayClient,
} from './worker-gateway-client';

export interface WorkerPairingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly client: WorkerGatewayClient;
  readonly gatewayOrigin?: string;
  readonly onNodePaired?: (nodeId?: string) => void;
}

function pollBadgeVariant(
  status: DeviceCodePollResponse['status'],
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'approved') return 'default';
  if (status === 'denied' || status === 'expired') return 'destructive';
  return 'secondary';
}

export const WorkerPairingDialog = React.forwardRef<
  HTMLDivElement,
  WorkerPairingDialogProps
>(function WorkerPairingDialog(
  { open, onOpenChange, client, gatewayOrigin, onNodePaired },
  ref,
) {
  const copy = useComputeNodesMessages();
  const [activeTab, setActiveTab] = useState<'device-code' | 'enrollment'>(
    'device-code',
  );

  // Approve / Deny existing user code state
  const [userCodeInput, setUserCodeInput] = useState('');
  const [approveDisplayName, setApproveDisplayName] = useState('');
  const [approveBusy, setApproveBusy] = useState<'approve' | 'deny' | null>(
    null,
  );
  const [approveFeedback, setApproveFeedback] = useState<string | null>(null);
  const [approveError, setApproveError] = useState<string | null>(null);

  // Browser-initiated Device Code session + polling state
  const [startBusy, setStartBusy] = useState(false);
  const [session, setSession] = useState<DeviceCodeStartResponse | null>(null);
  const [pollResult, setPollResult] = useState<DeviceCodePollResponse | null>(
    null,
  );
  const [pollBusy, setPollBusy] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // Enrollment token state
  const [enrollName, setEnrollName] = useState('');
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<EnrollmentTokenResponse | null>(
    null,
  );
  const [enrollError, setEnrollError] = useState<string | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [codeCopied, flashCodeCopied] = useCopiedFlash();
  const [tokenCopied, flashTokenCopied] = useCopiedFlash();
  const [cmdCopied, flashCmdCopied] = useCopiedFlash();

  const abortRef = useRef<AbortController | null>(null);
  const notifiedNodeRef = useRef<string | null>(null);
  const sessionStatus = pollResult?.status ?? 'pending';
  const sessionExpired = session !== null && nowMs >= session.expiresAt;
  const enrollmentExpired =
    enrollment !== null && nowMs >= enrollment.expiresAt;

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setNowMs(Date.now());
    const hasActiveCountdown =
      (session !== null && sessionStatus === 'pending') || enrollment !== null;
    if (!hasActiveCountdown) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, session, sessionStatus, enrollment]);

  const handleCopy = useCallback(async (text: string, onFlash: () => void) => {
    try {
      await writeClipboardText(text);
      onFlash();
    } catch (error) {
      warnClipboardWriteFailure(error);
    }
  }, []);

  const runPollOnce = useCallback(
    async (deviceCode: string) => {
      setPollBusy(true);
      setSessionError(null);
      const controller = new AbortController();
      abortRef.current?.abort();
      abortRef.current = controller;
      try {
        const result = await client.pollDeviceCode(
          deviceCode,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setPollResult(result);
        if (
          result.status === 'approved' &&
          result.nodeId &&
          notifiedNodeRef.current !== result.nodeId
        ) {
          notifiedNodeRef.current = result.nodeId;
          onNodePaired?.(result.nodeId);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setSessionError(formatWorkerGatewayError(error, copy));
      } finally {
        if (!controller.signal.aborted) setPollBusy(false);
      }
    },
    [client, copy, onNodePaired],
  );

  // Automatic polling while a browser-started device code is pending and unexpired.
  useEffect(() => {
    if (!open || !session) return;
    if (sessionStatus !== 'pending' || sessionExpired) return;
    const intervalMs = Math.max(1, session.pollIntervalSeconds) * 1000;
    const timer = window.setInterval(() => {
      void runPollOnce(session.deviceCode);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [open, session, sessionStatus, sessionExpired, runPollOnce]);

  const handleApproveCode = async (
    targetCode: string,
    targetDisplayName?: string,
  ) => {
    const cleanCode = targetCode.trim();
    if (!cleanCode) return;
    setApproveBusy('approve');
    setApproveError(null);
    setApproveFeedback(null);
    try {
      const approved = await client.approveDeviceCode({
        userCode: cleanCode,
        ...(targetDisplayName?.trim()
          ? { displayName: targetDisplayName.trim() }
          : {}),
      });
      setApproveFeedback(copy.pairingApprovedFeedback(approved.displayName));
      if (session && session.userCode === cleanCode) {
        await runPollOnce(session.deviceCode);
      } else {
        onNodePaired?.();
      }
    } catch (error) {
      setApproveError(formatWorkerGatewayError(error, copy));
    } finally {
      setApproveBusy(null);
    }
  };

  const handleDenyCode = async (targetCode: string) => {
    const cleanCode = targetCode.trim();
    if (!cleanCode) return;
    setApproveBusy('deny');
    setApproveError(null);
    setApproveFeedback(null);
    try {
      await client.denyDeviceCode(cleanCode);
      setApproveFeedback(copy.pairingDeniedFeedback);
      if (session && session.userCode === cleanCode) {
        await runPollOnce(session.deviceCode);
      }
    } catch (error) {
      setApproveError(formatWorkerGatewayError(error, copy));
    } finally {
      setApproveBusy(null);
    }
  };

  const handleStartDeviceCode = async () => {
    setStartBusy(true);
    setSessionError(null);
    setPollResult(null);
    notifiedNodeRef.current = null;
    try {
      const started = await client.startDeviceCode({
        ...(approveDisplayName.trim()
          ? { displayName: approveDisplayName.trim() }
          : {}),
        protocolVersion: 1,
      });
      setSession(started);
      setNowMs(Date.now());
    } catch (error) {
      setSessionError(formatWorkerGatewayError(error, copy));
    } finally {
      setStartBusy(false);
    }
  };

  const handleGenerateEnrollment = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    setEnrollBusy(true);
    setEnrollError(null);
    try {
      const issued = await client.createEnrollmentToken(
        enrollName.trim() || undefined,
      );
      setEnrollment(issued);
      setNowMs(Date.now());
    } catch (error) {
      setEnrollError(formatWorkerGatewayError(error, copy));
    } finally {
      setEnrollBusy(false);
    }
  };

  const resolvedOrigin = gatewayOrigin || client.baseUrl || undefined;
  const enrollCommand = enrollment
    ? buildWorkerEnrollCommand(enrollment.enrollmentToken, resolvedOrigin)
    : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={ref}
        data-testid="worker-pairing-dialog"
        className="sm:max-w-xl"
      >
        <DialogHeader className="min-w-0">
          <DialogTitle>{copy.pairingTitle}</DialogTitle>
          <DialogDescription>{copy.pairingDescription}</DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) =>
            setActiveTab(value as 'device-code' | 'enrollment')
          }
          className="min-w-0 w-full"
        >
          <TabsList className="w-full">
            <TabsTrigger value="device-code" className="flex-1">
              {copy.pairingTabDeviceCode}
            </TabsTrigger>
            <TabsTrigger value="enrollment" className="flex-1">
              {copy.pairingTabEnrollmentToken}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="device-code" className="mt-3 min-w-0 space-y-4">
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
                  onClick={() =>
                    void handleApproveCode(userCodeInput, approveDisplayName)
                  }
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
                  onClick={() => void handleDenyCode(userCodeInput)}
                >
                  {approveBusy === 'deny'
                    ? copy.pairingDenying
                    : copy.pairingDeny}
                </Button>
              </div>
              {approveFeedback && (
                <p
                  role="status"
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

            <section className="space-y-2.5 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-foreground">
                  {copy.pairingGenerateSectionTitle}
                </h4>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={startBusy}
                  onClick={() => void handleStartDeviceCode()}
                >
                  {startBusy
                    ? copy.pairingStarting
                    : copy.pairingStartDeviceCode}
                </Button>
              </div>

              {sessionError && (
                <p
                  role="alert"
                  className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                >
                  {sessionError}
                </p>
              )}

              {session && (
                <div
                  data-testid="device-code-session-panel"
                  className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <code
                        data-testid="device-code-value"
                        className="rounded bg-background px-2.5 py-1 font-mono text-base font-semibold tracking-widest text-foreground ring-1 ring-border"
                      >
                        {session.userCode}
                      </code>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={copy.copy}
                        onClick={() =>
                          void handleCopy(session.userCode, flashCodeCopied)
                        }
                      >
                        {codeCopied ? (
                          <CheckIcon className="size-3.5" />
                        ) : (
                          <CopyIcon className="size-3.5" />
                        )}
                        <span>{codeCopied ? copy.copied : copy.copy}</span>
                      </Button>
                    </div>
                    <Badge variant={pollBadgeVariant(sessionStatus)}>
                      {copy.pairingPollStatus(
                        sessionExpired && sessionStatus === 'pending'
                          ? 'expired'
                          : sessionStatus,
                      )}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span
                      data-testid="device-code-countdown"
                      className="tabular-nums"
                    >
                      {sessionExpired
                        ? copy.pairingExpired
                        : copy.pairingExpiresIn(
                            formatCountdownMmSs(session.expiresAt, nowMs),
                          )}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {sessionStatus === 'pending' && !sessionExpired && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={approveBusy !== null}
                            onClick={() =>
                              void handleApproveCode(
                                session.userCode,
                                approveDisplayName,
                              )
                            }
                          >
                            {copy.pairingApprove}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={approveBusy !== null}
                            onClick={() =>
                              void handleDenyCode(session.userCode)
                            }
                          >
                            {copy.pairingDeny}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={pollBusy}
                            onClick={() => void runPollOnce(session.deviceCode)}
                          >
                            {pollBusy
                              ? copy.pairingPolling
                              : copy.pairingPollNow}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {pollResult?.status === 'approved' && pollResult.nodeId && (
                    <p
                      role="status"
                      data-testid="device-code-paired-result"
                      className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground"
                    >
                      {copy.pairingPairedNode(
                        pollResult.nodeId,
                        pollResult.displayName,
                      )}
                    </p>
                  )}
                </div>
              )}
            </section>
          </TabsContent>

          <TabsContent value="enrollment" className="mt-3 min-w-0 space-y-3">
            <form
              onSubmit={(event) => void handleGenerateEnrollment(event)}
              className="space-y-3 rounded-lg border border-border p-3"
            >
              <p className="text-xs text-muted-foreground">
                {copy.enrollmentTokenDescription}
              </p>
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
              <Button type="submit" size="sm" disabled={enrollBusy}>
                {enrollBusy
                  ? copy.enrollmentGenerating
                  : copy.enrollmentGenerate}
              </Button>
              {enrollError && (
                <p
                  role="alert"
                  className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                >
                  {enrollError}
                </p>
              )}
            </form>

            {enrollment && (
              <div
                data-testid="enrollment-token-result"
                className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {copy.enrollmentTokenLabel}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {enrollmentExpired
                      ? copy.pairingExpired
                      : copy.pairingExpiresIn(
                          formatCountdownMmSs(enrollment.expiresAt, nowMs),
                        )}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code
                    data-testid="enrollment-token-value"
                    className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1.5 font-mono text-xs text-foreground ring-1 ring-border"
                  >
                    {enrollment.enrollmentToken}
                  </code>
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

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {copy.enrollmentCommandLabel}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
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
