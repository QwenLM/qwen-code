import type { WebShellLanguage } from './i18n';
import type { WebShellTheme } from './themeContext';

export interface WebShellModelPickerContext {
  readonly composerId: string;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly workspaceCwd?: string;
  readonly daemonBaseUrl?: string;
  readonly currentModelId?: string;
  readonly language: WebShellLanguage;
  readonly theme: WebShellTheme;
  readonly overlayContainer: HTMLElement;
}

export interface WebShellModelPickerItemContext
  extends WebShellModelPickerContext {
  readonly model: {
    readonly id: string;
    readonly label: string;
    readonly disabled: boolean;
    readonly tooltip?: string;
  };
  readonly isSelected: boolean;
  readonly rowElement: HTMLElement;
  /** True when the desktop picker provides the unified side hover card. */
  readonly hoverCardManaged?: boolean;
  /** Localized reasoning effort label, omitted when thinking is off. */
  readonly reasoningLabel?: string;
}

export interface WebShellModelPickerItemDetailsContext
  extends WebShellModelPickerContext {
  readonly model: {
    readonly id: string;
    readonly label: string;
    readonly disabled: boolean;
    readonly tooltip?: string;
  };
  readonly isSelected: boolean;
  readonly hasReasoningControls: boolean;
}

/** Keep mount functions stable; create an independent view for each call. */
export type WebShellModelPickerMount<TContext> = (
  container: HTMLElement,
  context: TContext,
) =>
  | {
      update(context: TContext): void;
      dispose(): void;
    }
  | null
  | undefined;

export interface WebShellModelPickerOptions {
  /** Show Manage models in the picker footer and let the host open its own UI. */
  readonly onManageModels?: (
    context: Omit<WebShellModelPickerContext, 'overlayContainer'>,
  ) => void;
  readonly mountHeader?: WebShellModelPickerMount<WebShellModelPickerContext>;
  readonly displayContentByModelId?: Readonly<
    Partial<
      Record<string, WebShellModelPickerMount<WebShellModelPickerItemContext>>
    >
  >;
  readonly mountItemDetails?: WebShellModelPickerMount<WebShellModelPickerItemDetailsContext>;
}
