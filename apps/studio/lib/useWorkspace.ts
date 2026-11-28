"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/providers/AuthProvider";

export type Workspace = {
    id: string;
    name: string;
    slug: string;
    locales: string[];
    defaultLocale: string;
    onboardedAt: string | null;
    previewUrl: string | null;
    /** Public site origin (https://example.com): SEO crawl, PageSpeed, "View live". */
    siteUrl?: string | null;
    /** IANA time zone the dashboards use for "today" and weeks. */
    timezone?: string;
    /** The stored zone when it is not a valid IANA name (UTC is used instead). */
    timezoneInvalid?: string | null;
    /** Most requests per second the SEO audit and crawler send to the site. */
    seoCrawlRps?: number;
    /** The most they may adapt up to while the site stays healthy. */
    seoCrawlMaxRps?: number;
    /** Every page is re-verified against the live site within this many days. */
    seoRecheckDays?: number;
    /** Audit fetch prefix: a secret, so only whether it is set and a masked form are sent. */
    seoFetchPrefixSet?: boolean;
    seoFetchPrefixMasked?: string | null;
    /** Who an entry's author is: its creator, or whoever last edited the content. */
    authorMode: "creator" | "lastEditor";
    /** White-label (applied only when licensed for `white_label`). */
    brandName: string | null;
    brandLogoUrl: string | null;
    brandAccent: string | null;
};

let cache: Workspace | null = null;
// One request shared by every component that mounts before the first answer arrives.
let inflight: Promise<Workspace> | null = null;

/** Common locale codes → friendly names for labels. */
export const LOCALE_NAMES: Record<string, string> = {
    en: "English", "en-US": "English (US)", "en-GB": "English (UK)", es: "Spanish", fr: "French", de: "German",
    it: "Italian", pt: "Portuguese", "pt-BR": "Portuguese (BR)", nl: "Dutch", ja: "Japanese", "zh": "Chinese",
    ko: "Korean", ar: "Arabic", hi: "Hindi", ru: "Russian", pl: "Polish", sv: "Swedish", tr: "Turkish",
};
export const localeName = (code: string) => LOCALE_NAMES[code] ?? code;

/** Fetch the current workspace's settings (locales etc.), module-cached.
 *  Gated on auth so components rendered before sign-in (e.g. on the login
 *  screen) don't fire a request that 401s in the console. */
export function useWorkspace() {
    const [ws, setWs] = useState<Workspace | null>(cache);
    const { status } = useAuth();

    useEffect(() => {
        if (cache || status !== "authenticated") return;
        inflight ??= api<Workspace>("/workspace").finally(() => { inflight = null; });
        inflight
            .then((w) => {
                cache = w;
                setWs(w);
            })
            .catch(() => {});
    }, [status]);

    return ws;
}

/** Invalidate the cache after editing workspace settings. */
export function clearWorkspaceCache() {
    cache = null;
    inflight = null;
}
