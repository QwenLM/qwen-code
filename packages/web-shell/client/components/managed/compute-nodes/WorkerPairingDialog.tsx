/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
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
  buildWorkerEnrollCommand,
  formatCountdownMmSs,
  type EnrollmentTokenResponse,
  type WorkerGatewayClient,
} from './worker-gateway-client';

export interface WorkerPairingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly client: WorkerGatewayClient;
  readonly gatewayOrigin?: string;
  readonly onPairingChanged?: () => void;
}

export const WorkerPairingDialog = React.forwardRef<
  HTMLDivElement,
  WorkerPairingDialogProps
>(function WorkerPairingDialog(
  { open, onOpenChange, client, gatewayOrigin, onPairingChanged },
  ref,
) {
  const copy = useComputeNodesMessages();
  const [activeTab, setActiveTab] = useState<'device-code' | 'enrollment'>(
    'device-code',
  );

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
  const [tokenCopied, flashTokenCopied] = useCopiedFlash();
  const [cmdCopied, flashCmdCopied] = useCopiedFlash();
  const enrollmentExpired =
    enrollment !== null && nowMs >= enrollment.expiresAt;

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    if (!enrollment || enrollmentExpired) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, enrollment, enrollmentExpired]);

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

  const resolvedOrigin =
    enrollment?.gatewayOrigin || gatewayOrigin || client.baseUrl || undefined;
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

          <TabsContent value="device-code" className="mt-3 min-w-0 space-y-3">
            <p className="text-xs text-muted-foreground">
              {copy.pairingDeviceCodeHint}
            </p>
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
