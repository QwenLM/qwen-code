/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { inboxSettingsNavigationMessages } from './inbox-settings-navigation-messages';

const sections = [
  'models',
  'projects',
  'sessions',
  'knowledge',
  'policies',
] as const;

export function InboxSettingsNavigation({
  section,
  onChange,
  panels,
}: {
  section: string;
  onChange: (section: string) => void;
  panels: Record<(typeof sections)[number], ReactNode>;
}) {
  const { language, t } = useI18n();
  const { models, projects, policies } =
    inboxSettingsNavigationMessages[language];
  const names = {
    models,
    projects,
    sessions: t('eventInbox.schedulerSettings.session'),
    knowledge: t('eventInbox.schedulerSettings.knowledge'),
    policies,
  };
  // Avoid @container: Chromium 149 collapses the Tabs panel on updates.
  return (
    <Tabs
      value={section}
      onValueChange={onChange}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      className="min-w-0"
    >
      <TabsList
        variant="line"
        aria-label={t('eventInbox.scheduler.settings')}
        className="w-full flex-wrap justify-start group-data-horizontal/tabs:h-auto"
      >
        {sections.map((key) => (
          <TabsTrigger
            key={key}
            value={key}
            className="h-auto min-h-9 max-w-full flex-none px-1 text-xs whitespace-normal [overflow-wrap:anywhere] data-active:bg-muted pointer-coarse:min-h-11"
          >
            {names[key]}
          </TabsTrigger>
        ))}
      </TabsList>
      {sections.map((key) => (
        <TabsContent
          key={key}
          value={key}
          forceMount
          hidden={key !== section}
          data-settings-section={key}
          className="min-w-0 text-xs"
        >
          <div className="grid min-w-0 gap-3">{panels[key]}</div>
        </TabsContent>
      ))}
    </Tabs>
  );
}
