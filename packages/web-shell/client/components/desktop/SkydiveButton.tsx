import { useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';

interface SkydiveWorkspace {
  id?: string;
  cwd?: string;
  origin?: string;
}

interface ModelModes {
  live: boolean;
  liveRoom?: boolean;
  liveInk?: boolean;
  picture: boolean;
}

type SkydiveMode = 'live' | 'live-room' | 'live-ink' | 'picture' | 'local';
type SkydivePosition = 'left' | 'center' | 'right';

const POSITIONS = [
  ['left', 'Left'],
  ['center', 'Center'],
  ['right', 'Right'],
] as const;

interface DesktopCore {
  invoke: (
    command: string,
    args: {
      documentToken: string;
      workspace?: SkydiveWorkspace;
      mode?: SkydiveMode;
      position?: SkydivePosition;
    },
  ) => Promise<ModelModes | null>;
}

type DesktopWindow = Window & {
  __QWEN_CODE_SKYDIVE__?: string;
  __TAURI__?: { core?: DesktopCore };
};

function currentDocumentToken() {
  return typeof window === 'undefined'
    ? undefined
    : (window as DesktopWindow).__QWEN_CODE_SKYDIVE__;
}

function watchDesktopCapability(onChange: () => void) {
  window.addEventListener('qwen-skydive-ready', onChange);
  return () => window.removeEventListener('qwen-skydive-ready', onChange);
}

export function SkydiveButton({
  className,
  workspace,
}: {
  className?: string;
  workspace?: SkydiveWorkspace;
}) {
  const documentToken = useSyncExternalStore(
    watchDesktopCapability,
    currentDocumentToken,
    () => undefined,
  );
  const desktop =
    typeof window === 'undefined' ? undefined : (window as DesktopWindow);
  const core = desktop?.__TAURI__?.core;
  if (!documentToken || !core) return null;

  return (
    <SkydiveLauncher
      key={JSON.stringify([
        documentToken,
        workspace?.id,
        workspace?.cwd,
        workspace?.origin,
      ])}
      className={className}
      core={core}
      documentToken={documentToken}
      workspace={workspace}
    />
  );
}

function SkydiveLauncher({
  className,
  core,
  documentToken,
  workspace,
}: {
  className?: string;
  core: DesktopCore;
  documentToken: string;
  workspace?: SkydiveWorkspace;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const launching = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [modes, setModes] = useState<ModelModes>();
  const [positionPicker, setPositionPicker] = useState(false);
  const [positionError, setPositionError] = useState(false);

  function showPositions() {
    if (launching.current || modes) return;
    setPositionError(false);
    setPositionPicker(true);
  }

  async function setPosition(position: SkydivePosition) {
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    setPositionError(false);
    try {
      await core.invoke('set_skydive_position', {
        documentToken,
        ...(workspace && { workspace }),
        position,
      });
      setPositionPicker(false);
    } catch {
      setPositionError(true);
    } finally {
      launching.current = false;
      setBusy(false);
    }
  }

  async function open(mode?: SkydiveMode) {
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    setError(false);
    try {
      const available = await core.invoke('open_skydive', {
        documentToken,
        ...(workspace && { workspace }),
        ...(mode && { mode }),
      });
      setModes(available ?? undefined);
    } catch {
      setModes(undefined);
      setError(true);
    } finally {
      launching.current = false;
      setBusy(false);
    }
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={trigger}
            type="button"
            className={className}
            aria-label="Open Skydive"
            aria-keyshortcuts="ArrowDown Shift+F10"
            aria-busy={busy}
            data-web-shell-skydive-button=""
            onKeyDown={(event) => {
              const positionKey =
                (!event.shiftKey && event.key === 'ArrowDown') ||
                (event.shiftKey && event.key === 'F10') ||
                event.key === 'ContextMenu';
              if (
                !positionKey ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey
              )
                return;
              event.preventDefault();
              event.stopPropagation();
              showPositions();
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              showPositions();
            }}
            onClick={(event) => {
              event.stopPropagation();
              void open();
            }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 3H5a2 2 0 0 0-2 2v4m12-6h4a2 2 0 0 1 2 2v4M3 15v4a2 2 0 0 0 2 2h4m12-6v4a2 2 0 0 1-2 2h-4" />
              <path d="m8 8 4.5 10 1.3-4.2 4.2-1.3L8 8Z" />
            </svg>
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6}>
          Open Skydive
        </TooltipContent>
      </Tooltip>
      <Dialog
        open={Boolean(modes)}
        onOpenChange={(open) => {
          if (!open && !launching.current) setModes(undefined);
        }}
      >
        <DialogContent
          className="data-closed:animate-none!"
          overlayProps={{ className: 'data-closed:animate-none!' }}
          showCloseButton={!busy}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Open Skydive</DialogTitle>
            <DialogDescription>
              {modes?.live || modes?.liveRoom || modes?.picture
                ? 'Choose how to start. You’ll confirm what to share in the desktop preview.'
                : 'Configure a model in Qwen Code to enable Live or Picture. Local preview keeps your screen on this device.'}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {modes?.live && (
              <Button disabled={busy} onClick={() => void open('live')}>
                Live
              </Button>
            )}
            {modes?.liveRoom && (
              <Button
                disabled={busy}
                variant={modes.live ? 'outline' : 'default'}
                onClick={() => void open('live-room')}
              >
                Live via room
              </Button>
            )}
            {modes?.live && modes.liveInk && (
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => void open('live-ink')}
              >
                Live Ink preview
              </Button>
            )}
            {modes?.picture && (
              <Button
                disabled={busy}
                variant={modes.live || modes.liveRoom ? 'outline' : 'default'}
                onClick={() => void open('picture')}
              >
                Picture
              </Button>
            )}
            <Button
              disabled={busy}
              variant="outline"
              onClick={() => void open('local')}
            >
              Local preview
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={positionPicker} onOpenChange={setPositionPicker}>
        <DialogContent
          className="data-closed:animate-none!"
          overlayProps={{ className: 'data-closed:animate-none!' }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Skydive position</DialogTitle>
            <DialogDescription>
              Choose where to place the open floating bar.
            </DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            {POSITIONS.map(([position, label]) => (
              <Button
                key={position}
                variant="outline"
                disabled={busy}
                onClick={() => void setPosition(position)}
              >
                {label}
              </Button>
            ))}
          </div>
          {positionError && (
            <p role="alert" className="text-sm text-destructive">
              Skydive could not change position. Open it in this workspace and
              try again.
            </p>
          )}
        </DialogContent>
      </Dialog>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          Skydive could not open.
        </span>
      )}
    </TooltipProvider>
  );
}
