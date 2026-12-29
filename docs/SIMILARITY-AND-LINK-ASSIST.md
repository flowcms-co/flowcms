# Similarity meter and Link Assist

## Similarity meter

The meter scores how much of a page's text is repeated on its sibling pages (for example every city page of one service).
The score ignores words you mask (city names, state codes), so two pages that differ only by city read as near copies.

- **Percentage**: the average share of a page that matches the other pages in its cluster.
- **Unique words**: how many words on the page appear on none of its siblings. A high percentage with many unique words is less worrying than a low percentage with few.
- **Bands**: green, amber and red. The defaults are green at 30% or below with 150+ unique words, red above 50% or under 50 unique words. You can change them per rule.
- **Clusters**: pages are grouped by a rule. FlowCMS suggests one from your content types and URL pattern.

**Community** shows the cluster table, the score and band on each page, and finds duplicates. **Enterprise** (`similarity_meter`) adds editable rules, mask and exclude fields, bands, the closest page and shared passages, and history.

## Link Assist

Link Assist underlines a phrase in the editor when it matches another published page, and lets you add the link in two clicks. Nothing is stored in the page until you insert the link.

- It suggests only published, indexable pages. It never suggests the page you are on, a page already linked, or the home page.
- Phrases come from each page's title and focus keywords, and from an optional "Link phrases" field.
- Headings, existing links and element blocks are skipped.

**Community** keeps the Internal links finder: the list of places where one page names another without linking, and one-click apply for a single link. **Enterprise** (`link_assist`) adds:

- Link Assist while typing.
- Bulk apply: many links on one page in one draft save. Drafts only, never published.
- Settings (Settings > Integrations > Analytics & Search > Link Assist): turn it on or off, the most links offered per page (default 5), and a never-link list of paths. A page on the never-link list is never suggested, in the editor or in the finder.

## Link suggestions for agents

An `AGENT` or `ADMIN` API token can read the Internal links suggestions and apply them. Applying only ever writes a draft; publishing is a separate step.

All routes are under `/api/agent/seo` and take `Authorization: Bearer <token>`. The workspace is the token's own.

| Route | Token scope | Licence | Limit per minute |
|---|---|---|---|
| `GET internal-links` | `content.read` | none | 30 |
| `GET internal-links/count` | `content.read` | none | 30 |
| `POST internal-links/apply` `{ sourceId, targetId, anchor }` | `content.update` | none | 120 |
| `POST internal-links/apply-many` `{ sourceId, links: [{ targetId, anchor }] }` | `content.update` | `link_assist` | 120 |

A token with no scope list, or with `*`, has both scopes. Limits are counted per IP address.

- Only a **published** page can be changed. Any other status answers 409 and nothing is written.
- If the page is saved by someone else while a link is being added, the answer is 409. Send the same request again.
- On a type with a slug pattern, an apply is saved like any other edit: if the stored slug no longer matches the pattern, the slug is updated at once, not as a draft.
- A draft change clears an approval given to that page's pending edits, so they need approval again.
- Without `link_assist`, `apply-many` answers 403. Apply one link at a time with `apply`.

How to use it: list once, group the suggestions by `sourceId`, send one `apply-many` per page (or `apply` one after another), then review and publish. Do not list after every apply: each apply clears the cached list, so the next one scans the whole site again. The first scan can also crawl the live site.

```js
const { opportunities } = await flow.links.list();
for (const [sourceId, found] of Map.groupBy(opportunities.filter((o) => o.anchor), (o) => o.sourceId)) {
    try {
        await flow.links.applyMany({ sourceId, links: found.map(({ targetId, anchor }) => ({ targetId, anchor })) });
    } catch (e) {
        console.warn(`${sourceId}: ${e.message}`); // for example 409: the page changed, run it again
    }
}
```

## Licence

A licence carries these as the feature names `similarity_meter` and `link_assist` (or `*`). Without them the screens show an upgrade note and the endpoints answer 403.
