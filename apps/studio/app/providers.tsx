"use client";

import { ThemeProvider } from "next-themes";
import type { ReactNode } from "react";
import { AuthProvider } from "@/components/providers/AuthProvider";
import { LicenseProvider } from "@/components/providers/LicenseProvider";
import { RoleProvider } from "@/components/providers/RoleProvider";
import { JobsProvider } from "@/components/providers/JobsProvider";
import { TimeZoneProvider } from "@/components/providers/TimeZoneProvider";
import { ConfirmProvider } from "@/components/providers/ConfirmProvider";
import { UpgradeProvider } from "@/components/providers/UpgradeProvider";
import FirstRunGate from "@/components/providers/FirstRunGate";
import ConsentGate from "@/components/providers/ConsentGate";
import SilenceChartWarning from "@/components/providers/SilenceChartWarning";
import VersionGate from "@/components/providers/VersionGate";
import type { LicenseCookie } from "@/lib/brand";

export function Providers({ children, initialLicense }: { children: ReactNode; initialLicense?: LicenseCookie }) {
    return (
        <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            disableTransitionOnChange
        >
            <SilenceChartWarning />
            <VersionGate />
            <AuthProvider>
                <LicenseProvider initial={initialLicense}>
                    <RoleProvider>
                        <TimeZoneProvider>
                            <JobsProvider>
                                <ConfirmProvider>
                                    <UpgradeProvider>
                                        <FirstRunGate>
                                            <ConsentGate />
                                            {children}
                                        </FirstRunGate>
                                    </UpgradeProvider>
                                </ConfirmProvider>
                            </JobsProvider>
                        </TimeZoneProvider>
                    </RoleProvider>
                </LicenseProvider>
            </AuthProvider>
        </ThemeProvider>
    );
}
