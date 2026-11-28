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

## Licence

A licence carries these as the feature names `similarity_meter` and `link_assist` (or `*`). Without them the screens show an upgrade note and the endpoints answer 403.
