/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';

export const HOSTED_BROKER_METHODS = [
  'toolMeasurements',
  'releaseToolMeasurements',
  'fileHistory',
  'authorizeLifecycle',
  'readWorkspaceContext',
  'warm',
  'resolveCapabilities',
  'acquire',
  'prepare',
  'prepareV3',
  'execute',
  'executeV3',
  'acknowledgeV3',
  'cancel',
  'release',
  'releaseMount',
  'registerPublisher',
  'acknowledge',
  'backgroundProcessStatus',
  'status',
  'monitorControl',
] as const;

export interface HostedBrokerMock {
  capabilityDigest: string;
  backgroundWork?: boolean;
  runtime?: { bindingId: string; generation: string };
  toolMeasurements: Mock;
  releaseToolMeasurements: Mock;
  fileHistory: Mock;
  authorizeLifecycle: Mock;
  readWorkspaceContext: Mock;
  warm: Mock;
  resolveCapabilities: Mock;
  acquire: Mock;
  prepare: Mock;
  prepareV3: Mock;
  execute: Mock;
  executeV3: Mock;
  acknowledgeV3: Mock;
  cancel: Mock;
  release: Mock;
  releaseMount: Mock;
  registerPublisher: Mock;
  acknowledge: Mock;
  backgroundProcessStatus: Mock;
  status: Mock;
  monitorControl: Mock;
}

export interface HostedEnablementFlags {
  childRun: boolean;
  monitorRun: boolean;
}

export async function mockHostedWorkspaceBroker(
  importOriginal: () => Promise<typeof import('../hosted-workspace-broker.js')>,
  broker: HostedBrokerMock,
) {
  return {
    ...(await importOriginal()),
    HostedWorkspaceBroker: class {
      readonly runtimeSessionId = 'prompt';
      readonly capabilityDigest = broker.capabilityDigest;
      readonly backgroundWork = broker.backgroundWork;
      readonly runtime = broker.runtime;
      claim?: string;
      mountClaim = () => this.claim;
      toolMeasurements = broker.toolMeasurements;
      releaseToolMeasurements = broker.releaseToolMeasurements;
      fileHistory = broker.fileHistory;
      authorizeLifecycle = broker.authorizeLifecycle;
      readWorkspaceContext = broker.readWorkspaceContext;
      warm = broker.warm;
      resolveCapabilities = broker.resolveCapabilities;
      acquire = (...args: unknown[]) => {
        this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
        return broker.acquire(...args);
      };
      prepare = broker.prepare;
      prepareV3 = broker.prepareV3;
      execute = broker.execute;
      executeV3 = broker.executeV3;
      acknowledgeV3 = broker.acknowledgeV3;
      cancel = broker.cancel;
      release = broker.release;
      releaseMount = broker.releaseMount;
      registerPublisher = broker.registerPublisher;
      acknowledge = broker.acknowledge;
      backgroundProcessStatus = broker.backgroundProcessStatus;
      status = broker.status;
      monitorControl = broker.monitorControl;
    },
  };
}

export async function mockManagedSessionRecords(
  importOriginal: () => Promise<
    typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
  >,
  enablement: HostedEnablementFlags,
) {
  const actual = await importOriginal();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (
      domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
    ) => {
      if (domain === 'monitor_run' && !enablement.monitorRun) {
        throw new actual.ManagedSessionRecordError(
          'domain monitor_run is registered but not enabled for submission.',
        );
      }
      actual.assertManagedSessionDomainEnabled(domain);
    },
    assertManagedSessionChildRunKindEnabled: (kind: string) => {
      if (kind === 'shell' && !enablement.childRun) {
        throw new actual.ManagedSessionRecordError(
          'domain child_run kind shell is registered but not enabled for submission.',
        );
      }
      actual.assertManagedSessionChildRunKindEnabled(kind);
    },
  };
}
