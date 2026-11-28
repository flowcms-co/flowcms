"use client";

import { useRouter, useSearchParams } from "next/navigation";
import SubTabs, { type SubTab } from "@/components/shell/SubTabs";
import Integrations from "@/templates/settings/Integrations";
import AnalyticsConnect from "@/templates/settings/AnalyticsConnect";
import SeoConnectors from "@/templates/settings/SeoConnectors";
import LinkAssistCard from "@/templates/settings/LinkAssistCard";
import ConnectorsSection from "@/templates/settings/ConnectorsSection";
import EmailSettings from "@/templates/settings/EmailSettings";
import StorageSettings from "@/templates/settings/StorageSettings";

const TABS: SubTab[] = [
    { id: "ai", label: "AI" },
    { id: "analytics", label: "Analytics & Search" },
    { id: "automation", label: "Automation" },
    { id: "email", label: "Email" },
    { id: "storage", label: "Storage" },
];

/**
 * Integrations — grouped by category into sub-tabs:
 *  • AI: provider keys (OpenAI, Anthropic, …)
 *  • Analytics & Search: Search Console / GA4 + SEO data providers
 *  • Automation: Slack / Zapier
 *  • Email: SMTP + transactional templates
 *  • Storage: S3-compatible media storage (R2, S3, Supabase, MinIO)
 */
const IntegrationsSettings = () => {
    const params = useSearchParams();
    const router = useRouter();
    const requested = params.get("tab");
    const active = TABS.some((t) => t.id === requested) ? (requested as string) : "ai";

    return (
        <div className="flex flex-col gap-6">
            <div data-tour="integrations-tabs">
                <SubTabs tabs={TABS} active={active} onSelect={(id) => router.replace(`/settings/integrations?tab=${id}`)} />
            </div>
            {active === "ai" && <Integrations />}
            {active === "analytics" && (
                <div className="flex flex-col gap-8">
                    <AnalyticsConnect />
                    <SeoConnectors />
                    <LinkAssistCard />
                </div>
            )}
            {active === "automation" && <ConnectorsSection />}
            {active === "email" && <EmailSettings />}
            {active === "storage" && <StorageSettings />}
        </div>
    );
};

export default IntegrationsSettings;
