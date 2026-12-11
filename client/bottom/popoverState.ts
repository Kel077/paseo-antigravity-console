import { useSyncExternalStore } from "react";

let activePopoverKey: string | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActivePopoverKey(): string | null {
  return activePopoverKey;
}

export function openPopover(key: string): void {
  if (activePopoverKey === key) return;
  activePopoverKey = key;
  emit();
}

export function closePopover(key?: string): void {
  if (key !== undefined && activePopoverKey !== key) return;
  if (activePopoverKey === null) return;
  activePopoverKey = null;
  emit();
}

export function usePopoverOpen(key: string): boolean {
  return useSyncExternalStore(subscribe, () => activePopoverKey === key);
}
