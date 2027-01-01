import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Prisma, type ElementTemplate } from "@flowcms/db";
import { elementTemplate } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { linksTemplate } from "../common/entry-uses";
import { eachLimit } from "../common/task-queue";
import { AuditService } from "../audit/audit.service";
import { ContentEntriesService } from "../content/content-entries.service";

export type TemplateInput = { name: string; element: string; values: unknown };
type Usage = { id: string; title: string | null; slug: string; status: string };

const MAX_NAME = 80;
const MAX_IMPORT = 200;
/** Deep equality that ignores key order (Postgres jsonb does not keep it). */
const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** Entries named, and counted, per template at most: one can be on every page of a large site. */
const USED_ON_MAX = 500;
const PAGES_MAX = 10_000;

function cleanName(v: unknown): string {
    const n = typeof v === "string" ? v.trim() : "";
    if (!n) throw new BadRequestException("A template needs a name.");
    if (n.length > MAX_NAME) throw new BadRequestException(`A template name is at most ${MAX_NAME} characters.`);
    return n;
}

/** The element's own validation; throws a 400 naming every problem. */
function checkValues(element: unknown, values: unknown, label = ""): void {
    const t = typeof element === "string" ? elementTemplate(element) : undefined;
    if (!t) throw new BadRequestException(`${label}Unknown element “${String(element)}”.`);
    if (values === null || typeof values !== "object" || Array.isArray(values)) throw new BadRequestException(`${label}The values must be an object.`);
    const problems = t.validate(values);
    if (problems.length) throw new BadRequestException(problems.map((p) => `${label}${p}`));
}

const dto = (t: ElementTemplate) => ({ id: t.id, name: t.name, element: t.element, values: t.values, createdAt: t.createdAt, updatedAt: t.updatedAt });

@Injectable()
export class ElementTemplatesService {
    private readonly logger = new Logger(ElementTemplatesService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly entries: ContentEntriesService,
        @Optional() private readonly audit?: AuditService,
    ) {}

    /** Entries whose stored body links a template, found by index. At most `take` of them. */
    private usage(workspaceId: string, id: string, take = USED_ON_MAX): Promise<Usage[]> {
        return this.prisma.$queryRaw<Usage[]>`
            SELECT e.id, e.title, e.slug, e.status::text AS status FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND ${linksTemplate(id)} LIMIT ${take}`;
    }

    /** How many entries link a template, counted up to PAGES_MAX. */
    private async pages(workspaceId: string, id: string): Promise<number> {
        const [{ n }] = await this.prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM (SELECT 1 FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND ${linksTemplate(id)} LIMIT ${PAGES_MAX}) x`;
        return Number(n);
    }

    private async find(workspaceId: string, id: string) {
        const t = await this.prisma.elementTemplate.findFirst({ where: { id, workspaceId } });
        if (!t) throw new NotFoundException("Template not found.");
        return t;
    }

    private async log(workspaceId: string, action: string, t: { id: string; name: string }, metadata?: Record<string, unknown>) {
        await this.audit?.log({ workspaceId, action: `element_template.${action}`, resource: "ElementTemplate", resourceId: t.id, title: t.name, metadata: metadata ?? null });
    }

    /** Tell subscriber sites the pages using this template now deliver differently. */
    private async announce(workspaceId: string, id: string) {
        const live = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT e.id FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND e.status = 'PUBLISHED' AND ${linksTemplate(id)}
              -- in the live copy, not only the draft; a quote is escaped inside jsonb text
              AND strpos(e.data::text, ${`data-template=\\"${id}\\"`}) > 0`;
        await this.tell(workspaceId, live.map((p) => p.id));
        return live.length;
    }

    /** Thousands of pages go out in the background: nobody waits on a screen for that. */
    private async tell(workspaceId: string, ids: string[]) {
        const sent = this.entries.announceChanged(workspaceId, ids);
        if (ids.length <= 500) return sent;
        sent.catch((e: Error) => this.logger.warn(`telling the site about changed pages failed: ${e.message}`));
    }

    /** Insert and catch a name clash as a plain 409. */
    private async insert(data: Prisma.ElementTemplateUncheckedCreateInput) {
        try {
            return await this.prisma.elementTemplate.create({ data });
        } catch (e) {
            if ((e as { code?: string }).code === "P2002") throw new ConflictException(`A template named “${data.name}” already exists.`);
            throw e;
        }
    }

    async list(workspaceId: string) {
        const rows = await this.prisma.elementTemplate.findMany({ where: { workspaceId }, orderBy: { name: "asc" } });
        const pages = new Map<string, number>();
        await eachLimit(rows, 4, async (t) => pages.set(t.id, await this.pages(workspaceId, t.id)));
        return rows.map((t) => ({ ...dto(t), pages: pages.get(t.id) ?? 0 }));
    }

    async get(workspaceId: string, id: string) {
        const t = await this.find(workspaceId, id);
        const [pages, usedOn] = await Promise.all([this.pages(workspaceId, id), this.usage(workspaceId, id)]);
        return { ...dto(t), pages, usedOn };
    }

    async create(workspaceId: string, body: { name?: unknown; element?: unknown; values?: unknown }, userId: string) {
        const name = cleanName(body.name);
        checkValues(body.element, body.values);
        const t = await this.insert({ workspaceId, name, element: body.element as string, values: body.values as Prisma.InputJsonValue, createdById: userId });
        await this.log(workspaceId, "create", t, { element: t.element });
        return { ...dto(t), pages: 0 };
    }

