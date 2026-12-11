import { Volume2, VolumeX } from 'lucide-react';
import { useSound, type SoundRole } from '../lib/sound.js';

export function SoundToggle({ role }: { role: SoundRole }) {
  const { enabled, toggle } = useSound(role);
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={enabled}
      aria-label={enabled ? 'Sound on. Turn sound off' : 'Sound off. Turn sound on'}
      title={enabled ? 'Sound on' : 'Sound off'}
      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border-2 border-ink bg-card text-muted hover:bg-sun hover:text-ink cursor-pointer"
    >
      {enabled ? <Volume2 className="h-5 w-5" aria-hidden="true" /> : <VolumeX className="h-5 w-5" aria-hidden="true" />}
    </button>
  );
}
