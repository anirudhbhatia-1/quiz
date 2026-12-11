import { Circle, Diamond, Square, Triangle } from 'lucide-react';
import { useEffect } from 'react';

const LETTERS = ['A', 'B', 'C', 'D'] as const;

// Brutal Block answer palette. Every option pairs colour + shape + letter (colour-blind safe).
const OPTION_STYLES = [
  { fill: 'bg-sky', Icon: Triangle },
  { fill: 'bg-peach', Icon: Diamond },
  { fill: 'bg-sea', Icon: Circle },
  { fill: 'bg-bubble', Icon: Square },
] as const;

/** Background class for option `index` (A-D), shared by player and host screens. */
export function optionFill(index: number): string {
  return (OPTION_STYLES[index] ?? OPTION_STYLES[0]).fill;
}

/** Inline letter + shape, for compact rows (reveal bars, review lists). */
export function OptionBadge({ index }: { index: number }) {
  const style = OPTION_STYLES[index] ?? OPTION_STYLES[0];
  const letter = LETTERS[index] ?? 'A';
  const Icon = style.Icon;
  return (
    <span className="inline-flex items-center gap-1.5 font-display shrink-0">
      <Icon className="h-5 w-5 fill-current" aria-hidden="true" />
      <span>{letter}</span>
    </span>
  );
}

/** Square white tile holding the option's shape: the big-screen and phone answer marker. */
export function OptionShapeTile({ index, size = 'md' }: { index: number; size?: 'md' | 'lg' }) {
  const Icon = (OPTION_STYLES[index] ?? OPTION_STYLES[0]).Icon;
  const box = size === 'lg' ? 'h-12 w-12 xl:h-16 xl:w-16' : 'h-10 w-10';
  const icon = size === 'lg' ? 'h-6 w-6 xl:h-8 xl:w-8' : 'h-5 w-5';
  return (
    <span className={`inline-flex shrink-0 items-center justify-center border-2 border-ink bg-card ${box}`} aria-hidden="true">
      <Icon className={`${icon} fill-ink text-ink`} />
    </span>
  );
}

export interface OptionGridProps {
  options: string[];
  disabled: boolean;
  selectedIndex: number | null;
  /** True while the chosen answer is being submitted: the chosen option pulses (features §9.1). */
  pending?: boolean;
  onSelect: (index: number) => void;
}

export function OptionGrid({ options, disabled, selectedIndex, pending = false, onSelect }: OptionGridProps) {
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
        // Selected: lifted with a big shadow. Others while locked: flattened and faded.
        const stateClasses = isSelected
          ? `${style.fill} -translate-x-[3px] -translate-y-[3px] shadow-brutal`
          : disabled
            ? `${style.fill} opacity-40 saturate-50`
            : `${style.fill} shadow-brutal-sm`;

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
            className={`min-h-[68px] w-full border-[3px] border-ink px-3 py-3 sm:px-4 sm:py-4 text-left flex items-center gap-3 text-ink cursor-pointer disabled:cursor-default motion-safe:animate-enter ${stateClasses}${isSelected && pending ? ' motion-safe:animate-pulse' : ''}`}
            style={{ animationDelay: `${idx * 60}ms` }}
          >
            <OptionShapeTile index={idx} />
            <span className="flex-1 font-display text-lg sm:text-xl leading-tight uppercase break-words [overflow-wrap:anywhere]">
              {text}
            </span>
            {isSelected ? (
              <span className="shrink-0 bg-ink px-1.5 py-0.5 text-[11px] font-display uppercase tracking-wide text-card">Picked</span>
            ) : (
              <span className="hidden sm:inline-block shrink-0 font-display text-sm" aria-hidden="true">
                {letter}
                <span className="ml-1 text-xs opacity-70">[{idx + 1}]</span>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
