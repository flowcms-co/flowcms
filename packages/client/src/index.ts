/**
 * @flowcms/client — the official JavaScript client for Flow CMS.
 *
 *   import { createClient } from "@flowcms/client";
 *   const flow = createClient({ url: "https://your-cms/api", token: "flw_..." });
 *   const { data } = await flow.list("articles", { limit: 10, sort: "publishedAt:desc" });
 *   const post     = await flow.get("articles", "my-slug");
 *   await flow.create("articles", { title: "Hello", data: { body: "<p>Hi</p>" } }); // agent token
 *
 * Zero dependencies. Works in the browser and Node 18+ (uses the global fetch).
 */

export type FetchLike = typeof fetch;

export type ClientOptions = {
    /** Your Flow CMS API base URL, e.g. "https://cms.example.com/api". */
    url: string;
    /** An API token from Settings → API Keys (Content/Preview to read, Agent/Admin to write). */
    token: string;
    /** Optional custom fetch (defaults to the global fetch). */
    fetch?: FetchLike;
};

export type ListOptions = {
    limit?: number;
    offset?: number;
    /** "field:asc" | "field:desc" (publishedAt, createdAt, updatedAt, slug, id). */
    sort?: string;
    /** Only return these data fields. */
    fields?: string[];
    locale?: string;
    /** Equality filters on data fields (or top-level slug). */
    filters?: Record<string, string | number | boolean>;
};

export type Entry = Record<string, unknown> & { id: string; slug: string | null; locale: string; publishedAt: string | null };
export type ListResult = { data: Entry[]; meta?: { total: number; limit: number; offset: number } };
export type WriteBody = { title?: string; slug?: string; locale?: string; status?: string; scheduledAt?: string; data?: Record<string, unknown> };
/** A reviewer's sign-off decision on an entry. */
export type Review = { reviewer: string; decision: "APPROVED" | "CHANGES_REQUESTED"; note: string | null; at: string };
/** Sign-off state for an entry: recorded decisions + the workspace approval policy. */
export type ReviewState = {
    status: string;
    approvalsRequired: number;
    approvals: number;
    isApproved: boolean;
    /** Whether approval is licensed/enforced for this workspace. */
    enforced: boolean;
    reviews: Review[];
};

/** A content-model field as Studio stores it. */
export type ModelField = {
    id?: string;
    name: string;
    type: string;
    required?: boolean;
    repeatable?: boolean;
    multiple?: boolean;
    fields?: ModelField[];
    componentApiId?: string;
    allowedComponents?: string[];
    referencedTypeId?: string;
    validation?: Record<string, unknown>;
    [k: string]: unknown;
};
export type ModelType = { id: string; name: string; apiId: string; kind: "COLLECTION" | "SINGLE" | "COMPONENT"; fields: ModelField[]; entryCount: number; [k: string]: unknown };
/** Which half of the model: content types or reusable components. */
export type ModelGroup = "types" | "components";
/** `dryRun` returns the result without saving; `confirm` is required for changes that drop stored data. */
export type ModelWriteOptions = { dryRun?: boolean; confirm?: boolean };

export type LinkSuggestion = {
    sourceId: string;
    sourceTitle: string;
    sourcePath: string;
    targetId: string;
    targetTitle: string;
    targetUrl: string;
    /** The text to link; empty when the page has no phrase for this target. */
    anchor: string;
    snippet: string;
};
export type LinkSuggestions = { opportunities: LinkSuggestion[]; orphans: { id: string; path: string; title: string }[]; siteUrl: string | null; scannedAt: string };

export class FlowError extends Error {
    constructor(
        message: string,
        public status: number,
        public body?: unknown,
    ) {
        super(message);
        this.name = "FlowError";
    }
}

/** A plain query string from defined values (filters for history and media). */
function params(obj: Record<string, string | number | boolean | undefined>): string {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : "";
}

