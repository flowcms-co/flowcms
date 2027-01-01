import { Prisma } from "@flowcms/db";

/** A moment in raw SQL, to compare with our columns: they hold UTC without saying so,
 *  and Postgres would read them in the server's own time zone. */
export const utc = (at: Date): Prisma.Sql => Prisma.sql`(${at}::timestamptz AT TIME ZONE 'UTC')`;
