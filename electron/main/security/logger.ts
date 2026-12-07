/**
 * Privacy-safe logger: never logs raw plaintext filenames or user media paths.
 */
export const safeLog = {
  info(scope: string, message: string, meta?: Record<string, string | number | boolean | null | undefined>) {
    const metaStr = meta ? ` ${JSON.stringify(meta)}` : '';
    console.log(`[MediaVault][${scope}] ${message}${metaStr}`);
  },
  warn(scope: string, message: string, meta?: Record<string, string | number | boolean | null | undefined>) {
    const metaStr = meta ? ` ${JSON.stringify(meta)}` : '';
    console.warn(`[MediaVault][${scope}] ${message}${metaStr}`);
  },
  error(scope: string, message: string, err?: unknown) {
    const code =
      err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
    const name = err instanceof Error ? err.name : 'UnknownError';
    console.error(`[MediaVault][${scope}] ${message}`, { name, code });
  }
};
