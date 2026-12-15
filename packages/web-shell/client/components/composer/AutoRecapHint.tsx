/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RecapCard, type RecapCardProps } from './RecapCard';

export function AutoRecapHint({
  recap,
  ...actions
}: Omit<RecapCardProps, 'recap'> & { recap: string | null }) {
  if (!recap) return null;
  return (
    <div className="min-w-0" data-web-shell-automatic-recap>
      <RecapCard key={recap} recap={recap} {...actions} />
    </div>
  );
}
