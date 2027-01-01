import { HttpException, Injectable, OnModuleInit } from "@nestjs/common";
import { PERMISSIONS } from "@flowcms/shared";
import { JobsService, type JobRow, type JobHelpers } from "../jobs/jobs.service";
import { eachLimit } from "../common/task-queue";
import { ContentEntriesService } from "./content-entries.service";
import { ContentListService, type EntryPageQuery } from "./content-list.service";
import { BackupsService } from "../backups/backups.service";
import { PrismaService } from "../prisma/prisma.service";
import { assertWritable } from "../prisma/rollback-guard";
import { altBackfillPatch } from "./alt-backfill";
import { fieldsOf } from "./entry-validation";

/** Some entries by id, or every entry a list showed: its filters, the types the
 *  person may see, and when they asked (entries made since are left out). */
type BulkPayload = { ids?: string[]; query?: EntryPageQuery; allowed?: string[] | null; before?: string };

/** Entries worked on at once. */
const CONCURRENCY = 4;
/** Failures listed in the result; past this only the number is kept. */
const MAX_FAILURES = 200;

/**
 * Registers the content bulk-operation job handlers (publish / unpublish /
 * move-to-draft / delete). Each loops the existing per-entry service method with a
 * per-item try/catch so one failure doesn't sink the batch, reporting progress and
 * recording WHICH items failed and WHY (e.g. "approve the draft first") in the job
 * result + the completion notification, so the batch history is actionable.
 */
@Injectable()
export class ContentJobHandlers implements OnModuleInit {
    constructor(
        private readonly jobs: JobsService,
        private readonly entries: ContentEntriesService,
        private readonly prisma: PrismaService,
        private readonly backups: BackupsService,
        private readonly lists: ContentListService,
    ) {}

    onModuleInit() {
        // Queued only by someone with publish rights (see the controller), so each entry
        // is published with that right: pending drafts are approved and go live, the
        // same as Approve then Publish one at a time.
        this.jobs.register("content.bulkPublish", (j, h) => this.run(j, h, (ws, id, uid) => this.entries.publish(ws, id, uid, [PERMISSIONS.CONTENT_PUBLISH]), "Published"));
        this.jobs.register("content.bulkUnpublish", (j, h) => this.run(j, h, (ws, id, uid) => this.entries.unpublish(ws, id, uid), "Unpublished"));
        this.jobs.register("content.bulkDraft", (j, h) => this.run(j, h, (ws, id, uid) => this.entries.unpublish(ws, id, uid), "Moved to draft"));
        // Tidy formatting on each entry as a normal save: live pages get a draft, nothing is published.
        this.jobs.register("content.bulkTidy", (j, h) => this.run(j, h, (ws, id, uid) => this.entries.tidyEntry(ws, id, uid, undefined, [PERMISSIONS.CONTENT_UPDATE]), "Tidied"));
        this.jobs.register("content.bulkDuplicate", (j, h) => this.run(j, h, (ws, id, uid) => this.entries.duplicate(ws, uid, id), "Duplicated"));
        // Only someone allowed to publish can queue this job (see the controller), so
        // each entry is scheduled with that right; the usual rules still apply per
        // entry (required fields, approvals), and failures are listed in the result.
        this.jobs.register("content.bulkSchedule", (j, h) => {
            const scheduledAt = (j.payload as { scheduledAt?: string })?.scheduledAt;
            return this.run(j, h, (ws, id, uid) => this.entries.update(ws, id, { status: "SCHEDULED", scheduledAt }, uid, undefined, [PERMISSIONS.CONTENT_PUBLISH]), "Scheduled");
        });
        this.jobs.register("content.bulkDelete", async (j, h) => {
            // A big delete takes a workspace snapshot first (master rollback point).
            const { ids, query } = j.payload as BulkPayload;
            const count = query ? j.total : (ids?.length ?? 0);
            // Not queued behind a rollback to delete from what it puts back.
            assertWritable();
            await this.backups.beforeBulkDelete(j.workspaceId, count, "entries").catch(() => {
                throw new Error("The safety backup failed, so nothing was deleted.");
            });
            return this.run(j, h, (ws, id, uid) => this.entries.remove(ws, id, uid), "Deleted");
        });
        this.jobs.register("content.fillAltFromAssets", (j, h) => this.fillAltFromAssets(j, h));
    }

