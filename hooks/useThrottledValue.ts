"use client";

import { useEffect, useRef, useState } from "react";

/**
 * While a turn is streaming, publish the latest value about once per interval.
 * Every update is kept in a ref, so the flush shows the full text, not a sample.
 * When the turn ends, the latest value is shown on the next paint.
 */
export function useThrottledValue<T>(value: T, intervalMs: number, immediate: boolean): T {
  const latest = useRef(value);
  latest.current = value;
  const [shown, setShown] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (immediate) {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      setShown(value);
      return;
    }
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, intervalMs);
  }, [value, immediate, intervalMs]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  return shown;
}
