"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_BANDS } from "@flowcms/shared";
import Card from "@/components/ui/Card";
import Icon from "@/components/ui/Icon";
import Select from "@/components/ui/Select";
import Switch from "@/components/ui/Switch";
import { confirm } from "@/components/providers/ConfirmProvider";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { Bands, Rule } from "@/lib/similarity";

type TypeField = { name: string; type: string; referencedTypeId?: string; mappedByField?: string };
type CType = { id: string; apiId: string; name: string; fields: TypeField[] };
type Draft = Rule & { isNew: boolean; bandText: Record<keyof Bands, string> };

const NONE = "";
const BAND_INPUTS: { k: keyof Bands; label: string; pct: boolean; hint: string }[] = [
    { k: "greenMean", label: "Green: shared up to (%)", pct: true, hint: "A cluster at or under this is healthy, if it also has enough unique words." },
    { k: "greenWords", label: "Green: unique words at least", pct: false, hint: "Unique words per page needed for green." },
    { k: "redMean", label: "Red: shared over (%)", pct: true, hint: "Over this share is red." },
    { k: "redWords", label: "Red: unique words under", pct: false, hint: "Fewer unique words than this is red." },
];
const fresh = (r?: Rule): Draft => ({
    key: r?.key ?? "",
    contentTypeApiId: r?.contentTypeApiId ?? "",
    groupByField: r?.groupByField ?? "",
    hubField: r?.hubField ?? "",
    maskFields: r?.maskFields ?? [],
    excludeFields: r?.excludeFields ?? [],
    includeDrafts: r?.includeDrafts ?? true,
    isNew: !r,
    bandText: Object.fromEntries(BAND_INPUTS.map(({ k, pct }) => {
        const v = r?.bands?.[k];
        return [k, typeof v === "number" ? String(pct ? Math.round(v * 100) : v) : ""];
    })) as Record<keyof Bands, string>,
});
const bandsOf = (d: Draft): Partial<Bands> | undefined => {
    const out: Partial<Bands> = {};
    for (const { k, pct } of BAND_INPUTS) if (d.bandText[k].trim() !== "" && !Number.isNaN(Number(d.bandText[k]))) out[k] = pct ? Number(d.bandText[k]) / 100 : Number(d.bandText[k]);
    return Object.keys(out).length ? out : undefined;
};
const bodyOf = (d: Draft) => ({
    contentTypeApiId: d.contentTypeApiId,
    groupByField: d.groupByField || undefined,
    hubField: d.hubField || undefined,
    maskFields: d.maskFields,
    excludeFields: d.excludeFields,
    includeDrafts: d.includeDrafts,
    bands: bandsOf(d),
});

const Chips = ({ label, options, value, onChange }: { label: string; options: string[]; value: string[]; onChange: (v: string[]) => void }) => (
    <div className="min-w-0">
        <p className="mb-1.5 text-caption-1 font-semibold text-black dark:text-white">{label}</p>
        {!options.length ? <p className="text-caption-2 text-grey">Pick a content type first.</p> : (
            <div className="flex flex-wrap gap-1.5">
                {[...new Set([...options, ...value])].map((o) => {
                    const on = value.includes(o);
                    return (
                        <button key={o} type="button" aria-pressed={on} onClick={() => onChange(on ? value.filter((v) => v !== o) : [...value, o])} className={cn("max-w-full truncate rounded-md px-2 py-1 text-caption-2 font-semibold", on ? "bg-primary text-white" : "bg-lavender-mist text-grey hover:text-primary dark:bg-dark-3")} title={o}>{o}</button>
                    );
                })}
            </div>
        )}
    </div>
);

