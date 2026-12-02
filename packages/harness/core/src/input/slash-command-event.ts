/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoreToolCallStatus } from '../tool-executor/types.js';

export type SlashCommandSource =
  | 'typed'
  | 'menu'
  | 'suggestion'
  | 'programmatic';
export interface SlashCommandEvent {
  'event.name': 'slash_command';
  'event.timestamp': string;
  command: string;
  subcommand?: string;
  status?: SlashCommandStatus;
  extension_id?: string;
  duration_ms?: number;
  source?: SlashCommandSource;
  is_alias?: boolean;
  command_invocation_id?: string;
  command_schema_version?: 2;
  command_kind?: string;
  command_scope?: string;
  command_action_type?: string;
  result_kind?: string;
  error_class?: string;
  error_origin?: string;
}

export function makeSlashCommandEvent({
  command,
  subcommand,
  status,
  extension_id,
  duration_ms,
  source,
  is_alias,
  command_invocation_id,
  command_schema_version,
  command_kind,
  command_scope,
  command_action_type,
  result_kind,
  error_class,
  error_origin,
}: Omit<
  SlashCommandEvent,
  'event.name' | 'event.timestamp'
>): SlashCommandEvent {
  return {
    'event.name': 'slash_command',
    'event.timestamp': new Date().toISOString(),
    command,
    subcommand,
    status,
    extension_id,
    duration_ms,
    source,
    is_alias,
    command_invocation_id,
    command_schema_version,
    command_kind,
    command_scope,
    command_action_type,
    result_kind,
    error_class,
    error_origin,
  };
}

export enum SlashCommandStatus {
  SUCCESS = CoreToolCallStatus.Success,
  ERROR = CoreToolCallStatus.Error,
  CANCELLED = 'cancelled',
}

export function buildSlashCommandInvokedAttributes(
  event: SlashCommandEvent,
): Record<string, unknown> {
  const status = mapSlashCommandStatus(event.status);
  return {
    command: event.command,
    subcommand: event.subcommand,
    is_alias: event.is_alias ?? false,
    slash_command_source: event.source ?? 'typed',
    duration_ms: event.duration_ms,
    status,
    command_invocation_id: event.command_invocation_id,
    command_schema_version: event.command_schema_version,
    command_kind: event.command_kind,
    command_scope: event.command_scope,
    command_action_type: event.command_action_type,
    result_kind: event.result_kind,
    extension_id: event.extension_id,
    error_class: event.error_class,
    error_origin: event.error_origin,
  };
}

function mapSlashCommandStatus(
  status: SlashCommandEvent['status'],
): 'success' | 'error' | 'cancelled' {
  switch (status) {
    case 'success':
      return 'success';
    case 'cancelled':
      return 'cancelled';
    case 'error':
    default:
      return 'error';
  }
}