function qs(opts: ListOptions = {}): string {
    const p = new URLSearchParams();
    if (opts.limit != null) p.set("limit", String(opts.limit));
    if (opts.offset != null) p.set("offset", String(opts.offset));
    if (opts.sort) p.set("sort", opts.sort);
    if (opts.locale) p.set("locale", opts.locale);
    if (opts.fields?.length) p.set("fields", opts.fields.join(","));
    for (const [k, v] of Object.entries(opts.filters ?? {})) p.set(`filters[${k}]`, String(v));
    const s = p.toString();
    return s ? `?${s}` : "";
}

export type FlowClient = ReturnType<typeof createClient>;

export function createClient(options: ClientOptions) {
    const base = options.url.replace(/\/$/, "");
    const doFetch: FetchLike = options.fetch ?? (globalThis.fetch as FetchLike);
    if (!doFetch) throw new Error("No fetch available — pass options.fetch in older Node runtimes.");

    async function request<T>(path: string, init?: RequestInit): Promise<T> {
        const res = await doFetch(`${base}${path}`, {
            ...init,
            headers: {
                Authorization: `Bearer ${options.token}`,
                ...(init?.body ? { "Content-Type": "application/json" } : {}),
                ...(init?.headers ?? {}),
            },
        });
        const text = await res.text();
        const json = text ? JSON.parse(text) : null;
        if (!res.ok) {
            const msg = (json && (json.message || json.error)) || res.statusText;
            throw new FlowError(Array.isArray(msg) ? msg.join(", ") : String(msg), res.status, json);
        }
        return json as T;
    }

    return {
        /** List published entries of a content type. */
        list(type: string, opts?: ListOptions): Promise<ListResult> {
            return request<ListResult>(`/public/${type}${qs(opts)}`);
        },
        /** Fetch one published entry by id or slug. */
        async get(type: string, idOrSlug: string, opts?: ListOptions): Promise<Entry> {
            const r = await request<{ data: Entry }>(`/public/${type}/${idOrSlug}${qs(opts)}`);
            return r.data;
        },
        /** Fetch a single-type entry. */
        async single(type: string, opts?: ListOptions): Promise<Entry | null> {
            const r = await request<{ data: Entry | null }>(`/public/${type}${qs(opts)}`);
            return (r as { data?: Entry | null }).data ?? null;
        },
        /** Run a GraphQL query against /graphql. Returns the `data` payload. */
        async graphql<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T> {
            const r = await request<{ data: T; errors?: { message: string }[] }>(`/graphql`, {
                method: "POST",
                body: JSON.stringify({ query, variables }),
            });
            if (r.errors?.length) throw new FlowError(r.errors.map((e) => e.message).join(", "), 200, r);
            return r.data;
        },

        // ── Write — requires an Agent or Admin token ──
        types(): Promise<{ id: string; name: string; apiId: string }[]> {
            return request(`/agent/types`);
        },
        create(type: string, body: WriteBody): Promise<Entry> {
            return request(`/agent/${type}`, { method: "POST", body: JSON.stringify(body) });
        },
        update(type: string, id: string, body: WriteBody): Promise<Entry> {
            return request(`/agent/${type}/${id}`, { method: "PATCH", body: JSON.stringify(body) });
        },
        publish(type: string, id: string): Promise<Entry> {
            return request(`/agent/${type}/${id}/publish`, { method: "POST" });
        },
        unpublish(type: string, id: string): Promise<Entry> {
            return request(`/agent/${type}/${id}/unpublish`, { method: "POST" });
        },
        /** Schedule an entry to auto-publish at `when` (ISO 8601). Needs content.publish. */
        schedule(type: string, id: string, when: string | Date): Promise<Entry> {
            const scheduledAt = typeof when === "string" ? when : when.toISOString();
            return request(`/agent/${type}/${id}`, { method: "PATCH", body: JSON.stringify({ status: "SCHEDULED", scheduledAt }) });
        },
        /** Submit a draft for review (moves it to IN_REVIEW). Needs content.update. */
        submitForReview(type: string, id: string): Promise<Entry> {
            return request(`/agent/${type}/${id}`, { method: "PATCH", body: JSON.stringify({ status: "IN_REVIEW" }) });
        },
        /** Read the sign-off state (decisions + approval policy) for an entry. */
        reviews(type: string, id: string): Promise<ReviewState> {
            return request(`/agent/${type}/${id}/reviews`);
        },
        /** Record a reviewer decision. Attributed to the user who created the token. Needs content.publish. */
        review(type: string, id: string, decision: "approve" | "request_changes", note?: string): Promise<ReviewState> {
            return request(`/agent/${type}/${id}/review`, { method: "POST", body: JSON.stringify({ decision, note }) });
        },
        /** Approve a published entry's pending draft (step 1 of Approve → Publish). Needs content.publish. */
        approveDraft(type: string, id: string): Promise<Entry> {
            return request(`/agent/${type}/${id}/approve-draft`, { method: "POST" });
        },
        /** Discard a published entry's pending draft and keep the live version. Needs content.update. */
        discardDraft(type: string, id: string): Promise<Entry> {
            return request(`/agent/${type}/${id}/discard-draft`, { method: "POST" });
        },
        /** Set field paths on many entries of a type (max 500; never changes status). Needs content.update. */
        bulkSet(type: string, body: { where?: { slug?: string[]; id?: string[]; status?: string }; set: Record<string, unknown>; dryRun?: boolean }): Promise<unknown> {
            return request(`/agent/${type}/bulk`, { method: "PATCH", body: JSON.stringify(body) });
        },
        /** Delete an entry into "Deleted items" (restorable for 30 days). */
        remove(type: string, id: string): Promise<{ ok: boolean }> {
            return request(`/agent/${type}/${id}`, { method: "DELETE" });
        },

        // ── Internal link suggestions ──
        links: {
            /** Places where one page names another without linking. Needs content.read. */
            list(): Promise<LinkSuggestions> {
                return request(`/agent/seo/internal-links`);
            },
            count(): Promise<{ opportunities: number; withPhrase: number; orphans: number }> {
                return request(`/agent/seo/internal-links/count`);
            },
            /** Add one link to a published page as a draft; nothing goes live. Needs content.update. */
            apply(body: { sourceId: string; targetId: string; anchor: string }): Promise<{ ok: boolean; url?: string; alreadyLinked: boolean }> {
                return request(`/agent/seo/internal-links/apply`, { method: "POST", body: JSON.stringify(body) });
            },
            /** Many links on one page in one draft save. Needs content.update and the link_assist licence. */
            applyMany(body: { sourceId: string; links: { targetId: string; anchor: string }[] }): Promise<{ ok: boolean; applied: number; alreadyLinked: string[]; failed: { targetId: string; anchor: string }[]; urls: string[] }> {
                return request(`/agent/seo/internal-links/apply-many`, { method: "POST", body: JSON.stringify(body) });
            },
        },

        // ── History ──
        /** The content and media activity log: who changed what, with field diffs. Needs content.read. */
        activity(filter: { entry?: string; user?: string; action?: string; type?: string; q?: string; from?: string; to?: string; limit?: number; offset?: number } = {}): Promise<{ items: unknown[]; total: number }> {
            return request(`/agent/activity${params(filter)}`);
        },
        versions(type: string, id: string): Promise<unknown[]> {
            return request(`/agent/${type}/${id}/versions`);
        },
        /** One version (number or id) with its content and its diff against the live version. */
        version(type: string, id: string, v: string | number): Promise<unknown> {
            return request(`/agent/${type}/${id}/versions/${v}`);
        },
        /** Restore a version as a draft (default) or live now. Needs the content.restore scope. */
        restore(type: string, id: string, v: string | number, body: { mode?: "draft" | "publish"; reason?: string; fields?: string[] } = {}): Promise<Entry> {
            return request(`/agent/${type}/${id}/versions/${v}/restore`, { method: "POST", body: JSON.stringify(body) });
        },

        // ── Content model — needs the model.read / model.update / model.delete scopes ──
        model: {
            list(group: ModelGroup = "types"): Promise<ModelType[]> {
                return request(`/agent/model/${group}`);
            },
            /** One type or component by apiId or id. */
            get(group: ModelGroup, ref: string): Promise<ModelType> {
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}`);
            },
            create(group: ModelGroup, body: { name: string; apiId?: string; kind?: "COLLECTION" | "SINGLE"; schema: Record<string, unknown> }, o: ModelWriteOptions = {}): Promise<ModelType> {
                return request(`/agent/model/${group}${params(o)}`, { method: "POST", body: JSON.stringify(body) });
            },
            /** Schema keys you send replace the stored ones; `schema.fields` replaces the whole list. */
            update(group: ModelGroup, ref: string, body: { name?: string; apiId?: string; draftAndPublish?: boolean; schema?: Record<string, unknown> }, o: ModelWriteOptions = {}): Promise<ModelType> {
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}${params(o)}`, { method: "PATCH", body: JSON.stringify(body) });
            },
            addField(group: ModelGroup, ref: string, field: ModelField, o: ModelWriteOptions & { position?: number } = {}): Promise<ModelType> {
                const { position, ...q } = o;
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}/fields${params(q)}`, { method: "POST", body: JSON.stringify({ field, position }) });
            },
            updateField(group: ModelGroup, ref: string, field: string, changes: Partial<ModelField>, o: ModelWriteOptions = {}): Promise<ModelType> {
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}/fields/${encodeURIComponent(field)}${params(o)}`, { method: "PATCH", body: JSON.stringify({ changes }) });
            },
            /** Needs model.delete and `{ confirm: true }`. */
            removeField(group: ModelGroup, ref: string, field: string, o: ModelWriteOptions = {}): Promise<ModelType> {
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}/fields/${encodeURIComponent(field)}${params(o)}`, { method: "DELETE" });
            },
            /** Deletes the type and every entry of it. Needs model.delete and `{ confirm: true }`. */
            remove(group: ModelGroup, ref: string, o: ModelWriteOptions = {}): Promise<{ ok: boolean }> {
                return request(`/agent/model/${group}/${encodeURIComponent(ref)}${params(o)}`, { method: "DELETE" });
            },
        },

        // ── Media — needs the media.read / media.write / media.delete scopes ──
        assets(filter: { q?: string; folder?: string; type?: string; width?: number; height?: number; unused?: boolean; missingAlt?: boolean; tag?: string; limit?: number; offset?: number } = {}): Promise<{ items: unknown[]; total: number }> {
            return request(`/agent/assets${params(filter)}`);
        },
        asset(id: string): Promise<unknown> {
            return request(`/agent/assets/${id}`);
        },
        assetUsage(id: string): Promise<{ id: string; used: boolean; entries: unknown[] }> {
            return request(`/agent/assets/${id}/usage`);
        },
        /** Import a file from a URL. (For a file upload, POST multipart `file` to /agent/assets.) */
        importAsset(body: { url: string; alt?: string; caption?: string; folder?: string; tags?: string[] }): Promise<unknown> {
            return request(`/agent/assets`, { method: "POST", body: JSON.stringify(body) });
        },
        updateAsset(id: string, body: { alt?: string; caption?: string; filename?: string; folder?: string; tags?: string[] }): Promise<unknown> {
            return request(`/agent/assets/${id}`, { method: "PATCH", body: JSON.stringify(body) });
        },
        updateAssets(items: { id: string; alt?: string; caption?: string; filename?: string; folder?: string; tags?: string[] }[]): Promise<unknown> {
            return request(`/agent/assets`, { method: "PATCH", body: JSON.stringify({ items }) });
        },
        /** Swap an asset's file for the one at `url`, keeping its id. */
        replaceAsset(id: string, url: string): Promise<unknown> {
            return request(`/agent/assets/${id}/replace`, { method: "POST", body: JSON.stringify({ url }) });
        },
        removeAsset(id: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean }> {
            return request(`/agent/assets/${id}${opts.force ? "?force=true" : ""}`, { method: "DELETE" });
        },
    };
}
