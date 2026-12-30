/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { getToolDescription } from './toolFormatting';

export const SkillRecoveryContext = /* @__PURE__ */ createContext<{
  isLive: (tool: ACPToolCall) => boolean;
  canEdit: (name: string) => boolean;
  edit: (name: string) => void;
  manage: () => void;
} | null>(null);

function inputIssue({ query, skill, args }: NonNullable<ACPToolCall['args']>) {
  if (query !== undefined) {
    if (typeof query !== 'string' || !query.trim())
      return 'tool.skill.invalidQuery';
    if (skill !== undefined || (args !== undefined && args !== ''))
      return 'tool.skill.conflict';
  } else if (skill !== undefined) {
    if (typeof skill !== 'string' || !skill.trim())
      return 'tool.skill.invalidName';
    if (args !== undefined && typeof args !== 'string')
      return 'tool.skill.invalidArgs';
  }
  return undefined;
}

export function SkillFailure({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const recovery = useContext(SkillRecoveryContext);
  const issue = tool.args && inputIssue(tool.args);
  const name = getToolDescription(tool);
  const live =
    recovery &&
    !tool.parentToolCallId &&
    !tool.agentPath &&
    recovery.isLive(tool);
  const edit =
    live && name && name === tool.args?.skill && recovery.canEdit(name);
  if (!issue && !live) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 ps-5 text-xs text-muted-foreground">
      {issue && <span>{t(issue)}</span>}
      {live && (
        <Button
          type="button"
          variant="outline"
          className="text-foreground"
          onClick={edit ? () => recovery.edit(name) : recovery.manage}
        >
          {t(edit ? 'tool.skill.edit' : 'tool.skill.manage')}
        </Button>
      )}
    </div>
  );
}
