// Writes the weekly link-opportunities email, rendered with sample data, to the path in argv[2].
// Run: npx tsx scripts/preview-link-digest.ts /tmp/link-digest.html
import { writeFileSync } from "node:fs";
import { fixtureDigestHtml } from "../apps/api/src/seo/link-digest";

const out = process.argv[2];
if (!out) {
    console.error("Usage: npx tsx scripts/preview-link-digest.ts <output.html>");
    process.exit(1);
}
writeFileSync(out, fixtureDigestHtml());
console.log(`Wrote ${out}`);
