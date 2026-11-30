import type { Metadata } from "next";
import { Suspense } from "react";
import { PageContainer, PageHeader } from "@/components/shell/page";
import { AiCallingSettings } from "@/components/team/ai-calling-settings";
import { SettingsForm } from "@/components/team/settings-form";
import { Skeleton } from "@/components/ui/card";
import { PermissionDenied } from "@/components/ui/states";
import { getCurrentStaff } from "@/lib/auth/dal";
import { getAiDialers, getSettings } from "@/lib/leads/queries";
import { voiceConfig } from "@/lib/voice/client";

export const metadata: Metadata = { title: "Settings" };

export default function SettingsPage() {
  return (
    <PageContainer className="max-w-3xl">
      <PageHeader title="Settings" description="Business-wide settings. Changes are recorded in the audit log." />
      <Suspense fallback={<Skeleton className="h-96 w-full rounded-2xl" />}>
        <Content />
      </Suspense>
    </PageContainer>
  );
}

async function Content() {
  const staff = await getCurrentStaff();
  if (staff.role !== "admin") return <PermissionDenied description="Only an admin can change business settings." />;
  const [settings, dialers] = await Promise.all([getSettings(), getAiDialers()]);
  return (
    <>
      <SettingsForm settings={settings} />
      <AiCallingSettings settings={settings} dialers={dialers} configured={voiceConfig() !== null} />
    </>
  );
}
