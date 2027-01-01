/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_BUILDER, type BuilderState } from './scheduledTasksSchedule';

export interface ScheduledTaskTemplate {
  readonly id:
    | 'daily-pr-patrol'
    | 'dependency-security-audit'
    | 'docs-drift-check'
    | 'weekly-progress-summary';
  readonly titleKey: string;
  readonly summaryKey: string;
  readonly nameKey: string;
  readonly promptKey: string;
  readonly buildSchedule: () => BuilderState;
}

export const SCHEDULED_TASK_TEMPLATES: readonly ScheduledTaskTemplate[] = [
  {
    id: 'daily-pr-patrol',
    titleKey: 'scheduledTasks.templates.dailyPrPatrol.title',
    summaryKey: 'scheduledTasks.templates.dailyPrPatrol.summary',
    nameKey: 'scheduledTasks.templates.dailyPrPatrol.name',
    promptKey: 'scheduledTasks.templates.dailyPrPatrol.prompt',
    buildSchedule: () => ({
      ...DEFAULT_BUILDER,
      frequency: 'daily',
      time: '09:00',
    }),
  },
  {
    id: 'dependency-security-audit',
    titleKey: 'scheduledTasks.templates.dependencyAudit.title',
    summaryKey: 'scheduledTasks.templates.dependencyAudit.summary',
    nameKey: 'scheduledTasks.templates.dependencyAudit.name',
    promptKey: 'scheduledTasks.templates.dependencyAudit.prompt',
    buildSchedule: () => ({
      ...DEFAULT_BUILDER,
      frequency: 'weekly',
      weekday: 1,
      time: '09:30',
    }),
  },
  {
    id: 'docs-drift-check',
    titleKey: 'scheduledTasks.templates.docsDrift.title',
    summaryKey: 'scheduledTasks.templates.docsDrift.summary',
    nameKey: 'scheduledTasks.templates.docsDrift.name',
    promptKey: 'scheduledTasks.templates.docsDrift.prompt',
    buildSchedule: () => ({
      ...DEFAULT_BUILDER,
      frequency: 'weekly',
      weekday: 3,
      time: '10:00',
    }),
  },
  {
    id: 'weekly-progress-summary',
    titleKey: 'scheduledTasks.templates.weeklySummary.title',
    summaryKey: 'scheduledTasks.templates.weeklySummary.summary',
    nameKey: 'scheduledTasks.templates.weeklySummary.name',
    promptKey: 'scheduledTasks.templates.weeklySummary.prompt',
    buildSchedule: () => ({
      ...DEFAULT_BUILDER,
      frequency: 'weekly',
      weekday: 5,
      time: '17:00',
    }),
  },
] as const;
