import { useI18n } from '../../i18n';
import {
  EXECUTION_APPROVAL_MODES,
  resolveApprovalModes,
  type WebShellApprovalMode,
} from '../../utils/planMode';
import { Checkbox } from '../ui/checkbox';

export function ApprovalModeCheckboxes({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (value: WebShellApprovalMode[]) => void;
}) {
  const { t } = useI18n();
  const selected = resolveApprovalModes(value);
  return (
    <div
      role="group"
      aria-label={label}
      className="grid grid-cols-2 gap-x-4 text-sm"
    >
      {EXECUTION_APPROVAL_MODES.map((mode) => (
        <label key={mode} className="flex min-h-11 items-center gap-2">
          <Checkbox
            disabled={disabled}
            checked={selected.includes(mode)}
            onCheckedChange={(checked) =>
              onChange(
                EXECUTION_APPROVAL_MODES.filter((item) =>
                  item === mode ? checked === true : selected.includes(item),
                ),
              )
            }
          />
          {t(`mode.label.${mode}`)}
        </label>
      ))}
    </div>
  );
}
