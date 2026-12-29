import type { Prisma, Resource } from "@prisma/client";
import prisma from "./db.server";

/** Oldest first, so an existing Shop's original Resource stays the default. */
export function listResources(shop: string) {
  return prisma.resource.findMany({ where: { shop }, orderBy: { id: "asc" } });
}

/**
 * Serialises changes to a Shop's Resources and to which Resource its Services
 * use, so checks made inside `change` still hold when it writes.
 */
export function withResourcesLock<T>(
  shop: string,
  change: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${shop}, 0))`;
      return change(tx);
    },
    { timeout: 30_000, maxWait: 30_000 },
  );
}

/**
 * Serialises Bookings on a Resource with each other and with changes to its
 * calendar. Code that also needs the Shop lock must take that one first.
 */
export async function lockResource(
  tx: Prisma.TransactionClient,
  resourceId: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${resourceId}, 0))`;
}

/** Keeps a calendar a Resource is leaving within reach of privacy requests. */
export async function rememberCalendar(
  tx: Prisma.TransactionClient,
  { shop, calendarId }: Resource,
) {
  await tx.previousCalendar.createMany({
    data: { shop, calendarId },
    skipDuplicates: true,
  });
}
