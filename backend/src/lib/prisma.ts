import { PrismaClient } from '@prisma/client';

// Render Starter has 512 MB. Keep the pool small: up to N result sets can be
// built in memory at the same moment, one per connection.
//
// `omit`: Client.engagementLetterFileB64 holds a signed PDF as base64 (up to
// ~27 MB). Without this, every client query — the 500-row lists opened by ~17
// staff pages, sourcing, updates — loaded and serialised every stored letter,
// which pushed the Hub past its memory limit (Render restart, 7 Dec 2026).
// Only the download route asks for it, with an explicit select.
function createPrisma() {
  return new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    omit: { client: { engagementLetterFileB64: true } },
    datasourceUrl: process.env.DATABASE_URL
      ? process.env.DATABASE_URL + (process.env.DATABASE_URL.includes('?') ? '&' : '?') + 'connection_limit=5&pool_timeout=20'
      : undefined,
  });
}

declare global {
  // eslint-disable-next-line no-var
  var __prisma: ReturnType<typeof createPrisma> | undefined;
}

export const prisma = global.__prisma ?? createPrisma();

if (process.env.NODE_ENV !== 'production') global.__prisma = prisma;
