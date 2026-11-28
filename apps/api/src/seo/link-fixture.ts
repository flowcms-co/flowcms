import type { LinkPage } from "./link-opportunities";

/** A NearbyPros-shaped site with known answers, shared by the link specs. */
const p = (html: string) => `<p>${html}</p>`;
const page = (id: string, path: string, data: Record<string, unknown>): LinkPage => ({ id, path, title: String(data.title), data });
const jax = ["a", "b", "c", "d", "e", "f"].map((x) => page(`jax-${x}`, `/locations/jacksonville-${x}`, { title: `Jacksonville Service Area ${x.toUpperCase()}`, sections: [{ __component: "text", content: p("Our crew serves this part of town every week.") }] }));

export const SITE: LinkPage[] = [
    page("home", "/", { title: "Home", sections: [] }),
    // Water damage hub: links to Lodi only; names mold remediation and insurance in its text.
    page("wd", "/water-damage", {
        title: "Water Damage Restoration {City:Near You}",
        focusKeyword: "water damage restoration",
        sections: [
            { __component: "text", heading: "Mold remediation services", content: p('We fix flooded homes in <a href="/water-damage/lodi">Lodi</a> first. Call us about mold remediation after a flood.') },
            { __component: "text", content: p("Ask how water damage insurance claims work before you sign anything.") },
        ],
    }),
    page("wd-lodi", "/water-damage/lodi", {
        title: "Water Damage Restoration in Lodi, CA",
        focusKeyword: "water damage restoration lodi",
        introText: p('Back to <a href="/water-damage">our water damage hub</a>.'),
        sections: [{ __component: "text", content: p("Need mold remediation Lodi homeowners trust? We handle both.") }],
    }),
    page("wd-stockton", "/water-damage/stockton", {
        title: "Water Damage Restoration in Stockton, CA",
        focusKeyword: "water damage restoration stockton",
        sections: [{ __component: "text", heading: "Mold remediation services", content: p("Fast water damage restoration for every Stockton home.") }],
    }),
    page("wd-tracy", "/water-damage/tracy", { title: "Water Damage Restoration in Tracy, CA", focusKeyword: "water damage restoration tracy", sections: [{ __component: "text", content: p("Crews are on call in Tracy all night.") }] }),
    // Mold hub: links Lodi only.
    page("mold", "/mold-remediation", {
        title: "Mold Remediation Services",
        focusKeyword: "mold remediation",
        sections: [{ __component: "text", content: p('Start with our <a href="/mold-remediation/lodi">Lodi team</a> or ask for a quote.') }],
    }),
    page("mold-lodi", "/mold-remediation/lodi", { title: "Mold Remediation in Lodi, CA", focusKeyword: "mold remediation lodi", sections: [{ __component: "text", content: p('Part of <a href="/mold-remediation">mold remediation</a>.') }] }),
    page("mold-stockton", "/mold-remediation/stockton", { title: "Mold Remediation in Stockton, CA", focusKeyword: "mold remediation stockton", sections: [{ __component: "text", content: p('Part of <a href="/mold-remediation">mold remediation</a>.') }] }),
    page("ins", "/resources/insurance-claims", { title: "Water Damage Insurance Claims", focusKeyword: "water damage insurance claims", body: p('See <a href="/water-damage">water damage restoration</a> options.') }),
    page("orphan", "/resources/basement-flood-guide", { title: "Basement Flood Guide", body: p("What to do in the first hour.") }),
    page("about", "/about-us", { title: "About Our Company", body: p("Family owned since 1998.") }),
    // Traps for the old finder: a noindex target and a one-word title.
    page("offer", "/old-offer", { title: "Free Estimate Offer", allowIndexing: false, body: p("Claim it.") }),
    page("plumb", "/plumbing", { title: "Plumbing", body: p("Drains and pipes.") }),
    // Mentions both traps in plain text.
    page("blog", "/resources/storm-prep", { title: "Storm Prep Checklist", body: p("Plumbing checks and a free estimate offer help before the season.") }),
    ...jax,
];

/** Paths the site layout links from every page. */
export const LAYOUT = ["/about-us", ...jax.map((j) => j.path)];

/** The real opportunities, as "source>target". */
export const REAL = [
    "wd>wd-stockton", // hub misses a sub-page link
    "wd>wd-tracy",
    "wd-stockton>wd", // city page misses its hub link (phrase on the page)
    "wd-tracy>wd", // ... and one with no phrase
    "wd>mold", // phrase
    "wd-lodi>mold-lodi", // same place across services
    "wd>ins", // phrase
    "mold>mold-stockton", // hub misses a sub-page link
];
