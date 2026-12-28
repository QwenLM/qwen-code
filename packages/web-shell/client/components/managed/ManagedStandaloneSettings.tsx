import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { CareModeSettingsRow } from '../../care-mode';
import { ChatNoiseModeSettingsRow } from '../../chat-noise-mode/ChatNoiseModeSettingsRow';
import {
  WEB_SHELL_LANGUAGES,
  languageLabel,
  useI18n,
  type WebShellLanguage,
} from '../../i18n';
import { useReadAloud } from '../../read-aloud/read-aloud-controller';
import { ReadAloudSettingsRow } from '../../read-aloud/ReadAloudSettingsRow';
import { AppearanceSettings } from '../../themes/AppearanceSettings';
import { FontSizeSettingsControl } from '../../typography/FontSizeSettingsControl';
import {
  matchesLocalSettingQuery,
  type LocalSettingKey,
} from '../messages/settings-search';
import {
  ArrowKeyHistorySettingsRow,
  SettingSelect,
} from '../messages/settings/BrowserControls';
import { UnsavedIndicatorDot } from '../messages/settings/ModelDraftGuard';
import {
  SettingsNavigation,
  SettingsSearch,
} from '../messages/settings/SettingsNavigation';
import { SettingsRow } from '../messages/settings/SettingsRow';
import { Badge } from '../ui/badge';
import { FieldGroup } from '../ui/field';
import {
  ManagedModelPreferences,
  matchesManagedDefaults,
} from './ManagedModelPreferences';
import { ManagedSettingsDraftContext } from './managed-settings-draft';
import type { ManagedAgentProvider } from './managed-agent-provider';

export default function ManagedStandaloneSettings({
  provider,
  onLanguageChange,
}: {
  provider: ManagedAgentProvider;
  onLanguageChange: (language: WebShellLanguage) => void;
}) {
  const { t, language } = useI18n();
  const { supported } = useReadAloud();
  const draft = useContext(ManagedSettingsDraftContext);
  const [category, setCategory] = useState('UI');
  const [search, setSearch] = useState('');
  const [managedCardMounted, setManagedCardMounted] = useState(false);
  const query = search.trim().toLowerCase();
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const label = (id: string) => {
    const key = `settings.category.${id}`;
    return t(key) === key ? id : t(key);
  };
  const categories: Array<{
    id: string;
    label: string;
    indicator?: ReactNode;
  }> = [{ id: 'UI', label: label('UI') }];
  if (provider.modelPreferences)
    categories.push({
      id: 'Model',
      label: label('Model'),
      ...(draft?.dirty
        ? {
            indicator: (
              <UnsavedIndicatorDot indicator="managed-model-category" />
            ),
          }
        : {}),
    });
  const title = t('settings.label.general.language');
  const languages = WEB_SHELL_LANGUAGES.map((value) => ({
    value,
    label: languageLabel(value),
  }));
  const matches = (key: LocalSettingKey) =>
    matchesLocalSettingQuery(key, query, t);
  const managedCardVisible = Boolean(
    provider.modelPreferences &&
      (query || category === 'Model') &&
      matchesManagedDefaults(query, t),
  );
  useEffect(() => {
    if (managedCardVisible) setManagedCardMounted(true);
  }, [managedCardVisible]);
  return (
    <>
      <div className="flex border-b px-4 pb-3">
        <SettingsSearch
          searchQuery={search}
          onSearchQueryChange={(next) => setSearch(next)}
        />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[12rem_minmax(0,1fr)] max-md:grid-cols-1 max-md:grid-rows-[auto_minmax(0,1fr)]">
        <SettingsNavigation
          categories={categories}
          activeCategory={category}
          categoryButtonRefs={refs}
          isFiltering={!!query}
          onSelectCategory={(next) => {
            const action = () => {
              setSearch('');
              setCategory(next);
            };
            if (next === 'Model' || !draft) action();
            else draft.guardNavigation(action);
          }}
        />
        <div className="min-w-0 overflow-y-auto overscroll-contain">
          <FieldGroup className="peer gap-0 divide-y">
            {(query || category === 'UI') && (
              <>
                {[
                  'language',
                  title,
                  ...languages.map(({ label }) => label),
                ].some((text) => text.toLowerCase().includes(query)) && (
                  <SettingsRow
                    title={title}
                    metadata={
                      <Badge variant="outline">
                        {t('settings.scope.browser')}
                      </Badge>
                    }
                    control={
                      <SettingSelect
                        value={language}
                        ariaLabel={title}
                        options={languages}
                        onChange={(next) =>
                          onLanguageChange(next as WebShellLanguage)
                        }
                      />
                    }
                  />
                )}
                {matches('appearance') && <AppearanceSettings />}
                {matches('careMode') && <CareModeSettingsRow />}
                {matches('fontSize') && <FontSizeSettingsControl />}
                {matches('chatNoiseMode') && <ChatNoiseModeSettingsRow />}
                {matches('arrowKeyHistory') && <ArrowKeyHistorySettingsRow />}
                {supported && matches('readAloud') && <ReadAloudSettingsRow />}
              </>
            )}
          </FieldGroup>
          {provider.modelPreferences &&
            (managedCardVisible || managedCardMounted) && (
              <div className={managedCardVisible ? undefined : 'hidden'}>
                <ManagedModelPreferences
                  provider={provider}
                  query={query}
                  hidden={!managedCardVisible}
                />
              </div>
            )}
          {!managedCardVisible && (
            <p
              role="status"
              className="hidden p-4 text-muted-foreground peer-empty:block"
            >
              {query ? t('settings.search.noResults') : t('model.none')}
            </p>
          )}
        </div>
      </div>
    </>
  );
}
