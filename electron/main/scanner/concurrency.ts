/**
 * Shared bounded-concurrency worker pool utility.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      if (signal?.aborted) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      await worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
}

/**
 * Per-key asynchronous mutex preventing overlapping destructive vault operations
 * (offload, permanent delete, cipher batch creation, etc.).
 */
const vaultLocks = new Map<string, Promise<void>>();

export async function withVaultLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
  const prev = vaultLocks.get(vaultId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  vaultLocks.set(vaultId, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (vaultLocks.get(vaultId) === chained) {
      vaultLocks.delete(vaultId);
    }
  }
}
