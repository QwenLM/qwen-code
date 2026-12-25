/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import { isSettingVisibleInScope } from '../settings-search';
import { UnsavedIndicatorDot } from '../ModelPreferencesSection';
import { SettingsNavigation } from './SettingsNavigation';
import type { Scope, SettingsPageCategory } from './settings-formatting';

export interface SettingsCategoryNavProps {
  categories: SettingsPageCategory[];
  activeCategory: string;
  isFiltering: boolean;
  scope: Scope;
  workspaceSettingsWritable: boolean;
  hasDirtyModelDefaults?: boolean;
  onSelectCategory: (categoryId: string) => void;
  categoryButtonRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
}

export function SettingsCategoryNav({
  categories,
  scope,
  workspaceSettingsWritable,
  hasDirtyModelDefaults,
  ...navigation
}: SettingsCategoryNavProps) {
  return (
    <SettingsNavigation
      {...navigation}
      categories={categories.map(({ id, label, items }) => {
        const visibleCount = items.filter(
          (item) =>
            item.type !== 'model-management' &&
            (item.type !== 'setting' ||
              isSettingVisibleInScope(
                item.setting,
                scope,
                workspaceSettingsWritable,
              )),
        ).length;
        return {
          id,
          label,
          indicator: id === 'Model' && hasDirtyModelDefaults && (
            <UnsavedIndicatorDot indicator="model-category" />
          ),
          count:
            id === 'Archived'
              ? undefined
              : visibleCount ||
                Number(items.some((item) => item.type === 'model-management')),
        };
      })}
    />
  );
}
