/** Deterministic hue from a name so the same player keeps the same colour everywhere. */
function hueFor(name: string): number {
  let hash = 0;
  for (const ch of name) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash % 360;
}

/** First visible character (handles emoji and accented names). */
function initialOf(name: string): string {
  const first = Array.from(name.trim())[0] ?? '?';
  return first.toLocaleUpperCase();
}

/** Coloured initial bubble. Decorative: the name is always shown next to it. */
export function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  const hue = hueFor(name);
  const dims = size === 'lg' ? 'h-14 w-14 text-2xl' : size === 'sm' ? 'h-6 w-6 text-xs' : 'h-8 w-8 text-sm';
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center border-2 border-ink font-display text-ink ${dims}`}
      style={{ backgroundColor: `hsl(${hue} 85% 78%)` }}
    >
      {initialOf(name)}
    </span>
  );
}
