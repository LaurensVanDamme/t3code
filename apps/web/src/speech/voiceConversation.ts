import { useSyncExternalStore } from "react";

// The thread whose voice conversation is on. One at a time: there is one microphone.
let activeThreadKey: string | null = null;
// How many shown composers can run each thread's conversation.
const availableCounts = new Map<string, number>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const setActive = (threadKey: string | null) => {
  if (activeThreadKey === threadKey) return;
  activeThreadKey = threadKey;
  notify();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useVoiceConversationOn(threadKey: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => threadKey !== null && activeThreadKey === threadKey,
    () => false,
  );
}

/** Whether a shown composer for `threadKey` can run its voice conversation. */
export function useVoiceConversationAvailable(threadKey: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => threadKey !== null && availableCounts.has(threadKey),
    () => false,
  );
}

/** Marks `threadKey`'s voice conversation as one a composer can run, until the returned cleanup. */
export function markVoiceConversationAvailable(threadKey: string): () => void {
  availableCounts.set(threadKey, (availableCounts.get(threadKey) ?? 0) + 1);
  notify();
  return () => {
    const count = (availableCounts.get(threadKey) ?? 1) - 1;
    if (count > 0) availableCounts.set(threadKey, count);
    else availableCounts.delete(threadKey);
    notify();
  };
}

export function isVoiceConversationOn(threadKey: string): boolean {
  return activeThreadKey === threadKey;
}

/** Turns voice conversation on for `threadKey`, ending it in any other thread, or off. */
export function toggleVoiceConversation(threadKey: string): void {
  setActive(activeThreadKey === threadKey ? null : threadKey);
}

/** Ends voice conversation in `threadKey`; another thread's stays on. */
export function endVoiceConversation(threadKey: string): void {
  if (activeThreadKey === threadKey) setActive(null);
}