const SimilarityRules = ({ onChanged }: { onChanged?: () => void }) => {
    const [rules, setRules] = useState<Rule[]>([]);
    const [suggested, setSuggested] = useState(false);
    // The last rule was deleted on purpose: nothing is suggested until the person asks for it.
    const [off, setOff] = useState(false);
    const [types, setTypes] = useState<CType[]>([]);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        const r = await api<{ rules: Rule[]; suggested: boolean; off?: boolean }>("/seo/similarity/rules").catch(() => ({ rules: [] as Rule[], suggested: false, off: false }));
        setRules(r.rules);
        setSuggested(r.suggested);
        setOff(!!r.off);
    }, []);
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time fetch on mount
        void load();
        api<CType[]>("/content-types").then(setTypes).catch(() => setTypes([]));
    }, [load]);

    const type = types.find((t) => t.apiId === draft?.contentTypeApiId);
    const refs = useMemo(() => (type?.fields ?? []).filter((f) => f.type === "Reference" && !f.mappedByField), [type]);
    const own = useMemo(() => (type?.fields ?? []).filter((f) => f.type !== "Reference").map((f) => f.name), [type]);
    const maskOptions = useMemo(() => [...own, ...refs.flatMap((r) => (types.find((t) => t.id === r.referencedTypeId)?.fields ?? []).filter((f) => f.type !== "Reference").map((f) => `${r.name}.${f.name}`))], [own, refs, types]);
    const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

    const save = async () => {
        if (!draft) return;
        setBusy(true);
        setError("");
        try {
            // Stored rules replace the suggested ones, so saving one suggestion keeps the others.
            if (suggested) for (const r of rules.filter((x) => x.key !== draft.key)) await api(`/seo/similarity/rules/${encodeURIComponent(r.key)}`, { method: "PUT", body: JSON.stringify(bodyOf({ ...fresh(r), key: r.key })) });
            await api(`/seo/similarity/rules/${encodeURIComponent(draft.key)}`, { method: "PUT", body: JSON.stringify(bodyOf(draft)) });
            setDraft(null);
            await load();
            onChanged?.();
        } catch (e) {
            setError(e instanceof Error ? e.message : "Could not save the rule.");
        } finally {
            setBusy(false);
        }
    };

    const remove = async (r: Rule) => {
        if (!(await confirm({ title: `Delete the rule "${r.key}"?`, message: "Its pages are no longer grouped. Old reports stay until they age out.", confirmLabel: "Delete", tone: "danger" }))) return;
        try {
            await api(`/seo/similarity/rules/${encodeURIComponent(r.key)}`, { method: "DELETE" });
            await load();
            onChanged?.();
        } catch (e) {
            setError(e instanceof Error ? e.message : "Could not delete the rule.");
        }
    };

    const typeOptions = [{ value: NONE, label: "Choose a content type" }, ...types.map((t) => ({ value: t.apiId, label: t.name }))];
    const refOptions = [{ value: NONE, label: "None" }, ...refs.map((f) => ({ value: f.name, label: f.name }))];

    return (
        <Card className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                    <h2 className="text-h5 text-black dark:text-white">Cluster rules</h2>
                    <p className="text-caption-2 text-grey">A rule says which pages form a cluster, which words to ignore (the city name, say) and where green, amber and red sit.</p>
                </div>
                <button type="button" className="btn-secondary btn-sm gap-1.5" onClick={() => { setError(""); setDraft(fresh()); }}><Icon name="plus" className="h-4 w-4 fill-current" /> Add rule</button>
            </div>

            {!rules.length && off && (
                <div className="flex flex-wrap items-center gap-3">
                    <p className="text-caption-1 text-grey">No rules: pages are not grouped into clusters. Add a rule, or bring back the suggested ones.</p>
                    <button type="button" className="btn-secondary btn-sm" onClick={() => void api("/seo/similarity/rules/_off", { method: "DELETE" }).then(load).then(() => onChanged?.()).catch((e) => setError(e instanceof Error ? e.message : "Could not bring the suggestions back."))}>Use suggested rules</button>
                </div>
            )}
            {!rules.length && !off && <p className="text-caption-1 text-grey">No rules yet. Pages routed by two references (like /service/city) get one suggested for you.</p>}
            <ul className="flex flex-col gap-2">
                {rules.map((r) => (
                    <li key={r.key} className="flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border border-grey-light/70 p-3 dark:border-grey-light/10">
                        <div className="min-w-0 grow">
                            <p className="flex items-center gap-2 text-body-sm font-semibold text-black dark:text-white"><span className="truncate">{r.key}</span>{suggested && <span className="shrink-0 rounded-md bg-primary/10 px-1.5 py-0.5 text-caption-2 font-semibold text-primary dark:text-lilac">Suggested</span>}</p>
                            <p className="truncate text-caption-2 text-grey">{r.contentTypeApiId}{r.groupByField ? `, grouped by ${r.groupByField}` : ", grouped by path prefix"}{r.maskFields.length ? `, ignoring ${r.maskFields.length} field${r.maskFields.length === 1 ? "" : "s"}` : ""}</p>
                        </div>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => { setError(""); setDraft(fresh(r)); }}>{suggested ? "Review and save" : "Edit"}</button>
                        {!suggested && <button type="button" className="btn-ghost btn-sm text-grey hover:text-error" aria-label={`Delete ${r.key}`} onClick={() => void remove(r)}><Icon name="trash" className="h-4 w-4 fill-current" /></button>}
                    </li>
                ))}
            </ul>

            {draft && (
                <div className="flex flex-col gap-4 rounded-2xl bg-lavender-mist/40 p-4 dark:bg-dark-3/30">
                    <h3 className="text-title text-black dark:text-white">{draft.isNew ? "New rule" : `Rule: ${draft.key}`}</h3>
                    <div className="grid gap-3 md:grid-cols-2">
                        {draft.isNew && (
                            <label className="flex flex-col gap-1 text-caption-1 font-semibold text-black dark:text-white">Rule name
                                <input value={draft.key} onChange={(e) => set({ key: e.target.value })} placeholder="city-pages" className="h-11 rounded-lg border border-grey-light bg-white px-3 text-[0.8125rem] font-normal dark:border-grey-light/10 dark:bg-dark-1" />
                            </label>
                        )}
                        <div className="flex flex-col gap-1"><span className="text-caption-1 font-semibold text-black dark:text-white">Content type</span>
                            <Select variant="field" ariaLabel="Content type" value={draft.contentTypeApiId} options={typeOptions} onChange={(v) => set({ contentTypeApiId: v, groupByField: "", hubField: "", maskFields: [], excludeFields: [], ...(draft.isNew && !draft.key ? { key: v.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 64) } : {}) })} /></div>
                        <div className="flex flex-col gap-1"><span className="text-caption-1 font-semibold text-black dark:text-white">Group pages by</span>
                            <Select variant="field" ariaLabel="Group by field" value={draft.groupByField} options={refOptions} onChange={(v) => set({ groupByField: v })} /></div>
                        <div className="flex flex-col gap-1"><span className="text-caption-1 font-semibold text-black dark:text-white">Hub page field</span>
                            <Select variant="field" ariaLabel="Hub field" value={draft.hubField ?? ""} options={refOptions} onChange={(v) => set({ hubField: v })} /></div>
                    </div>
                    <Chips label="Words to ignore (the page's own city, state, nearby areas)" options={maskOptions} value={draft.maskFields} onChange={(v) => set({ maskFields: v })} />
                    <Chips label="Fields left out (text that is meant to repeat, like a disclaimer)" options={own} value={draft.excludeFields} onChange={(v) => set({ excludeFields: v })} />
                    <label className="flex items-center gap-3 text-caption-1 text-black dark:text-white"><Switch aria-label="Include drafts" checked={draft.includeDrafts} onChange={(v) => set({ includeDrafts: v })} /> Include drafts (off scores the live copy only)</label>

                    <div className="flex flex-col gap-2">
                        <p className="text-caption-1 font-semibold text-black dark:text-white">Healthy band</p>
                        <div className="grid gap-3 sm:grid-cols-2">
                            {BAND_INPUTS.map(({ k, label, pct, hint }) => (
                                <label key={k} className="flex flex-col gap-1 text-caption-2 text-grey">
                                    <span className="font-semibold text-black dark:text-white">{label}</span>
                                    <input inputMode="decimal" value={draft.bandText[k]} onChange={(e) => set({ bandText: { ...draft.bandText, [k]: e.target.value } })} placeholder={`${pct ? Math.round(DEFAULT_BANDS[k] * 100) : DEFAULT_BANDS[k]} (default)`} aria-label={label} className="h-11 rounded-lg border border-grey-light bg-white px-3 text-[0.8125rem] text-black dark:border-grey-light/10 dark:bg-dark-1 dark:text-white" />
                                    {hint}
                                </label>
                            ))}
                        </div>
                        {error && <p role="alert" className="rounded-xl bg-error/10 px-3 py-2 text-caption-1 text-error">{error}</p>}
                    </div>

                    <div className="flex flex-wrap gap-2">
                        <button type="button" className="btn-primary btn-sm" disabled={busy || !draft.key || !draft.contentTypeApiId} onClick={() => void save()}>{busy ? "Saving..." : suggested ? "Save rule" : "Save"}</button>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => setDraft(null)}>Cancel</button>
                    </div>
                </div>
            )}
            {!draft && error && <p role="alert" className="rounded-xl bg-error/10 px-3 py-2 text-caption-1 text-error">{error}</p>}
        </Card>
    );
};

export default SimilarityRules;
