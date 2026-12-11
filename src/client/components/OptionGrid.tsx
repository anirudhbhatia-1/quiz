import { Circle, Diamond, Square, Triangle } from 'lucide-react';
import { useEffect } from 'react';

const LETTERS = ['A', 'B', 'C', 'D'] as const;

const OPTION_STYLES = [
  {
    active: 'bg-rose-600 hover:bg-rose-500 text-white border-rose-400',
    lockedSelected: 'bg-rose-600 text-white border-white ring-4 ring-white/80',
    Icon: Triangle,
  },
  {
    active: 'bg-blue-600 hover:bg-blue-500 text-white border-blue-400',
    lockedSelected: 'bg-blue-600 text-white border-white ring-4 ring-white/80',
    Icon: Diamond,
  },
  {
    active: 'bg-amber-400 hover:bg-amber-300 text-slate-950 border-amber-200',
    lockedSelected: 'bg-amber-400 text-slate-950 border-white ring-4 ring-white/80',
    Icon: Circle,
  },
  {
    active: 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400',
    lockedSelected: 'bg-emerald-600 text-white border-white ring-4 ring-white/80',
    Icon: Square,
  },
] as const;

export function OptionBadge({ index }: { index: number }) {
  const style = OPTION_STYLES[index] ?? OPTION_STYLES[0];
  const letter = LETTERS[index] ?? 'A';
  const Icon = style.Icon;
  return (
    <span className="inline-flex items-center gap-1.5 font-bold shrink-0">
      <Icon className="h-5 w-5 fill-current" aria-hidden="true" />
      <span>{letter}</span>
    </span>
  );
}

export interface OptionGridProps {
  options: string[];
  disabled: boolean;
  selectedIndex: number | null;
  onSelect: (index: number) => void;
}

export function OptionGrid({ options, disabled, selectedIndex, onSelect }: OptionGridProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (disabled || event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const digit = Number(event.key);
      if (Number.isInteger(digit) && digit >= 1 && digit <= options.length) {
        event.preventDefault();
        onSelect(digit - 1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [disabled, options.length, onSelect]);

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {options.map((text, idx) => {
        const style = OPTION_STYLES[idx] ?? OPTION_STYLES[0];
        const letter = LETTERS[idx] ?? 'A';
        const isSelected = selectedIndex === idx;
        const colorClasses = isSelected
          ? style.lockedSelected
          : disabled
            ? `${style.active} opacity-45`
            : style.active;

        return (
          <button
            key={idx}
            type="button"
            disabled={disabled}
            aria-disabled={disabled ? 'true' : undefined}
            aria-pressed={isSelected ? 'true' : undefined}
            aria-label={`Option ${letter}: ${text}`}
            onClick={() => {
              if (!disabled) onSelect(idx);
            }}
            className={`min-h-[64px] w-full rounded-xl border-2 px-4 py-4 text-left flex items-center gap-3 font-semibold shadow-sm motion-safe:transition cursor-pointer disabled:cursor-default focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-300 ${colorClasses}`}
          >
            <OptionBadge index={idx} />
            <span className="flex-1 text-base leading-snug break-words [overflow-wrap:anywhere]">{text}</span>
            <span className="hidden sm:inline-block text-xs opacity-75 font-mono">[{idx + 1}]</span>
          </button>
        );
      })}
    </div>
  );
}
