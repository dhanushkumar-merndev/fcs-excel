import type { Metadata } from "next";
import { Suspense } from "react";
import { ArchivedList } from "@/components/leads/archived-list";
import { PageContainer, PageHeader } from "@/components/shell/page";
import { Skeleton } from "@/components/ui/card";
import { PermissionDenied } from "@/components/ui/states";
import { getCurrentStaff } from "@/lib/auth/dal";
import { getArchivedLeads } from "@/lib/leads/queries";

export const metadata: Metadata = { title: "Archived leads" };

const PER_PAGE = 50;

export default function ArchivedLeadsPage(props: PageProps<"/leads/archived">) {
  return (
    <PageContainer className="max-w-4xl">
      <PageHeader title="Archived leads" description="Hidden from everyone else. Restore a lead to bring it back exactly as it was." />
      <Suspense fallback={<Skeleton className="h-[420px] w-full rounded-2xl" />}>
        <Content searchParams={props.searchParams} />
      </Suspense>
    </PageContainer>
  );
}

async function Content({ searchParams }: { searchParams: PageProps<"/leads/archived">["searchParams"] }) {
  const staff = await getCurrentStaff();
  if (staff.role !== "admin") return <PermissionDenied description="Only admins can see archived leads." />;
  const params = await searchParams;
  const query = typeof params.q === "string" ? params.q.slice(0, 100) : "";
  const page = Math.max(1, Number.parseInt(typeof params.page === "string" ? params.page : "1", 10) || 1);
  const { total, rows } = await getArchivedLeads(query, page, PER_PAGE);
  return <ArchivedList rows={rows} total={total} query={query} page={page} perPage={PER_PAGE} />;
}
