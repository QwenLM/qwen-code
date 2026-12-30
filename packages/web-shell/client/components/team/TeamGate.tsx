/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { TeamAccount, TeamLogin, type TeamUser } from './TeamLogin';
import { TeamMembers } from './TeamMembers';
import styles from './TeamGate.module.css';
import AppStyles from '../../App.module.css';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellThemeId } from '../../themeContext';
import { useCareMode } from '../../care-mode/useCareMode';
import {
  readAppearance,
  readMode,
  resolveMode,
} from '../../themes/browser-theme';
import { editStyle, resolvePreset } from '../../themes/presets';

interface TeamGateProps {
  bootstrapToken?: string;
  children: (token: string) => ReactNode;
  language: WebShellLanguage;
}

export function TeamGate(props: TeamGateProps) {
  const theme = resolveMode(readMode());
  const appearance = readAppearance();
  const { enabled: careMode } = useCareMode();
  const presetId = resolvePreset(theme, appearance[theme]);
  const gateStyle = editStyle(
    presetId,
    appearance.overrides?.[presetId],
    careMode,
  );
  const light = theme === WebShellThemeId.Light;
  return (
    <I18nProvider language={props.language}>
      <div
        lang={props.language}
        dir={props.language === 'ar' ? 'rtl' : 'ltr'}
        data-web-shell-root
        data-web-shell-shadcn
        data-web-shell-gate
        data-web-shell-preset={presetId}
        data-web-shell-care-mode={careMode || undefined}
        data-web-shell-ui-font={appearance.overrides?.[presetId]?.font}
        style={gateStyle}
        className={`${styles.root} ${light ? AppStyles.themeLight : `${AppStyles.themeDark} dark`}`}
      >
        <TeamSession {...props} />
      </div>
    </I18nProvider>
  );
}

function TeamSession({ bootstrapToken, children, language }: TeamGateProps) {
  const [session, setSession] = useState<{ user: TeamUser; token: string }>();
  const [workspace, setWorkspace] = useState(false);
  const [setup, setSetup] = useState(bootstrapToken);
  const logout = useCallback(() => {
    setWorkspace(false);
    setSession(undefined);
  }, []);
  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const response = await fetch('/team/auth/me', {
          headers: { Authorization: `Bearer ${session.token}` },
          signal: controller.signal,
        });
        if (response.status === 401 && !controller.signal.aborted) logout();
      } catch {
        // A transient connection loss is not a logout.
      }
    };
    const timer = window.setInterval(() => void check(), 30000);
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [session, logout]);
  const zh = language.startsWith('zh');
  if (!session)
    return (
      <TeamLogin
        bootstrapToken={setup}
        onLogin={(user, token) => {
          setSetup(undefined);
          setSession({ user, token });
        }}
      />
    );
  const { user, token } = session;
  const admin = user.role === 'ADMIN';
  return (
    <div className={styles.page}>
      {admin && (
        <nav className={styles.nav}>
          <button
            type="button"
            aria-pressed={!workspace}
            onClick={() => setWorkspace(false)}
          >
            {zh ? '团队与账号' : 'Team & account'}
          </button>
          <button
            type="button"
            aria-pressed={workspace}
            onClick={() => setWorkspace(true)}
          >
            {zh ? '工作区' : 'Workspaces'}
          </button>
        </nav>
      )}
      {admin && workspace ? (
        <div className={styles.shell}>{children(token)}</div>
      ) : (
        <div className={styles.account}>
          <TeamAccount user={user} token={token} onLogout={logout}>
            {!admin && (
              <p>
                {zh
                  ? '当前预览版仅开放个人账号管理，工作区尚未开放。'
                  : 'This preview supports account management only. Workspace access is not available yet.'}
              </p>
            )}
          </TeamAccount>
          {admin && <TeamMembers token={token} onUnauthorized={logout} />}
        </div>
      )}
    </div>
  );
}
