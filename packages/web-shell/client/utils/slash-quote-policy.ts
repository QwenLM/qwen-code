/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, type RefObject } from 'react';
import { getLocalCommands } from '../constants/localCommands';
import type { ComposerSubmitMetadata } from '../hooks/composer-submission';
import { invokeSlashCommandHandler } from './slash-command-action';

type SlashCommandHandler = (command: {
  command: string;
  args: string;
  input: string;
}) => boolean | void;

type ReportError = (error: unknown, fallback: string) => void;

interface SlashQuotePolicyParams {
  t: Parameters<typeof getLocalCommands>[0];
  connectionCommands?: readonly { name: string }[];
  retainedCommands?: readonly { name: string }[];
  additionalSlashCommands?: readonly { name: string }[];
  composerSkills?: readonly ({ name: string } | string)[];
  hiddenCommands?: ReadonlySet<string>;
  sessionWriteBlockedRef?: { readonly current: boolean };
  connectionRef: {
    readonly current: {
      runtimeStopped?: boolean;
      loadingTranscript?: boolean;
    };
  };
  onSlashCommandRef: { readonly current: SlashCommandHandler | undefined };
  reportError: ReportError;
  blockWhileLoading?: boolean;
}

export function useSlashQuotePolicy(params: SlashQuotePolicyParams) {
  const {
    t,
    connectionCommands,
    retainedCommands,
    additionalSlashCommands,
    composerSkills = [],
    hiddenCommands,
    sessionWriteBlockedRef,
    connectionRef,
    onSlashCommandRef,
    reportError,
    blockWhileLoading = false,
  } = params;
  const reservedSlashCommandNames = useMemo(() => {
    const names = new Set<string>();
    for (const command of getLocalCommands(t, {
      sideTaskAvailable: true,
      artifactsAvailable: true,
      subscriptionAvailable: true,
      sendAvailable: true,
      sendDaemonAvailable: true,
    })) {
      names.add(command.name);
    }
    for (const command of [
      ...(connectionCommands ?? []),
      ...(retainedCommands ?? []),
      ...(additionalSlashCommands ?? []),
    ]) {
      names.add(command.name);
    }
    for (const skill of composerSkills) {
      names.add(typeof skill === 'string' ? skill : skill.name);
    }
    for (const name of hiddenCommands ?? []) names.add(name);
    return [...names];
  }, [
    additionalSlashCommands,
    composerSkills,
    connectionCommands,
    hiddenCommands,
    retainedCommands,
    t,
  ]);
  const resolveSlashCommand = useCallback(
    (input: string) => {
      const connection = connectionRef.current;
      if (
        sessionWriteBlockedRef?.current ||
        connection.runtimeStopped ||
        (blockWhileLoading && connection.loadingTranscript)
      ) {
        return false;
      }
      return invokeSlashCommandHandler(
        input,
        onSlashCommandRef.current,
        reportError,
      );
    },
    [
      blockWhileLoading,
      connectionRef,
      onSlashCommandRef,
      reportError,
      sessionWriteBlockedRef,
    ],
  );
  return { reservedSlashCommandNames, resolveSlashCommand };
}

export function hostSlashCommandHandled(
  metadata: ComposerSubmitMetadata | undefined,
  text: string,
  handlerRef: RefObject<SlashCommandHandler | undefined>,
  reportError: ReportError,
): boolean {
  return metadata?.slashCommandResolved === true
    ? metadata.slashCommandHandled === true
    : invokeSlashCommandHandler(text, handlerRef.current, reportError);
}
