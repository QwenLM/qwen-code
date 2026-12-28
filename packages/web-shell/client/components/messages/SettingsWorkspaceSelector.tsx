import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';

export interface SettingsWorkspaceOption {
  id: string;
  cwd: string;
  trusted: boolean;
}

export function SettingsWorkspaceSelector<T extends SettingsWorkspaceOption>({
  value,
  onValueChange,
  ariaLabel,
  workspaces,
  getLabel,
}: {
  value: string | undefined;
  onValueChange: (cwd: string) => void;
  ariaLabel: string;
  workspaces: readonly T[];
  getLabel: (entry: T) => string;
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger
        className="h-8 w-48 max-md:w-full max-md:max-w-[180px] max-md:min-w-0"
        aria-label={ariaLabel}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {workspaces.map((entry) => (
          <SelectItem
            key={entry.id}
            value={entry.cwd}
            disabled={!entry.trusted}
          >
            {getLabel(entry)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
