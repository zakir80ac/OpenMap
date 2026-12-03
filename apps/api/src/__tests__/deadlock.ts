// REQ-QA-002 — test cleanup that runs while the stack's outbox dispatcher is claiming the same rows. Postgres breaks
// such a lock cycle by failing one side (40P01, or Prisma's P2034); the dispatcher retries its own claim, and the
// cleanup does the same here instead of failing a test whose assertions already passed.
const DEADLOCK_SQLSTATE = '40P01';
const PRISMA_CONFLICT_CODE = 'P2034';
const ATTEMPTS = 5;
const BACKOFF_MS = 200;

function isDeadlock(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return code === PRISMA_CONFLICT_CODE || error.message.includes(DEADLOCK_SQLSTATE);
}

export async function retryOnDeadlock<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isDeadlock(error) || attempt >= ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS * attempt));
    }
  }
}
