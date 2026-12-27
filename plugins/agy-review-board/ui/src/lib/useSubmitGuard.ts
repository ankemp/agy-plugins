import { useCallback, useRef, useState, type RefObject } from 'react';

export interface SubmitGuard {
  submitting: boolean;
  submittingRef: RefObject<boolean>;
  run: <T>(task: () => Promise<T>) => Promise<T | undefined>;
}

export function useSubmitGuard(): SubmitGuard {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const run = useCallback(async <T>(task: () => Promise<T>): Promise<T | undefined> => {
    if (submittingRef.current) return undefined;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      return await task();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, []);

  return { submitting, submittingRef, run };
}
