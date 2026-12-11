import { useEffect } from 'react';

/** Sets the browser tab title; "LiveQuiz" alone when no page part is given. */
export function useDocumentTitle(part: string | null | undefined): void {
  useEffect(() => {
    document.title = part ? `${part} · LiveQuiz` : 'LiveQuiz';
  }, [part]);
}
