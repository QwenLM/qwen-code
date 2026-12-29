/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { ManagedToolResultContent } from './ManagedToolResultPanel';
import type { ManagedToolResultReader } from './managed-tool-result-types';

/**
 * Panel-tab projection of the Managed tool-results reader. S1 landed the
 * shared right panel first; S6 unifies the content layer by hosting the same
 * embeddable `ManagedToolResultContent` the dialog wrapper uses, so the tab
 * and the dialog render one implementation (shared detail-view preview,
 * artifact paging, copy/download gating) instead of two.
 */
export function ManagedToolResultsTab({
  active = true,
  reader,
  sessionId,
  clientId,
  itemId,
}: {
  active?: boolean;
  reader: ManagedToolResultReader;
  sessionId: string;
  clientId: string;
  itemId?: string;
}) {
  const { t } = useI18n();
  // Restoring a hidden tab must not read output. Keep its viewer alive after first use.
  const [opened, setOpened] = useState(active);
  useEffect(() => {
    if (active) setOpened(true);
  }, [active]);
  if (!active && !opened) return null;

  return (
    <section
      className="min-w-0 space-y-3"
      aria-label={t('managed.result.outputs')}
    >
      <ManagedToolResultContent
        reader={reader}
        sessionId={sessionId}
        clientId={clientId}
        itemId={itemId}
      />
    </section>
  );
}
