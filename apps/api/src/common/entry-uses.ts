import { Prisma } from "@flowcms/db";

/** A file key or entry id as flowcms_entry_uses() (scale_indexes migration) lists it. */
const KEY = /^[A-Za-z0-9_-]{1,200}\.[A-Za-z0-9]{2,5}$/;

/** Only entries of `e` whose body names one of these files, from an index instead of by
 *  reading every body. Keep the text match next to it: a key the index doesn't list
 *  (an odd file name) makes this empty, and then every body is read. */
export const namesFile = (keys: string[]): Prisma.Sql => (keys.every((k) => KEY.test(k)) ? Prisma.sql`AND flowcms_entry_uses(e."data", e."draftData") && ${keys}::text[]` : Prisma.empty);

/** Entries of `e` linked to an element template, in the live copy or the draft. */
export const linksTemplate = (id: string): Prisma.Sql => Prisma.sql`flowcms_entry_uses(e."data", e."draftData") @> ${[`template:${id}`]}::text[]`;
