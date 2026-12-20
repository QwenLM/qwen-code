/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import {
  ArchiveIcon,
  BotIcon,
  CableIcon,
  DatabaseIcon,
  FileSearchIcon,
  FlaskConicalIcon,
  MonitorIcon,
  PaletteIcon,
  ServerIcon,
  Settings2Icon,
  ShieldIcon,
  SlidersHorizontalIcon,
  WrenchIcon,
} from 'lucide-react';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldTitle,
} from '../../ui/field';

export function CategoryIcon({ category }: { category: string }) {
  const normalized = category.toLowerCase();
  const Icon =
    normalized === 'archived'
      ? ArchiveIcon
      : normalized === 'desktop'
        ? MonitorIcon
        : normalized === 'review'
          ? FileSearchIcon
          : normalized.includes('ui')
            ? PaletteIcon
            : normalized.includes('tool')
              ? WrenchIcon
              : normalized.includes('context')
                ? DatabaseIcon
                : normalized.includes('privacy')
                  ? ShieldIcon
                  : normalized.includes('model')
                    ? BotIcon
                    : normalized.includes('connection')
                      ? CableIcon
                      : normalized.includes('daemon')
                        ? ServerIcon
                        : normalized.includes('advanced')
                          ? SlidersHorizontalIcon
                          : normalized.includes('experimental')
                            ? FlaskConicalIcon
                            : Settings2Icon;
  return <Icon data-icon="inline-start" aria-hidden="true" />;
}

export function SettingsRow({
  title,
  description,
  error,
  metadata,
  control,
}: {
  title: string;
  description?: string;
  error?: string;
  metadata?: ReactNode;
  control: ReactNode;
}) {
  return (
    <Field
      orientation="responsive"
      className="min-h-20 gap-6 px-5 py-4 max-md:min-h-0 max-md:gap-3 max-md:px-4 max-md:py-3.5"
    >
      <FieldContent className="min-w-0">
        <FieldTitle>
          <span>{title}</span>
          {metadata}
        </FieldTitle>
        {description && (
          <FieldDescription className="max-w-3xl">
            {description}
          </FieldDescription>
        )}
        {error && <FieldError>{error}</FieldError>}
      </FieldContent>
      <div className="flex min-w-0 justify-end max-md:justify-start">
        {control}
      </div>
    </Field>
  );
}
