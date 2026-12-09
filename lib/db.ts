import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

export function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: string }).code === "P2002";
}

/**
 * The row a write points at is gone.
 *
 * `P2003` is a foreign key the database refused, `P2025` an update or delete on
 * a row that no longer exists. Both mean the same thing here: another job
 * removed the creator between the read and the write. The worker runs several
 * jobs at once, and the ICP backfill discards creators without contact while a
 * match is still holding their ids, so this is an expected race rather than a
 * broken invariant.
 */
export function isMissingRelatedRecord(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code: string }).code;
  return code === "P2003" || code === "P2025";
}
