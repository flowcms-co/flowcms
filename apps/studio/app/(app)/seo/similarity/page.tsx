import { Suspense } from "react";
import PageHeader from "@/components/shell/PageHeader";
import Similarity from "@/templates/seo/Similarity";
import { NAV } from "@/lib/navigation";

const seoTabs = NAV.find((n) => n.href === "/seo")?.tabs;

export default function SeoSimilarityRoute() {
    return (
        <>
            <PageHeader
                title="Content Similarity"
                intro="What share of its text each page repeats from the other pages in its group, so you can see which groups of pages need their own words."
                tabs={seoTabs}
            />
            <Suspense fallback={null}>
                <Similarity />
            </Suspense>
        </>
    );
}
