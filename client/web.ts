import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

interface MinimalWebDocument {
  readonly hidden?: boolean;
  addEventListener?(type: "visibilitychange", listener: () => void): void;
  removeEventListener?(type: "visibilitychange", listener: () => void): void;
}

declare const document: MinimalWebDocument | undefined;

/** True when the host window/tab is currently visible in the foreground. */
export function isPageVisible(): boolean {
  if (Platform.OS === "web") {
    if (typeof document !== "undefined" && typeof document.hidden === "boolean") {
      return !document.hidden;
    }
    return true;
  }
  const current = AppState?.currentState;
  return !current || current === "active";
}

/** Subscribes to foreground/background transitions on web (`visibilitychange`) and native (`AppState`). */
export function onPageVisibilityChange(listener: (visible: boolean) => void): () => void {
  if (Platform.OS === "web") {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return () => undefined;
    }
    const handle = () => listener(isPageVisible());
    document.addEventListener("visibilitychange", handle);
    return () => {
      document.removeEventListener?.("visibilitychange", handle);
    };
  }
  if (typeof AppState?.addEventListener === "function") {
    const sub = AppState.addEventListener("change", (next) => {
      listener(!next || next === "active");
    });
    return () => sub.remove();
  }
  return () => undefined;
}

/**
 * Ticks `Date.now()` at `intervalMs` only while `enabled` and the page/app is visible,
 * refreshing immediately when returning to the foreground.
 */
export function useVisibleNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (isPageVisible()) setNow(Date.now());
    };
    const timer = setInterval(tick, intervalMs);
    const unsubscribe = onPageVisibilityChange((visible) => {
      if (visible) setNow(Date.now());
    });
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [intervalMs, enabled]);
  return now;
}
