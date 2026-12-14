/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type SlashCommandResolutionStatus =
  | 'resolved'
  | 'unknown'
  | 'missing_subcommand'
  | 'catalog_unavailable'
  | 'cancelled';

export interface SlashCommandAttemptedReportParams
  extends Record<string, unknown> {
  command_invocation_id: string;
  command_schema_version: 2;
  resolution_status: SlashCommandResolutionStatus;
  command?: string;
  subcommand?: string;
  command_kind?: string;
  command_scope?: string;
  slash_command_source: string;
  is_alias: boolean;
}
