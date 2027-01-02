/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type {
  AssistantTurnFooterRenderer,
  WebShellAssistantTurnFooterRenderInfo,
} from '../customization';

export function AssistantTurnFooterSlot({
  info,
  legacyRenderer,
  className,
}: {
  info?: WebShellAssistantTurnFooterRenderInfo;
  legacyRenderer?: AssistantTurnFooterRenderer;
  className: string;
}) {
  const legacyFooter = useMemo(
    () => (info ? legacyRenderer?.(info) : undefined),
    [info, legacyRenderer],
  );
  if (!legacyFooter) return null;
  return <div className={className}>{legacyFooter}</div>;
}
