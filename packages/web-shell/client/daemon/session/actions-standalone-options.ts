/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import {
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  type DaemonClient,
  type DaemonSessionClient,
  type DaemonStandaloneSessionOptions,
} from '@qwen-code/sdk/daemon';
import { withActionTimeout } from '../timing.js';
import { extractStandaloneOptionsError, mapProviderStatus } from './mappers.js';
import type { DaemonConnectionState } from './types.js';

export function canRefreshStandaloneDraftModels(
  session: DaemonSessionClient | undefined,
  connection: DaemonConnectionState,
): boolean {
  return (
    !session &&
    !connection.sessionId &&
    connection.sessionContext?.kind === 'standalone' &&
    connection.status === 'connected' &&
    Boolean(
      connection.capabilities?.features.includes(
        STANDALONE_SESSION_OPTIONS_CAPABILITY,
      ),
    )
  );
}

/**
 * A transient `/standalone/session-options` failure must not drop the catalog
 * a draft already loaded (#23829): keeping the models and their selection is
 * what leaves the picker usable while the error alert offers a retry.
 */
export function retainStandaloneDraftCatalog(
  state: Pick<
    DaemonConnectionState,
    'models' | 'currentModel' | 'currentMode' | 'contextWindow'
  >,
) {
  return {
    models: state.models,
    currentModel: state.currentModel,
    currentMode: state.currentMode,
    contextWindow: state.contextWindow,
  };
}

export async function refreshStandaloneDraftModels(input: {
  client: DaemonClient;
  sessionRef: { current: DaemonSessionClient | undefined };
  getClient?: () => DaemonClient | undefined;
  getConnection: () => DaemonConnectionState;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
}): Promise<void> {
  const { client, sessionRef, getClient, getConnection, setConnection } = input;
  const isCurrentStandalone = (current = getConnection()) =>
    !sessionRef.current &&
    !current.sessionId &&
    current.sessionContext?.kind === 'standalone' &&
    current.status === 'connected' &&
    getClient?.() === client;

  let standaloneOptions: DaemonStandaloneSessionOptions;
  try {
    standaloneOptions = await withActionTimeout(
      client.getStandaloneSessionOptions(),
      'Reload models timed out',
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setConnection((current) =>
      isCurrentStandalone(current)
        ? {
            ...current,
            standaloneSession: {
              ...current.standaloneSession,
              optionsError: message,
            },
          }
        : current,
    );
    throw error;
  }

  if (!isCurrentStandalone()) return;
  const providerModelStatus = mapProviderStatus(standaloneOptions);
  const optionsError = extractStandaloneOptionsError(standaloneOptions);
  setConnection((current) => {
    if (!isCurrentStandalone(current)) return current;
    const nextStandalone = current.standaloneSession
      ? { ...current.standaloneSession }
      : {};
    if (optionsError) {
      nextStandalone.optionsError = optionsError;
    } else {
      delete nextStandalone.optionsError;
    }
    const hasStandaloneFields = Object.keys(nextStandalone).length > 0;
    const nextModels =
      providerModelStatus.models.length > 0 || !optionsError
        ? providerModelStatus.models
        : current.models;
    const nextCurrentModel =
      current.currentModel &&
      nextModels?.some((model) => model.id === current.currentModel)
        ? current.currentModel
        : (providerModelStatus.currentModel ??
          (optionsError ? current.currentModel : undefined));
    const nextContextWindow =
      nextModels?.find((model) => model.id === nextCurrentModel)
        ?.contextWindow ??
      providerModelStatus.contextWindow ??
      (optionsError ? current.contextWindow : undefined);
    return {
      ...current,
      standaloneSession: hasStandaloneFields ? nextStandalone : undefined,
      models: nextModels,
      currentModel: nextCurrentModel,
      currentMode: current.currentMode ?? providerModelStatus.currentMode,
      contextWindow: nextContextWindow,
    };
  });
  if (optionsError) {
    throw new Error(optionsError);
  }
}
