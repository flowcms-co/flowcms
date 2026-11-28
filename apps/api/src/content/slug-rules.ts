import { BadRequestException } from "@nestjs/common";

/** Reject only clearly broken slugs. Case is left alone and "/" is allowed
 *  (agent scripts send nested slugs); ".." is not. */
export function assertValidSlug(slug: string): void {
    // eslint-disable-next-line no-control-regex
    if (!slug.trim() || slug.length > 200 || /[\s?#\\<>\u0000-\u001f\u007f]/.test(slug) || slug.includes("..")) {
        throw new BadRequestException("That slug isn't valid: use 1 to 200 characters, with no spaces, ?, #, \\, .., < or >.");
    }
}

/** A locale must be one the workspace has enabled. */
export function assertLocale(locale: string, locales: unknown): void {
    const allowed = Array.isArray(locales) && locales.length ? (locales as string[]) : ["en"];
    if (!allowed.includes(locale)) throw new BadRequestException(`Unknown locale "${locale}". Enabled: ${allowed.join(", ")}.`);
}

/** Scheduling input: a real date, in the future. */
export function parseScheduledAt(value: string): Date {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw new BadRequestException("scheduledAt is not a valid date.");
    if (d.getTime() <= Date.now()) throw new BadRequestException("scheduledAt must be in the future.");
    return d;
}
