const storageKey = "everything-readback-volume";

/** One output level for this browser, independent of the signed-in user and listening session. */
export class ReadbackVolume {
  private level = 100;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly storage: () => Pick<Storage, "getItem" | "setItem"> = () =>
      window.localStorage,
  ) {
    try {
      const saved = this.storage().getItem(storageKey);
      if (saved && /^(100|[1-9]?\d)$/.test(saved)) this.level = Number(saved);
    } catch {
      // Storage can be unavailable even when accessing window.localStorage.
    }
  }

  snapshot = () => this.level;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Apply the percentage immediately, even if the browser refuses to persist it. */
  set(value: number): void {
    if (!Number.isFinite(value)) return;
    const level = Math.max(0, Math.min(100, Math.round(value)));
    if (level === this.level) return;
    this.level = level;
    for (const listener of this.listeners) listener();
    try {
      this.storage().setItem(storageKey, String(level));
    } catch {
      // Keep the in-memory level for subsequent replies and previews on this page.
    }
  }
}

export const readbackVolume = new ReadbackVolume();