    /**
     * One-off backfill: give every library image already used on a page the asset's
     * alt text where the page has none (paired alt fields, rich text and body <img>).
     * Saved through the normal update path, so a live page gets a pending draft to
     * approve and publish rather than changing on the site; drafts are edited in
     * place. Author-written alt text is never overwritten. Safe to run again.
     */
    private async fillAltFromAssets(job: JobRow, helpers: JobHelpers) {
        const ws = job.workspaceId;
        const media = await this.prisma.media.findMany({ where: { workspaceId: ws, alt: { not: null } }, select: { url: true, alt: true } });
        const altByKey = new Map(media.filter((m) => m.alt?.trim()).map((m) => [m.url.split("/").pop() ?? "", m.alt!.trim()]));
        // Match on the unique object key, so relative /media/<key> and CDN URLs both resolve.
        const altFor = (url: string) => altByKey.get(url.split(/[?#]/)[0].split("/").pop() ?? "");

        const components = await this.entries.componentMap(ws);
        await helpers.setTotal(await this.prisma.contentEntry.count({ where: { workspaceId: ws } }));

        let updated = 0;
        let checked = 0;
        const failures: { id: string; label: string; reason: string }[] = [];
        let failed = 0;
        for await (const e of this.bodies(ws)) {
            // A live page's edits stage onto its pending draft, so fill from that copy.
            const source = ((e.status === "PUBLISHED" ? e.draftData ?? e.data : e.data) ?? {}) as Record<string, unknown>;
            const patch = altByKey.size ? altBackfillPatch(fieldsOf(e.contentType.schema), source, components, altFor) : {};
            if (Object.keys(patch).length) {
                try {
                    await this.entries.update(ws, e.id, { data: patch }, job.userId);
                    updated++;
                } catch (err) {
                    failed++;
                    if (failures.length < MAX_FAILURES) failures.push({ id: e.id, label: await this.entryLabel(ws, e.id), reason: err instanceof Error ? err.message : "Failed" });
                }
            }
            checked++;
            await helpers.progress(checked - failed, failed, failures.at(-1)?.reason);
        }
        const summary = `Filled alt text on ${updated} page${updated === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
        return { summary, result: { done: updated, failed, failures } };
    }

    /** Every entry with its body, a batch at a time. */
    private async *bodies(workspaceId: string) {
        for (let after = ""; ; ) {
            const ids = (await this.prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContentEntry" WHERE "workspaceId" = ${workspaceId} AND "id" > ${after} ORDER BY "id" LIMIT 200`).map((r) => r.id);
            if (!ids.length) return;
            yield* await this.prisma.contentEntry.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, data: true, draftData: true, contentType: { select: { schema: true } } } });
            after = ids[ids.length - 1];
        }
    }

    private async run(
        job: JobRow,
        helpers: JobHelpers,
        op: (workspaceId: string, id: string, userId: string) => Promise<unknown>,
        verb: string,
    ) {
        const { ids, query } = (job.payload ?? {}) as BulkPayload;
        await helpers.setTotal(query ? job.total : (ids?.length ?? 0));
        let done = 0;
        const failures: { id: string; label: string; reason: string }[] = [];
        let failed = 0;
        for await (const ids of this.targets(job)) {
            await eachLimit(ids, CONCURRENCY, async (id) => {
                try {
                    await op(job.workspaceId, id, job.userId);
                    done++;
                } catch (e) {
                    failed++;
                    if (failures.length < MAX_FAILURES) failures.push({ id, label: await this.entryLabel(job.workspaceId, id), reason: this.reasonOf(e) });
                }
                await helpers.progress(done, failed, failures.at(-1)?.reason);
                await this.entries.room?.();
            });
        }
        const summary = `${verb} ${done} item${done === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
        return { summary, result: { done, failed, failures } };
    }

    /** What a bulk job works on: the ids it was given, or everything that matches its filters. */
    private async *targets(job: JobRow): AsyncGenerator<string[]> {
        const { ids, query, allowed, before } = (job.payload ?? {}) as BulkPayload;
        if (!query) return void (yield ids ?? []);
        // Dates come back out of the stored payload as text.
        const q = { ...query, from: query.from && new Date(query.from), to: query.to && new Date(query.to) };
        for (let after = ""; ; ) {
            const next = await this.lists.idsAfter(job.workspaceId, q, allowed ?? null, after, new Date(before ?? Date.now()), 500);
            if (!next.length) return;
            yield next;
            after = next[next.length - 1];
        }
    }

    /** Why an entry failed, naming the field when validation stopped it
     *  ("contentSections: This field is required.") rather than just "Validation failed.". */
    private reasonOf(e: unknown): string {
        if (e instanceof HttpException) {
            const r = e.getResponse() as { message?: string; errors?: Record<string, string>; issues?: { text: string }[] } | string;
            // Formatting rules already say where and what, in a full sentence: use it as is.
            if (typeof r === "object" && r.issues?.length) return `${r.issues[0].text}${r.issues.length > 1 ? ` (and ${r.issues.length - 1} more)` : ""}`;
            if (typeof r === "object" && r.errors) {
                const [field, msg] = Object.entries(r.errors)[0] ?? [];
                if (field) return `${field}: ${msg}`;
            }
        }
        return e instanceof Error ? e.message : "Failed";
    }

    /** A human label for a failed entry (its title, else slug, else id) for the report. */
    private async entryLabel(workspaceId: string, id: string): Promise<string> {
        const e = await this.prisma.contentEntry.findFirst({ where: { id, workspaceId }, select: { data: true, slug: true } }).catch(() => null);
        const title = (e?.data as { title?: string } | null)?.title;
        return typeof title === "string" && title.trim() ? title.trim() : e?.slug || id;
    }
}
