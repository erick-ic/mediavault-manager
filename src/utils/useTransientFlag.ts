import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Stores a transient feedback key/flag (e.g. "已复制") that automatically resets after `durationMs`,
 * properly clearing previous timers on rapid re-triggers and on component unmount.
 */
export function useTransientFlag<T = string>(durationMs = 1600) {
  const [value, setValue] = useState<T | null>(null);
  const timerRef = useRef<number | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setValue(null);
  }, []);

  const trigger = useCallback(
    (next: T, customDurationMs?: number) => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      setValue(next);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setValue(null);
      }, customDurationMs ?? durationMs);
    },
    [durationMs]
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return { value, trigger, clear };
}
