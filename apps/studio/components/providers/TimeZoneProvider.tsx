"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { safeTimeZone } from "@flowcms/shared/time";
import { useWorkspace } from "@/lib/useWorkspace";

/** The browser's own zone: only the stand-in until the workspace has loaded. */
// eslint-disable-next-line flowcms/no-zoneless-date -- reads the zone name, formats nothing
const browserZone = () => safeTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);

const EVENT = "flowcms:timezone";

/** Tell the provider the workspace zone just changed (called after saving it). */
export const announceTimeZone = (tz: string) => window.dispatchEvent(new CustomEvent(EVENT, { detail: tz }));

export const TimeZoneContext = createContext<string | null>(null);

/**
 * Every date the studio shows follows the workspace time zone (Settings > System),
 * not the browser's. Scheduled times stay stored in UTC; only their display and the
 * schedule picker use this zone.
 */
export function TimeZoneProvider({ children }: { children: ReactNode }) {
    const ws = useWorkspace();
    // A zone just saved in Settings > System shows at once, before the workspace is fetched again.
    const [saved, setSaved] = useState<string | null>(null);
    useEffect(() => {
        const on = (e: Event) => setSaved(safeTimeZone((e as CustomEvent<string>).detail));
        window.addEventListener(EVENT, on);
        return () => window.removeEventListener(EVENT, on);
    }, []);
    const tz = saved ?? (ws ? safeTimeZone(ws.timezone) : browserZone());
    return <TimeZoneContext.Provider value={tz}>{children}</TimeZoneContext.Provider>;
}

/** The IANA zone to format dates in. Without a provider (tests, previews) it is the browser's. */
export function useTimeZone(): string {
    return useContext(TimeZoneContext) ?? browserZone();
}
