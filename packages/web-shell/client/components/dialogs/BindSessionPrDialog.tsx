/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  BindSessionPrDialog as BindSessionPrDialogContent,
  type BindSessionPrDialogProps,
  type SessionPrBindAdapter,
} from './BindSessionPrDialogContent';

// Daemon-free controller, helpers, types and dialog content live in the sibling
// content module so the Managed host can import them without the daemon SDK.
// This module is the Daemon container: it wires `useWorkspace` into the adapter
// and re-exports the shared surface for existing Daemon consumers.
export {
  runSessionPrMetadataUpdate,
  useSessionPrBindController,
  SESSION_PR_UNBIND_FEATURE,
  type BindSessionPrPayload,
  type UnbindSessionPrPayload,
  type SessionPrBindAdapter,
  type BindSessionPrDialogProps,
} from './BindSessionPrDialogContent';

type DaemonBindSessionPrDialogProps = Omit<BindSessionPrDialogProps, 'adapter'>;

/**
 * Bind PR dialog for Daemon sessions. Resolves PRs through the current Daemon
 * workspace. Managed callers import the daemon-free `BindSessionPrDialog` from
 * `./BindSessionPrDialogContent` and supply their own adapter.
 */
export function BindSessionPrDialog(props: DaemonBindSessionPrDialogProps) {
  const { client } = useWorkspace();
  const adapter = useMemo<SessionPrBindAdapter>(() => {
    const ws = props.workspaceCwd
      ? client.workspaceByCwd(props.workspaceCwd)
      : undefined;
    return {
      resolvePullRequest:
        typeof ws?.workspaceGitHubResolvePullRequest === 'function'
          ? (ref: string) => ws!.workspaceGitHubResolvePullRequest!(ref)
          : undefined,
      listPullRequests: ws ? () => ws.workspaceGitHubPullRequests() : undefined,
    };
  }, [client, props.workspaceCwd]);
  return <BindSessionPrDialogContent {...props} adapter={adapter} />;
}
