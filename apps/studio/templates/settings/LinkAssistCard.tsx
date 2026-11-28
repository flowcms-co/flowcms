"use client";

import { useEffect, useState } from "react";
import Card from "@/components/ui/Card";
import UpgradeLock from "@/components/ui/UpgradeLock";
import { usePlan } from "@/components/providers/LicenseProvider";
import { api, ApiError } from "@/lib/api";

type Settings = { enabled: boolean; maxLinks: number; neverIds: string[]; neverPaths: string[]; weeklyEmail?: boolean };

/**
 * Settings → Integrations → Analytics & Search → Link Assist (Enterprise `link_assist`): on or off, how many
 * links one page may be offered, and the pages that are never linked to. Community keeps the link finder with its defaults.
 */
const LinkAssistCard = () => {
    const { has } = usePlan();
    const licensed = has("link_assist");
    const [cfg, setCfg] = useState<Settings | null>(null);
    const [paths, setPaths] = useState("");
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

    useEffect(() => {
        if (!licensed) return;
        let off = false;
        api<Settings>("/seo/link-assist/settings")
            .then((s) => { if (!off) { setCfg(s); setPaths(s.neverPaths.join("\n")); } })
            .catch(() => { if (!off) setMsg({ ok: false, text: "Could not load the settings." }); });
        return () => { off = true; };
    }, [licensed]);

    const save = async () => {
        if (!cfg) return;
        setBusy(true);
        setMsg(null);
        const neverPaths = paths.split(/[\n,]/).map((p) => p.trim()).filter(Boolean);
        try {
            const saved = await api<Settings>("/seo/link-assist/settings", { method: "PUT", body: JSON.stringify({ enabled: cfg.enabled, maxLinks: cfg.maxLinks, neverIds: cfg.neverIds, neverPaths, weeklyEmail: cfg.weeklyEmail !== false }) });
            setCfg(saved);
            setPaths(saved.neverPaths.join("\n"));
            setMsg({ ok: true, text: "Saved" });
        } catch (e) {
            setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Could not save." });
        } finally {
            setBusy(false);
        }
    };

    return (
        <UpgradeLock
            feature="link_assist"
            title="Link Assist settings"
            description="Turn link suggestions while typing on or off, set how many links a page is offered, and list the pages that are never linked to."
            icon="document"
            includes={["Link Assist while typing in the editor", "A weekly email of link opportunities", "Most links offered per page", "A never-link list, by path", "Bulk apply in Internal links"]}
        >
            <Card>
                <h2 className="mb-1 text-h5 text-black dark:text-white">Link Assist</h2>
                <p className="mb-5 text-caption-2 text-grey">Applies to link suggestions while typing and to the Internal links finder.</p>
                {!cfg && !msg && <p className="text-body-sm text-grey">Loading…</p>}
                {cfg && (
                    <div className="flex flex-col gap-4">
                        <label className="flex items-center gap-2 text-body-sm text-black dark:text-white">
                            <input type="checkbox" checked={cfg.enabled} onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })} />
                            Suggest links while typing
                        </label>
                        <label className="flex items-center gap-2 text-body-sm text-black dark:text-white">
                            <input type="checkbox" checked={cfg.weeklyEmail !== false} onChange={(e) => setCfg({ ...cfg, weeklyEmail: e.target.checked })} />
                            Weekly email of link opportunities
                        </label>
                        <label className="flex max-w-xs flex-col gap-1.5">
                            <span className="text-caption-1 text-grey">Most suggested links per page</span>
                            <input type="number" min={1} max={50} value={cfg.maxLinks} onChange={(e) => setCfg({ ...cfg, maxLinks: Math.max(1, Math.min(50, Math.floor(Number(e.target.value)) || 1)) })} className="flow-input" />
                        </label>
                        <label className="flex flex-col gap-1.5">
                            <span className="text-caption-1 text-grey">Never link to these pages (one path per line)</span>
                            <textarea value={paths} onChange={(e) => setPaths(e.target.value)} placeholder="/pest-control/ants" rows={5} className="flow-input font-mono" />
                        </label>
                        <div className="flex justify-end">
                            <button type="button" onClick={() => void save()} disabled={busy} className="btn-primary disabled:opacity-60">{busy ? "Saving…" : "Save"}</button>
                        </div>
                    </div>
                )}
                {msg && <p className={`mt-3 text-body-sm ${msg.ok ? "text-success-ink" : "text-error"}`}>{msg.text}</p>}
            </Card>
        </UpgradeLock>
    );
};

export default LinkAssistCard;