    async update(workspaceId: string, id: string, body: { name?: unknown; values?: unknown }) {
        const t = await this.find(workspaceId, id);
        const data: Prisma.ElementTemplateUpdateInput = {};
        if (body.name !== undefined) data.name = cleanName(body.name);
        const valuesChanged = body.values !== undefined && !same(body.values, t.values);
        if (body.values !== undefined) {
            checkValues(t.element, body.values);
            data.values = body.values as Prisma.InputJsonValue;
        }
        let row: ElementTemplate;
        try {
            row = await this.prisma.elementTemplate.update({ where: { id }, data });
        } catch (e) {
            if ((e as { code?: string }).code === "P2002") throw new ConflictException(`A template named “${String(body.name)}” already exists.`);
            throw e;
        }
        await this.log(workspaceId, "update", row, { renamedFrom: row.name !== t.name ? t.name : undefined, valuesChanged });
        const pages = valuesChanged ? await this.announce(workspaceId, id) : await this.pages(workspaceId, id);
        return { ...dto(row), pages };
    }

    async duplicate(workspaceId: string, id: string, name: unknown, userId: string) {
        const src = await this.find(workspaceId, id);
        const t = await this.insert({ workspaceId, name: cleanName(name), element: src.element, values: src.values as Prisma.InputJsonValue, createdById: userId });
        await this.log(workspaceId, "duplicate", t, { from: src.id, fromName: src.name });
        return { ...dto(t), pages: 0 };
    }

    /** Refuses while pages link to it (409 naming them) unless forced. A forced delete leaves those pages on their stored snapshot. */
    async remove(workspaceId: string, id: string, force: boolean) {
        const t = await this.find(workspaceId, id);
        const pages = await this.pages(workspaceId, id);
        if (pages && !force)
            throw new ConflictException({ statusCode: 409, message: `“${t.name}” is used on ${pages.toLocaleString("en-US")}${pages === PAGES_MAX ? " or more" : ""} ${pages === 1 ? "page" : "pages"}. Delete it anyway and they keep their last saved values.`, entries: await this.usage(workspaceId, id) });
        const linked = pages ? await this.usage(workspaceId, id, 2_000_000) : [];
        await this.prisma.elementTemplate.delete({ where: { id } });
        await this.log(workspaceId, "delete", t, { forced: force && pages > 0, pages });
        if (linked.length) await this.tell(workspaceId, linked.map((p) => p.id));
        return { ok: true, pages };
    }

    async export(workspaceId: string): Promise<TemplateInput[]> {
        const rows = await this.prisma.elementTemplate.findMany({ where: { workspaceId }, orderBy: { name: "asc" } });
        return rows.map((t) => ({ name: t.name, element: t.element, values: t.values }));
    }

    /** All or nothing: every item is checked first, then the batch is upserted by name in one transaction. */
    async import(workspaceId: string, body: unknown, userId: string) {
        if (!Array.isArray(body) || !body.length) throw new BadRequestException("Send a JSON array of { name, element, values }.");
        if (body.length > MAX_IMPORT) throw new BadRequestException(`Import at most ${MAX_IMPORT} templates at a time.`);
        const items: TemplateInput[] = [];
        const seen = new Set<string>();
        const existing = new Map((await this.prisma.elementTemplate.findMany({ where: { workspaceId } })).map((t) => [t.name, t]));
        const errors: string[] = [];
        body.forEach((raw, i) => {
            const label = `Item ${i + 1}: `;
            try {
                const it = (raw ?? {}) as { name?: unknown; element?: unknown; values?: unknown };
                const name = cleanName(it.name);
                checkValues(it.element, it.values);
                if (seen.has(name)) throw new BadRequestException(`“${name}” appears twice.`);
                const prev = existing.get(name);
                if (prev && prev.element !== it.element) throw new BadRequestException(`“${name}” already exists as a ${prev.element}; an element kind cannot change.`);
                seen.add(name);
                items.push({ name, element: it.element as string, values: it.values });
            } catch (e) {
                const r = (e as BadRequestException).getResponse?.() as { message?: string | string[] } | string | undefined;
                const msg = typeof r === "string" ? r : r?.message ?? String(e);
                for (const m of Array.isArray(msg) ? msg : [msg]) errors.push(`${label}${m}`);
            }
        });
        if (errors.length) throw new BadRequestException(errors);

        const touched: { row: ElementTemplate; created: boolean; changed: boolean }[] = [];
        await this.prisma.$transaction(async (tx) => {
            for (const it of items) {
                const prev = existing.get(it.name);
                const values = it.values as Prisma.InputJsonValue;
                if (prev) touched.push({ row: await tx.elementTemplate.update({ where: { id: prev.id }, data: { values } }), created: false, changed: !same(prev.values, it.values) });
                else touched.push({ row: await tx.elementTemplate.create({ data: { workspaceId, name: it.name, element: it.element, values, createdById: userId } }), created: true, changed: false });
            }
        });
        const created = touched.filter((t) => t.created).length;
        await this.audit?.log({ workspaceId, action: "element_template.import", resource: "ElementTemplate", title: `${items.length} templates`, metadata: { created, updated: items.length - created } });
        for (const t of touched) if (t.changed) await this.announce(workspaceId, t.row.id);
        return { created, updated: items.length - created };
    }
}
