/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';

export interface ManagedComposerNotice {
  tone: 'warning' | 'error';
  message: string;
}

export function useManagedComposerStatus(sessionKey: string) {
  const [notice, setNotice] = useState<ManagedComposerNotice>();
  const notify = useCallback(
    (tone: ManagedComposerNotice['tone'], message: string) => {
      setNotice({ tone, message });
    },
    [],
  );
  const clear = useCallback(() => setNotice(undefined), []);
  useEffect(() => setNotice(undefined), [sessionKey]);
  return { notice, notify, clear };
}

export function ManagedComposerStatus({
  notice,
}: {
  notice: ManagedComposerNotice | undefined;
}) {
  if (!notice) return null;
  return (
    <p
      role={notice.tone === 'error' ? 'alert' : 'status'}
      className={
        notice.tone === 'error' ? 'text-sm text-destructive' : 'text-sm'
      }
    >
      {notice.message}
    </p>
  );
}
