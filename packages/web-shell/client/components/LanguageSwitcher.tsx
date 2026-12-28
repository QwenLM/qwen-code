import { LanguagesIcon } from 'lucide-react';
import {
  languageLabel,
  useTranslator,
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../i18n';

export function LanguageSwitcher({
  language,
  onChange,
  className,
  showLabel,
}: {
  showLabel?: boolean;
  language: WebShellLanguage;
  onChange: (language: WebShellLanguage) => void;
  className: string;
}) {
  const t = useTranslator(language);
  const label = t('language.set');
  return (
    <label
      className={`${className} relative focus-within:ring-2 focus-within:ring-ring`}
      title={label}
      data-web-shell-language-switcher=""
    >
      <LanguagesIcon size={16} strokeWidth={1.5} aria-hidden />
      {showLabel && <span>{label}</span>}
      <select
        aria-label={label}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
        value={language}
        onChange={(event) => onChange(event.target.value as WebShellLanguage)}
      >
        {WEB_SHELL_LANGUAGES.map((code) => (
          <option key={code} value={code} lang={code} dir="auto">
            {languageLabel(code)}
          </option>
        ))}
      </select>
    </label>
  );
}
