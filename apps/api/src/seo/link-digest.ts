import { escapeHtml } from "@flowcms/shared";
import { DEFAULT_TEMPLATES, renderTemplate } from "../mail/email-templates";
import type { LinkOpportunity } from "./link-opportunities";

export const DIGEST_ROWS = 5;
export const DIGEST_KEY = "link_opportunities";
export const DIGEST_TYPE = "seo.link_opportunities";
export const DIGEST_HREF = "/seo/internal-links?from=digest";

type Row = Pick<LinkOpportunity, "sourceTitle" | "sourcePath" | "anchor" | "targetTitle" | "targetUrl">;

const live = (siteUrl: string | null, path: string) => (siteUrl ? siteUrl.replace(/\/+$/, "") + path : "");
const e = escapeHtml;
const safeHref = (u: string) => (/^https?:\/\//i.test(u) ? e(u) : "");

const rowHtml = (o: Row, siteUrl: string | null) => {
    const src = e(o.sourceTitle || o.sourcePath);
    const srcLink = safeHref(live(siteUrl, o.sourcePath));
    const tgtLink = safeHref(live(siteUrl, o.targetUrl));
    const tgt = e(o.targetTitle || o.targetUrl);
    const phrase = o.anchor ? `&ldquo;${e(o.anchor)}&rdquo;` : "add by hand";
    return (
        `<div style="margin:0 0 12px;">` +
        `<div style="font-weight:700;">${srcLink ? `<a href="${srcLink}" style="color:#6c5ce7;">${src}</a>` : src}</div>` +
        `<div>${phrase} &rarr; ${tgtLink ? `<a href="${tgtLink}" style="color:#6c5ce7;">${tgt}</a>` : tgt} <span style="opacity:.7;">${e(o.targetUrl)}</span></div>` +
        `</div>`
    );
};

/** Template variables for the weekly digest: the headline count, the top 5 rows (escaped), and "and N more". */
export function linkDigestVars(opps: Row[], siteUrl: string | null, name = "there"): Record<string, string> {
    const n = opps.length;
    return {
        name: e(name),
        count: String(n),
        plural: n === 1 ? "" : "s",
        // Rows with a phrase to link come first; "add by hand" rows fill what is left.
        rows: [...opps.filter((o) => o.anchor), ...opps.filter((o) => !o.anchor)].slice(0, DIGEST_ROWS).map((o) => rowHtml(o, siteUrl)).join(""),
        more: n > DIGEST_ROWS ? `and ${n - DIGEST_ROWS} more` : "",
    };
}

/** The digest email as HTML with sample data, for opening in a browser. */
export function renderLinkDigest(vars: Record<string, string>, studioUrl = "http://localhost:3000", workspace = "Example Workspace"): string {
    return renderTemplate(DEFAULT_TEMPLATES[DIGEST_KEY].html, { studioUrl, workspace, ...vars });
}

export const FIXTURE_ROWS: Row[] = [
    { sourceTitle: "Water damage in Lodi", sourcePath: "/water-damage/lodi", anchor: "mold remediation", targetTitle: "Mold remediation", targetUrl: "/mold-remediation" },
    { sourceTitle: "Roof repair", sourcePath: "/roof-repair", anchor: "storm damage", targetTitle: "Storm damage repair", targetUrl: "/storm-damage" },
    { sourceTitle: "Gutter cleaning", sourcePath: "/gutters", anchor: "", targetTitle: "Exterior services", targetUrl: "/exterior" },
    { sourceTitle: "Flooring <script>alert(1)</script>", sourcePath: "/flooring", anchor: "water <b>damage</b>", targetTitle: "Water damage", targetUrl: "/water-damage" },
    { sourceTitle: "Attic insulation", sourcePath: "/insulation", anchor: "energy audit", targetTitle: "Energy audits", targetUrl: "/energy-audit" },
    { sourceTitle: "Chimney sweep", sourcePath: "/chimney", anchor: "fire safety", targetTitle: "Fire safety checks", targetUrl: "/fire-safety" },
    { sourceTitle: "Skylights", sourcePath: "/skylights", anchor: "roof repair", targetTitle: "Roof repair", targetUrl: "/roof-repair" },
];

export const fixtureDigestHtml = () => renderLinkDigest(linkDigestVars(FIXTURE_ROWS, "https://example.com", "Sam"));
