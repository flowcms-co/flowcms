"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "@/components/ui/Card";
import { confirm, notice } from "@/components/providers/ConfirmProvider";
import { api, ApiError, API_BASE } from "@/lib/api";
import { useWorkspace } from "@/lib/useWorkspace";
import { AgentMark } from "@/components/ui/Avatar";
import { useTimeZone } from "@/components/providers/TimeZoneProvider";
import { formatDateTimeYear } from "@/lib/format";

type Snapshot = { id: string; kind: string; note: string | null; counts: { types: number; entries: number; media: number }; sizeBytes: number; createdBy: string | null; createdByKind?: string | null; createdAt: string };

type Status = {
    running: { kind: "snapshot" | "rollback"; startedAt: string; rows: number } | null;
    last: { kind: "snapshot" | "rollback"; ok: boolean; message: string | null; result: { counts?: Snapshot["counts"] } | null } | null;
};
const POLL_MS = 3000;

const KIND_LABEL: Record<string, string> = { daily: "Daily", manual: "Manual", "pre-bulk-delete": "Before a bulk delete", "pre-rollback": "Before a rollback" };
const size = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`);

/**
 * Super Admin only: whole-workspace snapshots of content and media, and the
 * one-step master rollback to one (for a mass delete, accidental or not).
 */
const SafetyNetCard = () => {
    const tz = useTimeZone();
    const workspace = useWorkspace();
    const [list, setList] = useState<Snapshot[] | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    // A large workspace takes minutes, so the work carries on without this screen: it is
    // followed here, and picked up again when the screen is opened part way through.
    const [running, setRunning] = useState<Status["running"]>(null);

    const refresh = useCallback(() => api<Snapshot[]>("/backups").then(setList).catch(() => setList([])), []);
    useEffect(() => {
        void refresh();
        api<Status>("/backups/status").then((s) => setRunning(s.running)).catch(() => undefined);
    }, [refresh]);

    const rolledBack = (counts: Snapshot["counts"]) =>
        void notice({ title: "Workspace rolled back", message: `${counts.entries.toLocaleString()} entries and ${counts.media.toLocaleString()} files restored. Your site was told to refresh. To undo, roll back to the “Before a rollback” snapshot.` });

    const following = !!running;
    useEffect(() => {
        if (!following) return;
        const t = setInterval(() => {
            api<Status>("/backups/status")
                .then(({ running: now, last }) => {
                    setRunning(now);
                    if (now) return;
                    void refresh();
                    if (last && !last.ok) void notice({ title: last.kind === "rollback" ? "Rollback failed" : "Snapshot failed", message: last.message ?? "Please try again.", tone: "danger" });
                    else if (last?.kind === "rollback" && last.result?.counts) rolledBack(last.result.counts);
                })
                .catch(() => undefined); // try again on the next tick
        }, POLL_MS);
        return () => clearInterval(t);
    }, [following, refresh]);

    const snapshot = async () => {
        setBusy("new");
        try {
            const r = await api<{ running?: true }>("/backups", { method: "POST", body: JSON.stringify({}) });
            if (r.running) setRunning({ kind: "snapshot", startedAt: new Date().toISOString(), rows: 0 });
            else await refresh();
        } catch (e) {
            void notice({ title: "Snapshot failed", message: e instanceof ApiError ? e.message : "Please try again.", tone: "danger" });
        } finally {
            setBusy(null);
        }
    };

    const rollback = async (s: Snapshot) => {
        const when = formatDateTimeYear(s.createdAt, tz);
        const ok = await confirm({
            title: `Roll the whole workspace back to ${when}?`,
            message: `Every content type, entry (${s.counts.entries.toLocaleString()}) and media file (${s.counts.media.toLocaleString()}) goes back to how it was then. Anything created since is removed; files go to Deleted items. A snapshot of right now is taken first, so you can undo this. Users, roles and settings are not touched.`,
            confirmLabel: "Roll back",
            tone: "danger",
        });
        if (!ok) return;
        setBusy(s.id);
        try {
            const r = await api<{ counts: Snapshot["counts"]; running?: undefined } | { running: true }>(`/backups/${s.id}/rollback`, { method: "POST", body: JSON.stringify({ confirm: workspace?.name ?? "" }) });
            if (r.running) return setRunning({ kind: "rollback", startedAt: new Date().toISOString(), rows: 0 });
            rolledBack(r.counts);
            await refresh();
        } catch (e) {
            void notice({ title: "Rollback failed", message: e instanceof ApiError ? e.message : "Nothing was changed.", tone: "danger" });
        } finally {
            setBusy(null);
        }
    };

    return (
        <Card>
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2 className="text-h5 text-black dark:text-white">Safety net: master rollback</h2>
                    <p className="mt-1 max-w-xl text-caption-2 text-grey">
                        Compressed snapshots of all content and media, taken daily (when something changed), before a large bulk delete and on demand, kept for 2 days. Roll the workspace back to one in a single step. Only Super Admins see this.
                    </p>
                </div>
                <button type="button" onClick={snapshot} disabled={!!busy || following} className="btn-secondary h-9 px-3.5 text-caption-1 disabled:opacity-60">
                    {busy === "new" ? "Taking snapshot…" : "Take snapshot now"}
                </button>
            </div>
            {running && (
                <p role="status" className="mt-4 rounded-xl bg-lavender-mist px-4 py-3 text-caption-1 text-black dark:bg-dark-3 dark:text-white">
                    {running.kind === "rollback" ? "Rolling back. Saving is paused until it is done." : "Taking a snapshot. You can keep working."}
                    {running.rows > 0 && <span className="text-grey"> {running.rows.toLocaleString()} rows copied.</span>}
                </p>
            )}
            {list === null ? (
                <p className="py-6 text-center text-caption-1 text-grey">Loading…</p>
            ) : list.length === 0 ? (
                <p className="py-6 text-center text-caption-1 text-grey">No snapshots yet. The first daily one is taken within the hour.</p>
            ) : (
                <ul className="mt-4 flex flex-col">
                    {list.map((s, i) => (
                        <li key={s.id} className="flex flex-wrap items-center gap-3 border-b border-grey-light/60 py-2.5 last:border-b-0 dark:border-grey-light/5">
                            <div className="min-w-0 grow">
                                <div className="text-body-sm text-black dark:text-white" suppressHydrationWarning>
                                    {formatDateTimeYear(s.createdAt, tz)} <span className="text-caption-2 text-grey">· {KIND_LABEL[s.kind] ?? s.kind}{i === 0 ? " · newest" : ""}</span>
                                </div>
                                <div className="text-caption-2 text-grey">
                                    {s.counts.entries.toLocaleString()} entries · {s.counts.types} types · {s.counts.media.toLocaleString()} files · {size(s.sizeBytes)}
                                    {s.createdBy && (
                                        <>
                                            {" · "}
                                            <AgentMark kind={s.createdByKind} />
                                            {s.createdBy}
                                        </>
                                    )}
                                    {s.note ? ` · ${s.note}` : ""}
                                </div>
                            </div>
                            <a href={`${API_BASE}/backups/${s.id}/download`} className="btn-secondary h-9 px-3 text-caption-1">Download</a>
                            <button type="button" onClick={() => void rollback(s)} disabled={!!busy || following} className="btn-danger btn-md disabled:opacity-60">
                                {busy === s.id ? "Rolling back…" : "Roll back to this"}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </Card>
    );
};

export default SafetyNetCard;
