export type ToastTone = 'success' | 'info' | 'error';

export interface ToastMessage {
  id: number;
  message: string;
  tone: ToastTone;
}

type Listener = (toast: ToastMessage) => void;

const listeners = new Set<Listener>();
let nextId = 1;

/** Show a short, non-blocking confirmation (rendered by <Toaster /> in the app shell). */
export function toast(message: string, tone: ToastTone = 'success'): void {
  const item: ToastMessage = { id: nextId++, message, tone };
  listeners.forEach((listener) => listener(item));
}

export function subscribeToasts(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
