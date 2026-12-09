import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useAuth } from "@/lib/auth";
import { TierBadge } from "@/components/TierBadge";
import { UserAvatar } from "@/components/Avatar";
import { TIER_LABELS, ORG_TYPE_LABELS } from "@/lib/niec";
import { useBulkSelection, type BulkUserFilters } from "@/lib/use-bulk-selection";
import { updateAccountLifecycle, type AccountLifecycleStatus } from "@/lib/account.functions";
import { sanitizeRichText } from "@/lib/rich-text";
import { toast } from "sonner";
import { UserBulkActions } from "@/components/admin/UserBulkActions";
import {
  differenceInCalendarDays,
  format,
  formatDistance,
  formatDistanceToNow,
  formatDistanceToNowStrict,
  parseISO,
  startOfDay,
  startOfMonth,
  startOfQuarter,
  startOfYear,
  subDays,
  subMonths,
} from "date-fns";
import { formatEventSchedule } from "@/lib/event-schedule";
import { logAudit, type AuditAction } from "@/lib/audit";
import {
  ArrowRight,
  Search,
  X,
  ChevronDown,
  Pin,
  Trash2,
  Mail,
  ExternalLink,
  Shield,
  History,
  Network,
  MessageSquare,
  Calendar,
  BookOpen,
  Briefcase,
  Award,
  Activity,
  Vote,
  Lightbulb,
  HeartHandshake,
  Plus,
  Pencil,
  Star,
} from "lucide-react";
import { COPS } from "@/lib/niec";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { CreatePublicationDialog } from "@/components/admin/CreatePublicationDialog";
import { EditPublicationDialog } from "@/components/admin/EditPublicationDialog";
import { RichTextEditor } from "@/components/admin/RichTextEditor";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { CustomSelect } from "@/components/ui/custom-select";
import { Calendar as DateRangeCalendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  OverviewCharts,
  type OverviewActivityItem,
  type OverviewGranularity,
  type OverviewSeriesBucket,
} from "@/components/admin/OverviewCharts";
import { Skeleton } from "@/components/ui/skeleton";
import { z } from "zod";
import type { DateRange } from "react-day-picker";

export const Route = createFileRoute("/_app/admin")({
  validateSearch: z.object({
    tab: z
      .enum([
        "overview",
        "crm",
        "applications",
        "cops",
        "content",
        "programs",
        "recognition",
        "audit",
        "analytics",
      ])
      .catch("overview"),
    contentSection: z.enum(["posts", "rfcs", "polls"]).catch("posts"),
    programSection: z.enum(["events", "mentorship", "resources", "deals"]).catch("events"),
    from: z.string().date().optional().catch(undefined),
    to: z.string().date().optional().catch(undefined),
    compare: z.enum(["previous", "none"]).optional().catch(undefined),
    granularity: z
      .enum(["auto", "hourly", "daily", "weekly", "monthly"])
      .optional()
      .catch(undefined),
  }),
  component: AdminCRM,
});

const STAGES = [
  { key: "lead", label: "Lead", color: "bg-muted text-muted-foreground" },
  { key: "applicant", label: "Applicant", color: "bg-blue-100 text-blue-800" },
  { key: "onboarding", label: "Onboarding", color: "bg-purple-100 text-purple-800" },
  { key: "active", label: "Active", color: "bg-success/20 text-primary" },
  { key: "nurture", label: "Nurture", color: "bg-gold/25 text-gold-foreground" },
  { key: "at_risk", label: "At risk", color: "bg-orange-100 text-orange-800" },
  { key: "churned", label: "Churned", color: "bg-destructive/15 text-destructive" },
] as const;

const ACCOUNT_STATUS_LABELS: Record<AccountLifecycleStatus, string> = {
  active: "Active",
  suspended: "Suspended",
  deactivated: "Deactivated",
  banned: "Banned",
  deleted: "Deleted",
};

function getAccountStatusLabel(status: unknown): string {
  if (
    status === "active" ||
    status === "suspended" ||
    status === "deactivated" ||
    status === "banned" ||
    status === "deleted"
  ) {
    return ACCOUNT_STATUS_LABELS[status];
  }
  return ACCOUNT_STATUS_LABELS.active;
}

function isOrganisationAccount(member: Profile): boolean {
  const organisationName = member.organisation_name?.trim();
  return Boolean(organisationName) && organisationName !== "Individual member";
}

type Profile = any;
type Role = { user_id: string; role: "member" | "admin" | "super_admin" };
type MembershipPaymentSummary = Pick<
  Database["public"]["Tables"]["membership_payments"]["Row"],
  "user_id" | "tier" | "created_at" | "paid_at"
>;
function AdminCRM() {
  const { isStaff, isSuperAdmin, user } = useAuth();
  const { tab, contentSection, programSection } = Route.useSearch();
  const [clock, setClock] = useState(Date.now());
  const [members, setMembers] = useState<Profile[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [latestPayments, setLatestPayments] = useState<Record<string, MembershipPaymentSummary>>(
    {},
  );
  const [paymentLoadError, setPaymentLoadError] = useState<string | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [search, setSearch] = useState("");
  const [stageFilter, setStageFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [tierFilter, setTierFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [organisationTypeFilter, setOrganisationTypeFilter] = useState<string>("all");
  const [selected, setSelected] = useState<Profile | null>(null);
  const [page, setPage] = useState(1);
  const bulkSelection = useBulkSelection();
  const selectAllRef = useRef<HTMLInputElement>(null);
  const lastSelectedIndex = useRef<number | null>(null);

  const load = async () => {
    const [{ data: m }, { data: r }] = await Promise.all([
      supabase.rpc("admin_list_profiles"),
      supabase.from("user_roles").select("user_id, role"),
    ]);
    const profiles = (m ?? []) as Profile[];
    setMembers(profiles);
    setSelected((current: Profile | null) =>
      current ? (profiles.find((profile) => profile.id === current.id) ?? current) : current,
    );
    setMembersLoaded(true);
    setRoles((r ?? []) as Role[]);

    const memberIds = profiles
      .filter((profile) => profile.membership_expires_at)
      .map((profile) => profile.id);
    if (memberIds.length === 0) {
      setLatestPayments({});
      setPaymentLoadError(null);
      return;
    }

    const paymentsByMember: Record<string, MembershipPaymentSummary> = {};
    let rangeStart = 0;
    while (true) {
      const { data: payments, error: paymentError } = await supabase
        .from("membership_payments")
        .select("user_id, tier, created_at, paid_at")
        .in("user_id", memberIds)
        .eq("status", "success")
        .order("paid_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false })
        .range(rangeStart, rangeStart + 999);

      if (paymentError) {
        console.error("Unable to load paid membership periods", paymentError);
        setLatestPayments({});
        setPaymentLoadError(paymentError.message);
        toast.error(`Could not load paid membership periods: ${paymentError.message}`);
        return;
      }

      for (const payment of payments ?? []) {
        if (payment.user_id && !paymentsByMember[payment.user_id]) {
          paymentsByMember[payment.user_id] = payment;
        }
      }

      if (
        Object.keys(paymentsByMember).length >= memberIds.length ||
        (payments ?? []).length < 1000
      ) {
        break;
      }
      rangeStart += 1000;
    }

    setLatestPayments(paymentsByMember);
    setPaymentLoadError(null);
  };

  useEffect(() => {
    if (isStaff) load();
  }, [isStaff]);

  useEffect(() => {
    const interval = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    members.forEach((m) => (m.crm_tags ?? []).forEach((t: string) => s.add(t)));
    return Array.from(s).sort();
  }, [members]);

  const filtered = useMemo(() => {
    return members.filter((m) => {
      if (statusFilter !== "all" && m.membership_status !== statusFilter) return false;
      if (stageFilter !== "all" && m.crm_stage !== stageFilter) return false;
      if (tierFilter !== "all" && m.membership_tier !== tierFilter) return false;
      if (tagFilter !== "all" && !(m.crm_tags ?? []).includes(tagFilter)) return false;
      if (
        organisationTypeFilter !== "all" &&
        (!isOrganisationAccount(m) || m.organisation_type !== organisationTypeFilter)
      )
        return false;
      if (search) {
        const s = search.toLowerCase();
        const hay =
          `${m.full_name} ${m.email} ${m.organisation_name} ${(m.sectors ?? []).join(" ")} ${(m.crm_tags ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(s)) return false;
      }
      return true;
    });
  }, [members, search, stageFilter, statusFilter, tierFilter, tagFilter, organisationTypeFilter]);

  const pageSize = 20;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pageMembers = filtered.slice((page - 1) * pageSize, page * pageSize);
  const selectedCount = bulkSelection.count(filtered.length);
  const selectedProfiles =
    bulkSelection.selection.mode === "all_matching"
      ? filtered.filter((member) => bulkSelection.isSelected(member.id))
      : members.filter((member) => bulkSelection.isSelected(member.id));
  const allPageSelected =
    pageMembers.length > 0 && pageMembers.every((member) => bulkSelection.isSelected(member.id));
  const somePageSelected = pageMembers.some((member) => bulkSelection.isSelected(member.id));
  const bulkFilters: BulkUserFilters = {
    search,
    stage: stageFilter,
    membership_status: statusFilter,
    tier: tierFilter,
    tag: tagFilter,
    organisation_type: organisationTypeFilter,
  };

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected && !allPageSelected;
    }
  }, [somePageSelected, allPageSelected]);

  useEffect(() => {
    setPage((current) => Math.min(current, pageCount));
  }, [pageCount]);

  const counts = useMemo(() => {
    const c = { pending: 0, active: 0, lapsed: 0, suspended: 0, total: members.length };
    members.forEach((m) => {
      if (m.membership_status in c) (c as any)[m.membership_status]++;
    });
    return c;
  }, [members]);

  const updateFilter = (update: () => void) => {
    update();
    bulkSelection.clear();
    lastSelectedIndex.current = null;
    setPage(1);
  };

  const clearFilters = () => {
    setSearch("");
    setStageFilter("all");
    setStatusFilter("all");
    setTierFilter("all");
    setTagFilter("all");
    setOrganisationTypeFilter("all");
    bulkSelection.clear();
    lastSelectedIndex.current = null;
    setPage(1);
  };

  const exportMembers = (exportRows: Profile[]) => {
    const columns = [
      {
        label: "Member",
        value: (member: Profile) =>
          isOrganisationAccount(member) ? member.organisation_name : member.full_name,
      },
      {
        label: "Account type",
        value: (member: Profile) => (isOrganisationAccount(member) ? "Organisation" : "Individual"),
      },
      {
        label: "Organisation type",
        value: (member: Profile) =>
          isOrganisationAccount(member) ? (ORG_TYPE_LABELS[member.organisation_type] ?? "") : "",
      },
      {
        label: "Account status",
        value: (member: Profile) => getAccountStatusLabel(member.account_status),
      },
      {
        label: "Membership tier",
        value: (member: Profile) => TIER_LABELS[member.membership_tier] ?? member.membership_tier,
      },
      { label: "Membership status", value: (member: Profile) => member.membership_status },
      {
        label: "Joined",
        value: (member: Profile) =>
          member.joined_at ? format(new Date(member.joined_at), "PP") : "",
      },
    ];
    const escapeCsvValue = (value: unknown) => {
      let text = value == null ? "" : String(value);
      if (/^[\t\r\n=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const csv = [
      columns.map(({ label }) => escapeCsvValue(label)).join(","),
      ...exportRows.map((member) =>
        columns.map(({ value }) => escapeCsvValue(value(member))).join(","),
      ),
    ].join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `members-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };
  const exportFilteredMembers = () => exportMembers(filtered);
  const exportSelectedMembers = () => exportMembers(selectedProfiles);

  const handleRowSelection = (
    memberId: string,
    index: number,
    checked: boolean,
    shiftKey: boolean,
  ) => {
    const lastIndex = lastSelectedIndex.current;
    const ids =
      shiftKey && lastIndex !== null
        ? pageMembers
            .slice(Math.min(lastIndex, index), Math.max(lastIndex, index) + 1)
            .map((member) => member.id)
        : [memberId];
    bulkSelection.setUsersSelected(ids, checked);
    lastSelectedIndex.current = index;
  };

  const pageTitle = {
    overview: "Overview",
    crm: "User Management",
    applications: "Membership",
    cops: "CoP Health",
    content: { posts: "Posts", rfcs: "RFC proposals", polls: "Polls" }[contentSection],
    programs: {
      events: "Events",
      mentorship: "Mentorship bookings",
      resources: "Knowledge resources",
      deals: "Deal opportunities",
    }[programSection],
    recognition: "Recognition",
    audit: "Audit log",
    analytics: "Analytics",
  }[tab];
  const pageDescription =
    tab === "overview"
      ? "Key metrics at a glance"
      : tab === "content" && contentSection === "posts"
        ? "Manage and moderate community posts"
        : tab === "programs" && programSection === "deals"
          ? "Manage and track deal opportunities"
          : "Manage Member registrations and approvals";

  if (!isStaff)
    return <div className="p-10 text-center text-muted-foreground">Admin access required.</div>;

  return (
    <div className="flex min-h-[calc(100vh-3.5rem)] flex-col">
      <header className="sticky top-14 z-20 border-b bg-card px-6 py-4 lg:px-10">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="font-sans text-2xl font-semibold">{pageTitle}</h1>
            <p className="font-sans text-xs text-muted-foreground">{pageDescription}</p>
          </div>
          {tab === "crm" && (
            <Button type="button" onClick={exportFilteredMembers} disabled={filtered.length === 0}>
              Export as CSV
            </Button>
          )}
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        {tab === "overview" && <OverviewTab members={members} membersLoaded={membersLoaded} />}
        {tab === "crm" && (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="mx-6 mt-3 grid gap-3 sm:grid-cols-2 lg:mx-10 lg:grid-cols-4">
              <MetricCard label="Total" value={counts.total} />
              <MetricCard label="Pending setup" value={counts.pending} tone="text-blue-700" />
              <MetricCard label="Active" value={counts.active} tone="text-primary" />
              <MetricCard label="Suspended" value={counts.suspended} tone="text-destructive" />
            </div>
            <div className="mx-6 mb-5 mt-3 grid grid-cols-1 items-center gap-2 rounded-xl border bg-card p-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[minmax(220px,1.5fr)_repeat(5,minmax(120px,1fr))_auto] lg:mx-10">
              <input
                value={search}
                onChange={(e) => updateFilter(() => setSearch(e.target.value))}
                placeholder="Search by name, email, organisation, tag…"
                aria-label="Search users"
                className="h-9 min-w-0 rounded-md border bg-background px-3 text-sm"
              />
              <CustomSelect
                value={stageFilter}
                onValueChange={(value) => updateFilter(() => setStageFilter(value))}
                aria-label="Filter by pipeline stage"
                className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="all">All stages</option>
                {STAGES.map((stage) => (
                  <option key={stage.key} value={stage.key}>
                    {stage.label}
                  </option>
                ))}
              </CustomSelect>
              <CustomSelect
                value={statusFilter}
                onValueChange={(value) => updateFilter(() => setStatusFilter(value))}
                aria-label="Filter by membership status"
                className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="all">All membership statuses</option>
                <option value="pending">Pending</option>
                <option value="active">Active</option>
                <option value="lapsed">Lapsed</option>
                <option value="suspended">Suspended</option>
              </CustomSelect>
              <CustomSelect
                value={tierFilter}
                onValueChange={(value) => updateFilter(() => setTierFilter(value))}
                aria-label="Filter by membership tier"
                className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="all">All tiers</option>
                {Object.entries(TIER_LABELS).map(([tier, label]) => (
                  <option key={tier} value={tier}>
                    {label}
                  </option>
                ))}
              </CustomSelect>
              <CustomSelect
                value={tagFilter}
                onValueChange={(value) => updateFilter(() => setTagFilter(value))}
                aria-label="Filter by member tag"
                className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="all">All tags</option>
                {allTags.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </CustomSelect>
              <CustomSelect
                value={organisationTypeFilter}
                onValueChange={(value) => updateFilter(() => setOrganisationTypeFilter(value))}
                aria-label="Filter by organisation type"
                className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="all">All org types</option>
                {Object.entries(ORG_TYPE_LABELS).map(([type, label]) => (
                  <option key={type} value={type}>
                    {label}
                  </option>
                ))}
              </CustomSelect>
              {(search.trim() ||
                stageFilter !== "all" ||
                statusFilter !== "all" ||
                tierFilter !== "all" ||
                tagFilter !== "all" ||
                organisationTypeFilter !== "all") && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  Clear filters
                </button>
              )}
            </div>
            <div className="mx-6 flex items-center justify-end gap-3 border-b bg-card px-4 py-2 lg:mx-10">
              <span className="text-xs text-muted-foreground">
                {filtered.length} result{filtered.length === 1 ? "" : "s"}
              </span>
              <BroadcastButton
                recipientIds={
                  selectedCount > 0
                    ? selectedProfiles.map((member) => member.id)
                    : filtered.map((member) => member.id)
                }
                label={
                  selectedCount > 0
                    ? `Broadcast to ${selectedCount} selected`
                    : `Broadcast to ${filtered.length}`
                }
              />
            </div>
            {pageMembers.length === pageSize &&
              pageMembers.every((member) => bulkSelection.isSelected(member.id)) &&
              filtered.length > pageSize &&
              bulkSelection.selection.mode !== "all_matching" && (
                <div className="mx-6 flex items-center gap-2 border-b bg-primary/5 px-4 py-2 text-sm lg:mx-10">
                  <span>
                    {pageMembers.length} users on this page are selected.{" "}
                    <button
                      type="button"
                      className="font-semibold text-primary underline-offset-2 hover:underline"
                      onClick={() => bulkSelection.selectAllMatching(bulkFilters)}
                    >
                      Select all {filtered.length} matching users.
                    </button>
                  </span>
                </div>
              )}
            <div className="mx-6 flex min-h-0 flex-1 flex-col lg:mx-10">
              <div className="min-h-0 flex-1 overflow-auto">
                <div className="min-w-[900px]">
                  <table className="w-full table-fixed text-sm">
                    <thead className="sticky top-0 z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                      <tr>
                        <th className="w-12 p-3">
                          <input
                            ref={selectAllRef}
                            type="checkbox"
                            checked={allPageSelected}
                            aria-label="Select all users on this page"
                            onChange={(event) =>
                              bulkSelection.setUsersSelected(
                                pageMembers.map((member) => member.id),
                                event.target.checked,
                              )
                            }
                          />
                        </th>
                        <th className="p-3">Member</th>
                        <th className="p-3">Account type</th>
                        <th className="p-3">Account</th>
                        <th className="p-3">Tier</th>
                        <th className="p-3">Membership</th>
                        <th className="p-3">Joined</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageMembers.map((m, index) => {
                        const rowSelected = bulkSelection.isSelected(m.id);
                        return (
                          <tr
                            key={m.id}
                            onClick={() => setSelected(m)}
                            className={`cursor-pointer border-b transition hover:bg-muted/40 ${
                              rowSelected ? "bg-primary/5" : ""
                            }`}
                          >
                            <td className="p-3" onClick={(event) => event.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={rowSelected}
                                aria-label={`Select ${m.full_name || m.email || "user"}`}
                                onChange={(event) =>
                                  handleRowSelection(
                                    m.id,
                                    index,
                                    event.target.checked,
                                    event.nativeEvent instanceof MouseEvent &&
                                      event.nativeEvent.shiftKey,
                                  )
                                }
                              />
                            </td>
                            <td className="p-3">
                              <div className="min-w-0">
                                <div className="truncate font-medium">
                                  {(isOrganisationAccount(m) ? m.organisation_name : m.full_name) ||
                                    "—"}
                                </div>
                              </div>
                            </td>
                            <td className="p-3 text-muted-foreground">
                              {isOrganisationAccount(m) ? "Organisation" : "Individual"}
                            </td>
                            <td className="p-3">
                              <span
                                className={`rounded px-2 py-0.5 text-[11px] ${
                                  m.account_status === "active"
                                    ? "bg-success/20 text-primary"
                                    : m.account_status === "suspended"
                                      ? "bg-gold/25 text-gold-foreground"
                                      : "bg-destructive/15 text-destructive"
                                }`}
                              >
                                {getAccountStatusLabel(m.account_status)}
                              </span>
                            </td>
                            <td className="p-3">
                              <TierBadge tier={m.membership_tier} />
                            </td>
                            <td className="p-3">
                              <span className="rounded bg-muted px-2 py-0.5 text-[11px]">
                                {m.membership_status}
                              </span>
                            </td>
                            <td className="p-3 text-xs text-muted-foreground">
                              {format(new Date(m.joined_at), "PP")}
                            </td>
                          </tr>
                        );
                      })}
                      {filtered.length === 0 && (
                        <tr>
                          <td
                            colSpan={7}
                            className="p-10 text-center text-sm text-muted-foreground"
                          >
                            No members match these filters.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
              <div className="flex items-center justify-between border-t bg-card px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {filtered.length === 0
                    ? "0 users"
                    : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, filtered.length)} of ${filtered.length}`}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                  >
                    Previous
                  </Button>
                  <span aria-live="polite">
                    Page {page} of {pageCount}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={page >= pageCount}
                    onClick={() => setPage((current) => Math.min(pageCount, current + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
              <UserBulkActions
                selection={bulkSelection.selection}
                selectedCount={selectedCount}
                selectedProfiles={selectedProfiles}
                roles={roles}
                actorId={user!.id}
                isSuperAdmin={isSuperAdmin}
                onClear={() => {
                  bulkSelection.clear();
                  lastSelectedIndex.current = null;
                }}
                onExportSelected={exportSelectedMembers}
                onCompleted={load}
              />
            </div>
          </div>
        )}

        {tab === "applications" && <ApplicationsTab members={members} />}
        {tab === "cops" && <CopHealthTab members={members} />}
        {tab === "content" && <ContentTab actor={user!.id} section={contentSection} />}
        {tab === "programs" && <ProgramsTab section={programSection} />}
        {tab === "recognition" && <RecognitionTab members={members} />}
        {tab === "audit" && <AuditLog />}
        {tab === "analytics" && <AnalyticsTab members={members} />}
      </div>

      {selected && (
        <MemberDrawer
          member={selected}
          now={clock}
          payment={latestPayments[selected.id] ?? null}
          paymentLoadError={paymentLoadError}
          roles={roles.filter((r) => r.user_id === selected.id).map((r) => r.role)}
          isSuperAdmin={isSuperAdmin}
          actorId={user!.id}
          onClose={() => setSelected(null)}
          onChanged={() => {
            load();
            setSelected((cur: Profile | null) => (cur ? { ...cur } : null));
          }}
        />
      )}
    </div>
  );
}

type OverviewPreset = (typeof OVERVIEW_DATE_PRESETS)[number]["value"];
type OverviewCompareMode = "previous" | "none";
type OverviewDateRange = { from: Date; to: Date };
type OverviewData = {
  totalUsers: number;
  activeMembers30d: number;
  revenueKobo: number;
  previousRevenueKobo: number | null;
  orders: number;
  previousOrders: number | null;
  signups: number;
  previousSignups: number | null;
  granularity: OverviewGranularity;
  revenueSeries: OverviewSeriesBucket[];
  signupSeries: OverviewSeriesBucket[];
};

const OVERVIEW_DATE_PRESETS = [
  { value: "today_yesterday", label: "Today and yesterday" },
  { value: "last_7_days", label: "Last 7 days" },
  { value: "last_30_days", label: "Last 30 days" },
  { value: "last_90_days", label: "Last 90 days" },
  { value: "this_month_last_month", label: "This month and last month" },
  { value: "this_quarter", label: "This quarter" },
  { value: "year_to_date", label: "Year to date" },
  { value: "last_12_months", label: "Last 12 months" },
  { value: "all_time", label: "All time" },
  { value: "custom", label: "Custom range" },
] as const;

const overviewBucketSchema = z.object({
  bucketIndex: z.number(),
  start: z.string(),
  end: z.string(),
  previousStart: z.string().nullable(),
  previousEnd: z.string().nullable(),
  currentValue: z.number(),
  previousValue: z.number().nullable(),
});

const overviewResponseSchema = z.object({
  total_users: z.number(),
  active_members_30d: z.number(),
  revenue_kobo: z.number(),
  previous_revenue_kobo: z.number().nullable(),
  orders: z.number(),
  previous_orders: z.number().nullable(),
  signups: z.number(),
  previous_signups: z.number().nullable(),
  resolved_granularity: z.enum(["hourly", "daily", "weekly", "monthly"]),
  revenue_series: z.array(overviewBucketSchema),
  signup_series: z.array(overviewBucketSchema),
});

function getOverviewPresetRange(
  preset: Exclude<OverviewPreset, "custom">,
  today: Date,
): OverviewDateRange {
  let from: Date;
  switch (preset) {
    case "today_yesterday":
      from = subDays(today, 1);
      break;
    case "last_7_days":
      from = subDays(today, 6);
      break;
    case "last_30_days":
      from = subDays(today, 29);
      break;
    case "last_90_days":
      from = subDays(today, 89);
      break;
    case "this_month_last_month":
      from = startOfMonth(subMonths(today, 1));
      break;
    case "this_quarter":
      from = startOfQuarter(today);
      break;
    case "year_to_date":
      from = startOfYear(today);
      break;
    case "last_12_months":
      from = subMonths(today, 12);
      break;
    case "all_time":
      from = new Date(1970, 0, 1);
      break;
  }
  return { from: startOfDay(from), to: today };
}

function findOverviewPreset(from: Date, to: Date, today: Date): OverviewPreset {
  for (const preset of OVERVIEW_DATE_PRESETS) {
    if (preset.value === "custom") continue;
    const range = getOverviewPresetRange(preset.value, today);
    if (
      range.from &&
      range.to &&
      format(range.from, "yyyy-MM-dd") === format(from, "yyyy-MM-dd") &&
      format(range.to, "yyyy-MM-dd") === format(to, "yyyy-MM-dd")
    ) {
      return preset.value;
    }
  }
  return "custom";
}

function OverviewTab({ members, membersLoaded }: { members: Profile[]; membersLoaded: boolean }) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const today = startOfDay(new Date());
  const { from, to } = search;
  const compareMode: OverviewCompareMode = search.compare ?? "previous";
  const requestedGranularity = search.granularity ?? "auto";
  const dateRange =
    from && to
      ? { from: parseISO(from), to: parseISO(to) }
      : getOverviewPresetRange("last_30_days", today);
  const activePreset = findOverviewPreset(dateRange.from, dateRange.to, today);
  const periodDays = differenceInCalendarDays(dateRange.to, dateRange.from) + 1;
  const [draftDateRange, setDraftDateRange] = useState<DateRange>({
    from: undefined,
    to: undefined,
  });
  const [pickerOpen, setPickerOpen] = useState(false);
  const openCustomRangeAfterPreset = useRef(false);
  const [request, setRequest] = useState<{
    key: string;
    data?: OverviewData;
    error?: string;
  } | null>(null);
  const [recentActivity, setRecentActivity] = useState<OverviewActivityItem[]>([]);
  const [recentActivityLoading, setRecentActivityLoading] = useState(true);
  const [recentActivityError, setRecentActivityError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    const loadRecentActivity = async () => {
      try {
        const { data, error } = await supabase
          .from("admin_audit_log")
          .select("id, actor_id, action, target_type, target_id, created_at")
          .order("created_at", { ascending: false })
          .limit(20);
        if (error) throw new Error(error.message);

        const rows = data ?? [];
        const profileIds = Array.from(
          new Set(rows.flatMap((row) => [row.actor_id, ...(row.target_id ? [row.target_id] : [])])),
        );
        const profileNames = new Map<string, string>();
        if (profileIds.length) {
          const { data: profiles, error: profileError } = await supabase.rpc("admin_get_profiles", {
            _ids: profileIds,
          });
          if (profileError) throw new Error(profileError.message);
          (profiles ?? []).forEach((profile) => profileNames.set(profile.id, profile.full_name));
        }

        const items = rows.map((row) => ({
          id: row.id,
          actor: profileNames.get(row.actor_id) ?? row.actor_id.slice(0, 8),
          action: row.action.replace(/[._]/g, " "),
          target: row.target_id
            ? (profileNames.get(row.target_id) ??
              `${row.target_type} · ${row.target_id.slice(0, 8)}`)
            : row.target_type,
          createdAt: row.created_at,
        }));
        if (!cancelled) {
          setRecentActivity(items);
          setRecentActivityError(undefined);
        }
      } catch (error) {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "Unexpected error";
        console.error("[admin:overview] failed to load recent activity", error);
        setRecentActivityError(message);
      } finally {
        if (!cancelled) setRecentActivityLoading(false);
      }
    };

    void loadRecentActivity();
    return () => {
      cancelled = true;
    };
  }, []);

  const updateSearch = useCallback(
    (
      updates: Partial<{
        from: string;
        to: string;
        compare: OverviewCompareMode;
        granularity: "auto" | OverviewGranularity;
      }>,
      replace = false,
    ) => {
      void navigate({
        search: (previous) => ({ ...previous, ...updates }),
        replace,
      });
    },
    [navigate],
  );

  useEffect(() => {
    if (from && to && search.compare && search.granularity) return;

    const defaultRange = getOverviewPresetRange("last_30_days", today);
    updateSearch(
      {
        from: from && to ? from : format(defaultRange.from, "yyyy-MM-dd"),
        to: from && to ? to : format(defaultRange.to, "yyyy-MM-dd"),
        compare: compareMode,
        granularity: requestedGranularity,
      },
      true,
    );
  }, [
    from,
    to,
    search.compare,
    search.granularity,
    compareMode,
    requestedGranularity,
    today,
    updateSearch,
  ]);

  const requestKey = from && to ? `${from}|${to}|${compareMode}|${requestedGranularity}` : null;

  useEffect(() => {
    if (!from || !to || !requestKey) return;

    let cancelled = false;
    const load = async () => {
      try {
        const { data, error } = await supabase.rpc("admin_overview_analytics", {
          _from: from,
          _to: to,
          _compare: compareMode,
          _granularity: requestedGranularity,
        });
        if (error) throw new Error(error.message);

        const row = data?.[0];
        if (!row) throw new Error("The analytics query returned no result.");
        const parsed = overviewResponseSchema.safeParse(row);
        if (!parsed.success) {
          throw new Error(`Unexpected analytics response: ${parsed.error.message}`);
        }

        if (!cancelled) {
          setRequest({
            key: requestKey,
            data: {
              totalUsers: parsed.data.total_users,
              activeMembers30d: parsed.data.active_members_30d,
              revenueKobo: parsed.data.revenue_kobo,
              previousRevenueKobo: parsed.data.previous_revenue_kobo,
              orders: parsed.data.orders,
              previousOrders: parsed.data.previous_orders,
              signups: parsed.data.signups,
              previousSignups: parsed.data.previous_signups,
              granularity: parsed.data.resolved_granularity,
              revenueSeries: parsed.data.revenue_series,
              signupSeries: parsed.data.signup_series,
            },
          });
        }
      } catch (error) {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "Unexpected error";
        console.error("[admin:overview] failed to load analytics", error);
        setRequest({ key: requestKey, error: message });
        toast.error(`Could not load overview analytics: ${message}`);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [from, to, requestKey, compareMode, requestedGranularity]);

  const currentRequest = request?.key === requestKey ? request : null;
  const metrics = currentRequest?.data;
  const requestError = currentRequest?.error;
  const loading = !requestKey || !currentRequest;
  const membershipTierData = useMemo(
    () =>
      Object.entries(TIER_LABELS).map(([tier, label]) => ({
        label,
        count: members.reduce(
          (total, member) => total + Number(member.membership_tier === tier),
          0,
        ),
      })),
    [members],
  );

  const applyDatePreset = (value: string) => {
    const preset = OVERVIEW_DATE_PRESETS.find((option) => option.value === value);
    if (!preset) return;
    if (preset.value === "custom") {
      setDraftDateRange({ from: undefined, to: undefined });
      openCustomRangeAfterPreset.current = true;
      setPickerOpen(false);
      return;
    }

    const nextRange = getOverviewPresetRange(preset.value, today);
    updateSearch({
      from: format(nextRange.from, "yyyy-MM-dd"),
      to: format(nextRange.to, "yyyy-MM-dd"),
      compare: preset.value === "all_time" ? "none" : "previous",
    });
    setDraftDateRange(nextRange);
    setPickerOpen(false);
  };

  const hasCompleteRange = Boolean(from && to);
  const periodLabel = `${format(dateRange.from, "MMM d, yyyy")} – ${format(dateRange.to, "MMM d, yyyy")}`;
  const periodHeading =
    activePreset === "custom"
      ? "Selected date range"
      : (OVERVIEW_DATE_PRESETS.find((preset) => preset.value === activePreset)?.label ?? null);

  const changeFor = (current?: number, previous?: number) => {
    if (current === undefined || previous === undefined) return undefined;
    if (previous === 0) {
      return current === 0
        ? { label: "0%", tone: "text-muted-foreground" }
        : { label: "New", tone: "text-emerald-700" };
    }

    const percent = Math.round(((current - previous) / previous) * 100);
    return {
      label: `${percent > 0 ? "+" : ""}${percent}%`,
      tone:
        percent > 0 ? "text-emerald-700" : percent < 0 ? "text-red-600" : "text-muted-foreground",
    };
  };

  return (
    <div className="flex-1 p-6 lg:p-8">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        {periodHeading && (
          <div>
            <div className="text-sm font-semibold">{periodHeading}</div>
            <div className="text-xs text-muted-foreground">
              {compareMode === "none"
                ? "No previous period to compare"
                : `Compared with previous ${periodDays} ${periodDays === 1 ? "day" : "days"}`}
            </div>
          </div>
        )}
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          <CustomSelect
            value={activePreset}
            onValueChange={applyDatePreset}
            className="w-full sm:w-[220px]"
            aria-label="Select a date range preset"
            onCloseAutoFocus={() => {
              if (!openCustomRangeAfterPreset.current) return;
              openCustomRangeAfterPreset.current = false;
              window.requestAnimationFrame(() => setPickerOpen(true));
            }}
          >
            {OVERVIEW_DATE_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
          </CustomSelect>
          <CustomSelect
            value={requestedGranularity}
            onValueChange={(value) => {
              if (
                value === "auto" ||
                value === "hourly" ||
                value === "daily" ||
                value === "weekly" ||
                value === "monthly"
              ) {
                updateSearch({ granularity: value });
              }
            }}
            className="w-full sm:w-[150px]"
            aria-label="Select chart granularity"
          >
            <option value="auto">Auto granularity</option>
            <option value="hourly">Hourly</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </CustomSelect>
          <Popover
            open={pickerOpen}
            onOpenChange={(open) => {
              setPickerOpen(open);
              if (open) setDraftDateRange({ from: undefined, to: undefined });
            }}
          >
            <PopoverTrigger asChild>
              <Button variant="outline" className="w-full justify-start sm:w-auto">
                <Calendar className="h-4 w-4" />
                {!hasCompleteRange
                  ? "Select date range"
                  : activePreset === "all_time"
                    ? "All time"
                    : periodLabel}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-auto p-0">
              <DateRangeCalendar
                mode="range"
                selected={draftDateRange}
                onSelect={(range) => {
                  const nextRange = range ?? { from: undefined, to: undefined };
                  setDraftDateRange(nextRange);
                  if (nextRange.from && nextRange.to) {
                    updateSearch({
                      from: format(nextRange.from, "yyyy-MM-dd"),
                      to: format(nextRange.to, "yyyy-MM-dd"),
                      compare: "previous",
                    });
                    setPickerOpen(false);
                  }
                }}
                defaultMonth={activePreset === "all_time" ? today : dateRange.from}
                numberOfMonths={2}
                disabled={{ after: today }}
              />
            </PopoverContent>
          </Popover>
        </div>
      </div>
      {requestError && (
        <div
          role="alert"
          className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
        >
          Could not load overview analytics: {requestError}
        </div>
      )}
      {loading ? (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
          {OVERVIEW_DATE_PRESETS.slice(0, 5).map((preset) => (
            <div key={preset.value} className="rounded-lg border bg-card px-4 py-3 shadow-sm">
              <Skeleton className="mb-2 h-7 w-20" />
              <Skeleton className="h-3 w-24" />
            </div>
          ))}
        </div>
      ) : (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <MetricCard label="Total users" value={metrics?.totalUsers ?? "—"} tone="text-primary" />
          <MetricCard
            label="Revenue"
            value={metrics ? money(metrics.revenueKobo) : "—"}
            tone="text-primary"
            change={changeFor(metrics?.revenueKobo, metrics?.previousRevenueKobo ?? undefined)}
          />
          <MetricCard
            label="Orders"
            value={metrics?.orders ?? "—"}
            tone="text-primary"
            change={changeFor(metrics?.orders, metrics?.previousOrders ?? undefined)}
          />
          <MetricCard
            label="Signups"
            value={metrics?.signups ?? "—"}
            tone="text-primary"
            change={changeFor(metrics?.signups, metrics?.previousSignups ?? undefined)}
          />
          <MetricCard
            label="Active members (last 30 days)"
            value={metrics?.activeMembers30d ?? "—"}
            tone="text-primary"
            title="Members with recorded activity in the last 30 days. This is not a live session count."
          />
        </div>
      )}
      {metrics && (
        <p className="mb-3 text-xs text-muted-foreground">
          Chart granularity:{" "}
          {requestedGranularity === "auto"
            ? `Automatic (${metrics.granularity})`
            : metrics.granularity}
        </p>
      )}
      <OverviewCharts
        revenueSeries={metrics?.revenueSeries}
        signupSeries={metrics?.signupSeries}
        membershipTiers={membershipTierData}
        membershipLoading={!membersLoaded}
        recentActivity={recentActivity}
        recentActivityLoading={recentActivityLoading}
        recentActivityError={recentActivityError}
        granularity={metrics?.granularity ?? "daily"}
        compare={compareMode === "previous"}
        loading={loading}
        error={requestError}
        formatRevenue={money}
      />
    </div>
  );
}

/* ---------- helpers ---------- */

const trialExpiryFormatter = new Intl.DateTimeFormat("en-NG", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Africa/Lagos",
  timeZoneName: "short",
});
const paidExpiryFormatter = new Intl.DateTimeFormat("en-NG", {
  dateStyle: "medium",
  timeZone: "UTC",
});

function formatPaymentTimestamp(value: string | null, memberId: string) {
  if (!value) return "Not recorded";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    console.error("[admin:membership-payment] invalid timestamp", memberId);
    return "Invalid timestamp";
  }
  return trialExpiryFormatter.format(date);
}

function getMembershipTrialExpiry(member: Profile, now: number) {
  if (!member.membership_trial_started_at || !member.membership_trial_expires_at) return null;

  const expiresAt = new Date(member.membership_trial_expires_at);
  if (Number.isNaN(expiresAt.getTime())) {
    console.error("[admin:membership-trial] invalid expiry timestamp", member.id);
    return { timestamp: "Invalid expiry timestamp", remaining: "Unavailable" };
  }

  const expired = member.membership_trial_expired_at !== null || expiresAt.getTime() <= now;
  const converted = !expired && member.membership_expires_at !== null;
  const tierChanged =
    !expired &&
    !converted &&
    member.membership_trial_tier !== null &&
    member.membership_tier !== member.membership_trial_tier;
  const remaining = converted
    ? "Converted to paid"
    : tierChanged
      ? "Tier changed"
      : expired
        ? `Expired ${formatDistance(expiresAt, new Date(now))} ago`
        : `Ends ${formatDistance(expiresAt, new Date(now), { addSuffix: true })}`;

  return {
    timestamp: trialExpiryFormatter.format(expiresAt),
    remaining,
  };
}

function getPaidMembershipPeriod(
  member: Profile,
  payment: MembershipPaymentSummary | null,
  now: number,
  paymentLoadError: string | null,
) {
  const expiryDate = member.membership_expires_at as string | null;
  if (!payment && !expiryDate) return null;

  let formattedExpiryDate = "Not set";
  let remaining = "Membership expiry unavailable";
  if (expiryDate) {
    const parsedExpiry = parseISO(expiryDate);
    if (Number.isNaN(parsedExpiry.getTime())) {
      console.error("[admin:membership-payment] invalid expiry date", member.id);
      formattedExpiryDate = "Invalid expiry date";
      remaining = "Unavailable";
    } else {
      formattedExpiryDate = paidExpiryFormatter.format(new Date(`${expiryDate}T00:00:00Z`));
      const todayUtc = new Date(now).toISOString().slice(0, 10);
      const daysRemaining = differenceInCalendarDays(parsedExpiry, parseISO(todayUtc));
      remaining =
        daysRemaining > 0
          ? `${daysRemaining} days remaining`
          : daysRemaining === 0
            ? "Expires today"
            : `Expired ${Math.abs(daysRemaining)} days ago`;
    }
  }

  return {
    initiatedAt: payment
      ? formatPaymentTimestamp(payment.created_at, member.id)
      : paymentLoadError
        ? "Unavailable (payment history could not be loaded)"
        : "No successful payment found",
    paidAt: payment
      ? formatPaymentTimestamp(payment.paid_at, member.id)
      : paymentLoadError
        ? "Unavailable (payment history could not be loaded)"
        : "Not recorded",
    expiryDate: formattedExpiryDate,
    remaining,
  };
}

function Stat({
  label,
  value,
  tone = "bg-muted",
}: {
  label: string;
  value: number | string;
  tone?: string;
}) {
  return (
    <div className={`rounded-md ${tone} px-3 py-1.5`}>
      <span className="font-semibold">{value}</span>{" "}
      <span className="text-[10px] uppercase tracking-wider opacity-80">{label}</span>
    </div>
  );
}
function MetricCard({
  label,
  value,
  tone = "text-foreground",
  title,
  change,
}: {
  label: string;
  value: number | string;
  tone?: string;
  title?: string;
  change?: { label: string; tone: string };
}) {
  return (
    <div title={title} className="rounded-lg border bg-card px-4 py-3 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <div className={`text-2xl font-bold leading-none tracking-tight ${tone}`}>{value}</div>
        {change && (
          <div className={`whitespace-nowrap pt-0.5 text-[10px] font-medium ${change.tone}`}>
            {change.label}
          </div>
        )}
      </div>
      <div className="mt-1.5 text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

type AdminTableFilterOption = { value: string; label: string };
type AdminTableFilter = {
  key: string;
  label: string;
  value: string;
  options: AdminTableFilterOption[];
  onChange: (value: string) => void;
};

function AdminTableFilters({
  search,
  searchPlaceholder,
  onSearchChange,
  filters,
  onClear,
}: {
  search: string;
  searchPlaceholder: string;
  onSearchChange: (value: string) => void;
  filters: AdminTableFilter[];
  onClear: () => void;
}) {
  const hasActiveFilters =
    search.trim().length > 0 || filters.some((filter) => filter.value !== "all");

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
      <div className="relative min-w-[220px] flex-[1.5]">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm outline-none focus:border-primary"
        />
      </div>
      {filters.map((filter) => (
        <CustomSelect
          key={filter.key}
          value={filter.value}
          onValueChange={filter.onChange}
          aria-label={`Filter by ${filter.label.toLowerCase()}`}
          className="h-9 min-w-[140px] flex-1 rounded-md border bg-background px-2 text-sm text-foreground"
        >
          {filter.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </CustomSelect>
      ))}
      {hasActiveFilters && (
        <button
          type="button"
          onClick={onClear}
          className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          Clear filters
        </button>
      )}
    </div>
  );
}

/* ---------- Audit log ---------- */

function AuditLog() {
  const [rows, setRows] = useState<any[]>([]);
  const [actors, setActors] = useState<Record<string, any>>({});
  const [search, setSearch] = useState("");
  const [actionFilter, setActionFilter] = useState("all");
  const [targetTypeFilter, setTargetTypeFilter] = useState("all");
  useEffect(() => {
    (async () => {
      const { data } = await supabase
        .from("admin_audit_log")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      setRows(data ?? []);
      const ids = Array.from(
        new Set([
          ...(data ?? []).map((r: any) => r.actor_id),
          ...(data ?? []).map((r: any) => r.target_id).filter(Boolean),
        ]),
      );
      if (ids.length) {
        const { data: ps } = await supabase.rpc("admin_get_profiles", { _ids: ids });
        const map: any = {};
        (ps ?? []).forEach((p: any) => {
          map[p.id] = p;
        });
        setActors(map);
      }
    })();
  }, []);
  const actions = Array.from(new Set(rows.map((row) => row.action))).sort();
  const targetTypes = Array.from(new Set(rows.map((row) => row.target_type))).sort();
  const filteredRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (actionFilter !== "all" && row.action !== actionFilter) return false;
      if (targetTypeFilter !== "all" && row.target_type !== targetTypeFilter) return false;
      if (!needle) return true;
      const targetName = row.target_id
        ? (actors[row.target_id]?.full_name ?? row.target_id)
        : row.target_type;
      return [
        actors[row.actor_id]?.full_name,
        row.actor_id,
        row.action,
        row.target_type,
        targetName,
        JSON.stringify(row.metadata),
      ].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(needle),
      );
    });
  }, [rows, actors, search, actionFilter, targetTypeFilter]);
  return (
    <div className="flex-1 p-6 lg:p-8">
      <AdminTableFilters
        search={search}
        searchPlaceholder="Search actor, action, target, or details…"
        onSearchChange={setSearch}
        filters={[
          {
            key: "action",
            label: "action",
            value: actionFilter,
            options: [
              { value: "all", label: "All actions" },
              ...actions.map((action) => ({ value: action, label: action })),
            ],
            onChange: setActionFilter,
          },
          {
            key: "target-type",
            label: "target type",
            value: targetTypeFilter,
            options: [
              { value: "all", label: "All target types" },
              ...targetTypes.map((targetType) => ({ value: targetType, label: targetType })),
            ],
            onChange: setTargetTypeFilter,
          },
        ]}
        onClear={() => {
          setSearch("");
          setActionFilter("all");
          setTargetTypeFilter("all");
        }}
      />
      <div>
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col style={{ width: "16%" }} />
            <col style={{ width: "20%" }} />
            <col style={{ width: "14%" }} />
            <col style={{ width: "20%" }} />
            <col style={{ width: "30%" }} />
          </colgroup>
          <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="p-3">When</th>
              <th className="p-3">Actor</th>
              <th className="p-3">Action</th>
              <th className="p-3">Target</th>
              <th className="p-3">Details</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((r) => (
              <tr key={r.id} className="border-b transition hover:bg-muted/40">
                <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">
                  {formatDistanceToNow(new Date(r.created_at), { addSuffix: true })}
                </td>
                <td className="p-3 text-xs">
                  {actors[r.actor_id]?.full_name ?? r.actor_id.slice(0, 8)}
                </td>
                <td className="p-3">
                  <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{r.action}</code>
                </td>
                <td className="p-3 text-xs">
                  {r.target_id
                    ? (actors[r.target_id]?.full_name ??
                      r.target_type + " · " + r.target_id.slice(0, 8))
                    : r.target_type}
                </td>
                <td className="p-3 text-[11px] text-muted-foreground">
                  <code className="break-all whitespace-normal">{JSON.stringify(r.metadata)}</code>
                </td>
              </tr>
            ))}
            {filteredRows.length === 0 && (
              <tr>
                <td colSpan={5} className="p-10 text-center text-sm text-muted-foreground">
                  {rows.length ? "No audit entries match these filters." : "No audit entries yet."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------- Analytics tab ---------- */

function AnalyticsTab({ members }: { members: Profile[] }) {
  const tierCounts: Record<string, number> = {};
  const stageCounts: Record<string, number> = {};
  members.forEach((m) => {
    tierCounts[m.membership_tier] = (tierCounts[m.membership_tier] ?? 0) + 1;
    stageCounts[m.crm_stage] = (stageCounts[m.crm_stage] ?? 0) + 1;
  });
  return (
    <div className="flex-1 overflow-auto p-6">
      <h2 className="mb-4 font-display text-xl">Membership snapshot</h2>
      <div className="grid gap-4 md:grid-cols-5">
        {Object.entries(TIER_LABELS).map(([k, label]) => (
          <div key={k} className="rounded-xl border bg-card p-5">
            <div className="text-xs uppercase tracking-wider text-muted-foreground">{label}</div>
            <div className="mt-2 font-display text-3xl">{tierCounts[k] ?? 0}</div>
          </div>
        ))}
      </div>
      <h2 className="mb-4 mt-8 font-display text-xl">Pipeline distribution</h2>
      <div className="grid gap-4 md:grid-cols-4 lg:grid-cols-7">
        {STAGES.map((s) => (
          <div key={s.key} className="rounded-xl border bg-card p-5">
            <span className={`inline-block rounded px-2 py-0.5 text-[11px] ${s.color}`}>
              {s.label}
            </span>
            <div className="mt-2 font-display text-3xl">{stageCounts[s.key] ?? 0}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------- Member detail drawer ---------- */

function MemberDrawer({
  member,
  now,
  payment,
  paymentLoadError,
  roles,
  isSuperAdmin,
  actorId,
  onClose,
  onChanged,
}: {
  member: Profile;
  now: number;
  payment: MembershipPaymentSummary | null;
  paymentLoadError: string | null;
  roles: ("member" | "admin" | "super_admin")[];
  isSuperAdmin: boolean;
  actorId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [audit, setAudit] = useState<any[]>([]);
  const [badges, setBadges] = useState<any[]>([]);
  const [memberCops, setMemberCops] = useState<any[]>([]);
  const [bookings, setBookings] = useState<any[]>([]);
  const [badgeLabel, setBadgeLabel] = useState("");
  const [tier, setTier] = useState<string>(member.membership_tier);
  const [status, setStatus] = useState<string>(member.membership_status);
  const [accountStatus, setAccountStatus] = useState<AccountLifecycleStatus>(
    member.account_status ?? "active",
  );
  const [accountStatusReason, setAccountStatusReason] = useState<string | null>(
    member.account_status_reason ?? null,
  );
  const [accountActionBusy, setAccountActionBusy] = useState(false);
  const [signInSyncWarning, setSignInSyncWarning] = useState<string | null>(null);
  const [banDialogOpen, setBanDialogOpen] = useState(false);
  const [banReasonDraft, setBanReasonDraft] = useState("");
  const trialExpiry = getMembershipTrialExpiry(member, now);
  const paidPeriod = getPaidMembershipPeriod(member, payment, now, paymentLoadError);
  const targetIsStaff = roles.some((role) => role === "admin" || role === "super_admin");
  const canManageAccountLifecycle = member.id !== actorId && (isSuperAdmin || !targetIsStaff);

  const reloadBadges = async () => {
    const { data } = await supabase
      .from("member_badges")
      .select("*")
      .eq("user_id", member.id)
      .order("awarded_at", { ascending: false });
    setBadges(data ?? []);
  };

  useEffect(() => {
    setTier(member.membership_tier);
    setStatus(member.membership_status);
    setAccountStatusReason(member.account_status_reason ?? null);
    (async () => {
      const [{ data: a }, { data: b }, { data: cm }, { data: bk }] = await Promise.all([
        supabase
          .from("admin_audit_log")
          .select("*")
          .eq("target_id", member.id)
          .order("created_at", { ascending: false })
          .limit(50),
        supabase
          .from("member_badges")
          .select("*")
          .eq("user_id", member.id)
          .order("awarded_at", { ascending: false }),
        supabase.from("cop_memberships").select("cop, joined_at").eq("member_id", member.id),
        supabase
          .from("mentorship_bookings")
          .select("id, topic, status, mentor_id, requester_id, created_at")
          .or(`mentor_id.eq.${member.id},requester_id.eq.${member.id}`)
          .order("created_at", { ascending: false })
          .limit(20),
      ]);
      setAudit(a ?? []);
      setBadges(b ?? []);
      setMemberCops(cm ?? []);
      setBookings(bk ?? []);
    })();
  }, [member.id]);

  useEffect(() => {
    setAccountStatus(member.account_status ?? "active");
    setAccountStatusReason(member.account_status_reason ?? null);
    setSignInSyncWarning(null);
  }, [member.id, member.account_status, member.account_status_reason]);

  const updateProfile = async (patch: Record<string, any>, action: AuditAction, metadata?: any) => {
    const { error } = await supabase
      .from("profiles")
      .update(patch as any)
      .eq("id", member.id);
    if (error) return toast.error(error.message);
    await logAudit({ actorId, action, targetType: "profile", targetId: member.id, metadata });
    toast.success("Saved");
    onChanged();
  };

  const saveTier = async (val: string) => {
    setTier(val);
    await updateProfile({ membership_tier: val as any }, "member.tier_change", {
      from: member.membership_tier,
      to: val,
    });
  };
  const saveStatus = async (val: string) => {
    if (member.membership_status === "pending" && val === "active") {
      toast.error("Membership activates automatically after application submission.");
      return;
    }
    setStatus(val);
    await updateProfile(
      { membership_status: val as any },
      val === "suspended" ? "member.suspend" : "member.reactivate",
      { from: member.membership_status, to: val },
    );
  };

  const changeAccountStatus = async (
    nextStatus: AccountLifecycleStatus,
    reason?: string,
    retrySignInSync = false,
  ) => {
    const confirmation: Partial<Record<AccountLifecycleStatus, string>> = {
      suspended:
        "Suspend this account? The member can still sign in but will only see an access notice.",
      deactivated: "Deactivate this account? The member will no longer be able to sign in.",
      deleted:
        "Soft delete this account? It will be hidden and sign-in blocked, but its data can be restored.",
    }[nextStatus];
    if (!retrySignInSync && confirmation && !window.confirm(confirmation)) return;

    setAccountActionBusy(true);
    try {
      const result = await updateAccountLifecycle({
        data: {
          targetId: member.id,
          status: nextStatus,
          reason,
        },
      });
      setAccountStatus(nextStatus);
      setAccountStatusReason(
        nextStatus === "active"
          ? null
          : reason?.trim() || (retrySignInSync ? accountStatusReason : null),
      );
      setSignInSyncWarning(result.warning);
      setBanDialogOpen(false);
      setBanReasonDraft("");
      if (result.warning) toast.error(result.warning);
      else if (retrySignInSync) toast.success("Sign-in status synced.");
      else toast.success(`Account ${ACCOUNT_STATUS_LABELS[nextStatus].toLowerCase()}.`);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update account status.");
    } finally {
      setAccountActionBusy(false);
    }
  };

  const toggleRole = async (role: "admin" | "super_admin") => {
    const has = roles.includes(role);
    if (has) {
      const { error } = await supabase
        .from("user_roles")
        .delete()
        .eq("user_id", member.id)
        .eq("role", role);
      if (error) return toast.error(error.message);
      await logAudit({
        actorId,
        action: "role.revoke",
        targetType: "user_role",
        targetId: member.id,
        metadata: { role },
      });
    } else {
      const { error } = await supabase.from("user_roles").insert({ user_id: member.id, role });
      if (error) return toast.error(error.message);
      await logAudit({
        actorId,
        action: "role.grant",
        targetType: "user_role",
        targetId: member.id,
        metadata: { role },
      });
    }
    toast.success("Role updated");
    onChanged();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex cursor-pointer justify-end bg-black/50"
      onClick={onClose}
    >
      <aside
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-xl flex-col overflow-y-auto bg-card shadow-xl cursor-auto"
      >
        <div className="flex items-start justify-between gap-3 border-b p-5">
          <div className="flex items-start gap-3">
            <UserAvatar name={member.full_name || member.email} src={member.avatar_url} size={56} />
            <div>
              <h2 className="font-display text-xl">{member.full_name || "(no name)"}</h2>
              <div className="text-sm text-muted-foreground">{member.email}</div>
              <div className="text-xs text-muted-foreground">
                {member.organisation_name} · {ORG_TYPE_LABELS[member.organisation_type] ?? ""}
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                <span className="rounded bg-muted px-2 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground">
                  Account: {ACCOUNT_STATUS_LABELS[accountStatus]}
                </span>
                {roles.map((r) => (
                  <span
                    key={r}
                    className="rounded bg-primary/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-primary"
                  >
                    {r.replace("_", " ")}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <button onClick={onClose} className="rounded-md p-1.5 hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </div>

        <Section title="Membership" icon={Briefcase}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label="Tier"
              value={tier}
              onChange={saveTier}
              options={Object.entries(TIER_LABELS).map(([k, v]) => ({ value: k, label: v }))}
            />
            <Pick
              label="Membership status"
              value={status}
              onChange={saveStatus}
              options={(status === "pending"
                ? ["pending", "suspended"]
                : ["active", "lapsed", "suspended"]
              ).map((s) => ({ value: s, label: s }))}
            />
          </div>
          {trialExpiry && (
            <div className="mt-4 rounded-md border p-3 text-sm">
              <div className="text-xs font-medium text-muted-foreground">Trial expiry</div>
              <div>{trialExpiry.timestamp}</div>
              <div className="text-xs text-muted-foreground">{trialExpiry.remaining}</div>
            </div>
          )}
          {paidPeriod && (
            <div className="mt-4 rounded-md border p-3 text-sm">
              <div className="text-xs font-medium text-muted-foreground">
                Paid membership period
              </div>
              <div>Upgrade initiated: {paidPeriod.initiatedAt}</div>
              <div>Payment completed: {paidPeriod.paidAt}</div>
              <div>Expires: {paidPeriod.expiryDate}</div>
              <div className="text-xs text-muted-foreground">{paidPeriod.remaining}</div>
            </div>
          )}
          {paymentLoadError && (
            <p className="mt-3 text-xs text-destructive">
              Payment history unavailable: {paymentLoadError}
            </p>
          )}
        </Section>

        <Section title="Profile details">
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <Detail label="Role title" value={member.role_title || "—"} />
            <Detail label="Phone" value={member.phone || "—"} />
            <Detail label="Location" value={member.location || "—"} />
            <Detail label="Website" value={member.website_url || "—"} />
            <Detail label="LinkedIn" value={member.linkedin_url || "—"} />
            <Detail label="Sectors" value={(member.sectors ?? []).join(", ") || "—"} />
            <Detail label="SDG focus" value={(member.sdg_focus ?? []).join(", ") || "—"} />
            {member.bio && (
              <div className="sm:col-span-2">
                <Detail label="Bio" value={member.bio} />
              </div>
            )}
          </div>
        </Section>

        <Section title="Engagement & CoPs" icon={Network}>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-md border p-2">
              <div className="font-display text-xl">{member.engagement_score ?? 0}</div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Score
              </div>
            </div>
            <div className="rounded-md border p-2">
              <div className="font-display text-xl">{memberCops.length}</div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">CoPs</div>
            </div>
            <div className="rounded-md border p-2">
              <div className="font-display text-xl">{bookings.length}</div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Mentor sessions
              </div>
            </div>
          </div>
          {memberCops.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1">
              {memberCops.map((c) => {
                const meta = COPS.find((x) => x.key === c.cop);
                return (
                  <span
                    key={c.cop}
                    className="rounded-full bg-accent px-2 py-0.5 text-[10px]"
                    style={{ borderLeft: `3px solid ${meta?.color}` }}
                  >
                    {meta?.name ?? c.cop}
                  </span>
                );
              })}
            </div>
          )}
        </Section>

        <Section title="Activity timeline" icon={History}>
          <div className="space-y-2">
            {audit.map((a) => (
              <div key={a.id} className="rounded-md border p-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <code className="rounded bg-muted px-1.5 py-0.5">{a.action}</code>
                  <span className="text-muted-foreground">
                    {formatDistanceToNow(new Date(a.created_at), { addSuffix: true })}
                  </span>
                </div>
                {typeof a.metadata?.reason === "string" && a.metadata.reason && (
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    Reason: {a.metadata.reason}
                  </p>
                )}
              </div>
            ))}
            {audit.length === 0 && (
              <div className="text-xs text-muted-foreground">No activity logged.</div>
            )}
          </div>
        </Section>

        <Section title="Badges" icon={Award} collapsible>
          <div className="flex flex-wrap gap-1">
            {badges.length === 0 && (
              <span className="text-xs text-muted-foreground">No badges yet.</span>
            )}
            {badges.map((b) => (
              <span
                key={b.id}
                className="inline-flex items-center gap-1 rounded-full bg-gold/20 px-2 py-0.5 text-[11px] text-gold-foreground"
              >
                {b.label}
                <button
                  onClick={async () => {
                    if (!confirm(`Revoke "${b.label}"?`)) return;
                    await supabase.from("member_badges").delete().eq("id", b.id);
                    await logAudit({
                      actorId,
                      action: "note.delete",
                      targetType: "profile",
                      targetId: member.id,
                      metadata: { badge: b.badge_key },
                    });
                    reloadBadges();
                  }}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
          <div className="mt-2 flex gap-2">
            <input
              value={badgeLabel}
              onChange={(e) => setBadgeLabel(e.target.value)}
              placeholder="Award custom badge (e.g. Champion 2026)"
              className="h-9 flex-1 rounded-md border bg-background px-3 text-sm"
            />
            <button
              onClick={async () => {
                const label = badgeLabel.trim();
                if (!label) return;
                const key = label.toLowerCase().replace(/\s+/g, "_");
                const { error } = await supabase
                  .from("member_badges")
                  .insert({ user_id: member.id, badge_key: key, label, awarded_by: actorId });
                if (error) return toast.error(error.message);
                await logAudit({
                  actorId,
                  action: "note.create",
                  targetType: "profile",
                  targetId: member.id,
                  metadata: { badge: key },
                });
                setBadgeLabel("");
                reloadBadges();
                toast.success("Badge awarded");
              }}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground"
            >
              Award
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {[
              "ESO Champion",
              "NIIRIC Contributor",
              "GIIS Advocate",
              "Deal Maker",
              "ACII 2026 Founding Member",
              "Climate Finance Leader",
            ].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setBadgeLabel(s)}
                className="rounded-full border border-dashed px-2 py-0.5 text-[10px] text-muted-foreground hover:border-primary hover:text-primary"
              >
                + {s}
              </button>
            ))}
          </div>
        </Section>

        <Section title="Communication" icon={MessageSquare} collapsible>
          <div className="space-y-4">
            <AdminSendMessage recipientId={member.id} actorId={actorId} onSent={onChanged} />
            <AdminSendNotification recipientIds={[member.id]} onSent={onChanged} />
            <div className="flex flex-wrap gap-2">
              <a
                href={`mailto:${member.email}`}
                className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
              >
                <Mail className="h-3 w-3" /> Email
              </a>
              {member.linkedin_url && (
                <a
                  href={member.linkedin_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
                >
                  <ExternalLink className="h-3 w-3" /> LinkedIn
                </a>
              )}
              <a
                href={`/messages?to=${member.id}`}
                className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
              >
                <Mail className="h-3 w-3" /> Open DM
              </a>
            </div>
          </div>
        </Section>

        {isSuperAdmin && (
          <Section title="Role management" icon={Shield} collapsible>
            <div className="flex flex-wrap gap-2">
              {(["admin", "super_admin"] as const).map((r) => {
                const has = roles.includes(r);
                return (
                  <button
                    key={r}
                    onClick={() => toggleRole(r)}
                    className={`rounded-md border px-3 py-1.5 text-xs ${has ? "border-destructive bg-destructive/10 text-destructive" : "hover:bg-muted"}`}
                  >
                    {has ? `Revoke ${r.replace("_", " ")}` : `Grant ${r.replace("_", " ")}`}
                  </button>
                );
              })}
            </div>
          </Section>
        )}

        <Section title="Account lifecycle" icon={Shield}>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">Account status</span>
              <span className="rounded bg-muted px-2 py-0.5 text-xs">
                {ACCOUNT_STATUS_LABELS[accountStatus]}
              </span>
            </div>
            {accountStatus === "banned" && accountStatusReason && (
              <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs">
                Ban reason: {accountStatusReason}
              </p>
            )}
            {canManageAccountLifecycle ? (
              <>
                {signInSyncWarning && (
                  <div className="space-y-2" role="alert">
                    <p className="text-xs text-destructive">{signInSyncWarning}</p>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() =>
                        void changeAccountStatus(
                          accountStatus,
                          accountStatus === "banned" ? (accountStatusReason ?? "") : undefined,
                          true,
                        )
                      }
                    >
                      Retry sign-in access sync
                    </Button>
                  </div>
                )}
                {!signInSyncWarning &&
                  (accountStatus === "deactivated" || accountStatus === "deleted") && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() =>
                        void changeAccountStatus(
                          accountStatus,
                          accountStatusReason ?? undefined,
                          true,
                        )
                      }
                    >
                      Sync sign-in status
                    </Button>
                  )}
                <div className="flex flex-wrap gap-2">
                  {accountStatus !== "active" && accountStatus !== "deleted" && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() => void changeAccountStatus("active")}
                    >
                      {accountStatus === "suspended" || accountStatus === "banned"
                        ? "Reinstate account"
                        : "Activate account"}
                    </Button>
                  )}
                  {accountStatus === "active" && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() => void changeAccountStatus("suspended")}
                    >
                      Suspend account
                    </Button>
                  )}
                  {accountStatus !== "deleted" && accountStatus !== "deactivated" && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() => void changeAccountStatus("deactivated")}
                    >
                      Deactivate account
                    </Button>
                  )}
                  {accountStatus !== "deleted" && accountStatus !== "banned" && (
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={accountActionBusy}
                      onClick={() => {
                        setBanReasonDraft("");
                        setBanDialogOpen(true);
                      }}
                    >
                      Ban account
                    </Button>
                  )}
                  {accountStatus !== "deleted" ? (
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={accountActionBusy}
                      onClick={() => void changeAccountStatus("deleted")}
                    >
                      Delete
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={accountActionBusy}
                      onClick={() => void changeAccountStatus("active")}
                    >
                      Restore account
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                Only a super admin can manage staff accounts, and admins cannot change their own
                account status.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Account access is separate from membership status, tier, and payment history.
            </p>
          </div>
          <Dialog open={banDialogOpen} onOpenChange={setBanDialogOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Ban account</DialogTitle>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">
                The member will be blocked from signing in. A reason is required and recorded in the
                admin audit log.
              </p>
              <div className="space-y-2">
                <Label htmlFor="account-ban-reason">Reason (required)</Label>
                <Textarea
                  id="account-ban-reason"
                  value={banReasonDraft}
                  onChange={(event) => setBanReasonDraft(event.target.value)}
                  maxLength={1000}
                  rows={4}
                />
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setBanDialogOpen(false)}
                  disabled={accountActionBusy}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={accountActionBusy || !banReasonDraft.trim()}
                  onClick={() => void changeAccountStatus("banned", banReasonDraft)}
                >
                  Ban account
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </Section>
      </aside>
    </div>
  );
}

function Section({
  title,
  icon: Icon,
  children,
  collapsible = false,
}: {
  title: string;
  icon?: any;
  children: React.ReactNode;
  collapsible?: boolean;
}) {
  if (collapsible) {
    return (
      <details className="group border-b p-5">
        <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-semibold uppercase tracking-wider text-muted-foreground [&::-webkit-details-marker]:hidden">
          <span className="inline-flex items-center gap-2">
            {Icon && <Icon className="h-3.5 w-3.5" />} {title}
          </span>
          <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-3">{children}</div>
      </details>
    );
  }

  return (
    <section className="border-b p-5">
      <h3 className="mb-2 inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {Icon && <Icon className="h-3.5 w-3.5" />} {title}
      </h3>
      {children}
    </section>
  );
}

function Pick({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="block text-xs">
      <div className="mb-1 font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </div>
      <CustomSelect
        value={value}
        onValueChange={onChange}
        className="h-9 w-full rounded-md border bg-background px-2 capitalize"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </CustomSelect>
    </label>
  );
}

/* ---------- CoP Health ---------- */

function CopHealthTab({ members }: { members: Profile[] }) {
  const [stats, setStats] = useState<any[]>([]);
  useEffect(() => {
    (async () => {
      const since = new Date(Date.now() - 30 * 86400_000).toISOString();
      const out: any[] = [];
      for (const cop of COPS) {
        const [{ count: posts }, { count: rfcs }, { count: wgs }, { count: polls }, { data: cm }] =
          await Promise.all([
            supabase
              .from("community_posts")
              .select("id", { count: "exact", head: true })
              .eq("community_of_practice", cop.key as any)
              .gte("created_at", since),
            supabase
              .from("rfcs")
              .select("id", { count: "exact", head: true })
              .eq("cop", cop.key as any)
              .eq("status", "open" as any),
            supabase
              .from("working_groups")
              .select("id", { count: "exact", head: true })
              .eq("cop", cop.key as any)
              .eq("status", "active" as any),
            supabase
              .from("polls")
              .select("id", { count: "exact", head: true })
              .eq("cop", cop.key as any),
            supabase
              .from("cop_memberships")
              .select("member_id")
              .eq("cop", cop.key as any),
          ]);
        out.push({
          cop,
          posts: posts ?? 0,
          rfcs: rfcs ?? 0,
          wgs: wgs ?? 0,
          polls: polls ?? 0,
          members: cm?.length ?? 0,
        });
      }
      setStats(out);
    })();
  }, []);

  const champions = members.filter((m) => (m.engagement_score ?? 0) >= 100).length;
  const atRisk = members.filter(
    (m) =>
      m.membership_status === "active" &&
      m.last_active_at &&
      Date.now() - new Date(m.last_active_at).getTime() > 60 * 86400_000,
  ).length;
  const fresh = members.filter(
    (m) => Date.now() - new Date(m.joined_at).getTime() < 14 * 86400_000,
  ).length;
  return (
    <div className="flex-1 p-6 lg:p-8">
      <p className="mb-5 text-xs text-muted-foreground">
        Activity in the last 30 days. Open RFCs and active working groups are lifetime.
      </p>

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <MetricCard label="Champions (≥100 pts)" value={champions} tone="text-gold-foreground" />
        <MetricCard label="At risk (60d inactive)" value={atRisk} tone="text-orange-800" />
        <MetricCard label="New (last 14d)" value={fresh} tone="text-blue-700" />
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-[900px] w-full table-fixed text-sm">
          <colgroup>
            <col style={{ width: "32%" }} />
            <col style={{ width: "9%" }} />
            <col style={{ width: "12%" }} />
            <col style={{ width: "12%" }} />
            <col style={{ width: "17%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "10%" }} />
          </colgroup>
          <thead className="border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="p-3">CoP</th>
              <th className="p-3">Members</th>
              <th className="p-3">Posts (30d)</th>
              <th className="p-3">Open RFCs</th>
              <th className="p-3">Working groups</th>
              <th className="p-3">Polls</th>
              <th className="p-3"></th>
            </tr>
          </thead>
          <tbody>
            {stats.map((s) => (
              <tr key={s.cop.key} className="border-b transition hover:bg-muted/40">
                <td className="p-3">
                  <span className="inline-flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ background: s.cop.color }} />
                    {s.cop.name}
                  </span>
                </td>
                <td className="p-3">{s.members}</td>
                <td className="p-3">{s.posts}</td>
                <td className="p-3">{s.rfcs}</td>
                <td className="p-3">{s.wgs}</td>
                <td className="p-3">{s.polls}</td>
                <td className="p-3">
                  <a
                    href={`/cops/${s.cop.key}`}
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    Open <ArrowRight className="h-3 w-3" />
                  </a>
                </td>
              </tr>
            ))}
            {stats.length === 0 && (
              <tr>
                <td colSpan={7} className="p-10 text-center text-sm text-muted-foreground">
                  No CoPs found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------- Content moderation ---------- */

const POSTS_PAGE_SIZE = 10;

function formatCompactPostAge(createdAt: string) {
  const distance = formatDistanceToNowStrict(new Date(createdAt));
  if (distance === "less than a minute") return "<1 min ago";

  const shortDistance = distance
    .replace(/\bseconds?\b/, "sec")
    .replace(/\bminutes?\b/, "min")
    .replace(/\bhours?\b/, "h")
    .replace(/\bdays?\b/, "d")
    .replace(/\bmonths?\b/, "mo")
    .replace(/\byears?\b/, "y");
  return `${shortDistance} ago`;
}

function ContentTab({ actor, section }: { actor: string; section: "posts" | "rfcs" | "polls" }) {
  const [posts, setPosts] = useState<any[]>([]);
  const [postCount, setPostCount] = useState(0);
  const [postsPage, setPostsPage] = useState(0);
  const [postsLoading, setPostsLoading] = useState(true);
  const [postSearch, setPostSearch] = useState("");
  const [postCopFilter, setPostCopFilter] = useState<"all" | (typeof COPS)[number]["key"]>("all");
  const [postFeaturedFilter, setPostFeaturedFilter] = useState("all");
  const [rfcs, setRfcs] = useState<any[]>([]);
  const [polls, setPolls] = useState<any[]>([]);
  const [authors, setAuthors] = useState<Record<string, any>>({});
  const [editPost, setEditPost] = useState<any | null>(null);
  const [editRfc, setEditRfc] = useState<any | null>(null);
  const [postToDelete, setPostToDelete] = useState<any | null>(null);
  const [deletingPost, setDeletingPost] = useState(false);

  const load = useCallback(async () => {
    setPostsLoading(true);
    try {
      let postsQuery = supabase
        .from("community_posts")
        .select("*", { count: "exact" })
        .order("created_at", { ascending: false });
      if (postSearch.trim()) postsQuery = postsQuery.ilike("title", `%${postSearch.trim()}%`);
      if (postCopFilter !== "all") {
        postsQuery = postsQuery.eq("community_of_practice", postCopFilter);
      }
      if (postFeaturedFilter !== "all") {
        postsQuery = postsQuery.eq("is_pinned", postFeaturedFilter === "pinned");
      }

      const [postResult, rfcResult, pollResult] = await Promise.all([
        postsQuery.range(postsPage * POSTS_PAGE_SIZE, (postsPage + 1) * POSTS_PAGE_SIZE - 1),
        supabase.from("rfcs").select("*").order("created_at", { ascending: false }).limit(50),
        supabase.from("polls").select("*").order("created_at", { ascending: false }).limit(50),
      ]);
      if (postResult.error) throw new Error(postResult.error.message);
      if (rfcResult.error) throw new Error(rfcResult.error.message);
      if (pollResult.error) throw new Error(pollResult.error.message);

      const p = postResult.data ?? [];
      const r = rfcResult.data ?? [];
      const po = pollResult.data ?? [];
      setPosts(p);
      setPostCount(postResult.count ?? 0);
      setRfcs(r);
      setPolls(po);

      const ids = Array.from(
        new Set(
          [
            ...p.map((x: any) => x.author_id),
            ...r.map((x: any) => x.author_id),
            ...po.map((x: any) => x.created_by),
          ].filter(Boolean),
        ),
      );
      if (ids.length) {
        const { data: prof, error } = await supabase.rpc("admin_get_profiles", { _ids: ids });
        if (error) throw new Error(error.message);
        const map: any = {};
        (prof ?? []).forEach((x: any) => {
          map[x.id] = x;
        });
        setAuthors(map);
      } else {
        setAuthors({});
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load content.");
    } finally {
      setPostsLoading(false);
    }
  }, [postsPage, postSearch, postCopFilter, postFeaturedFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const removePost = async (p: any) => {
    if (!p) return;
    setDeletingPost(true);
    try {
      const { error } = await supabase.from("community_posts").delete().eq("id", p.id);
      if (error) throw new Error(error.message);
      await logAudit({
        actorId: actor,
        action: "note.delete",
        targetType: "profile",
        targetId: p.author_id,
        metadata: { post_id: p.id, title: p.title },
      });
      toast.success("Post deleted");
      setPostToDelete(null);

      const nextCount = Math.max(0, postCount - 1);
      setPostCount(nextCount);
      const lastPage = Math.max(0, Math.ceil(nextCount / POSTS_PAGE_SIZE) - 1);
      if (postsPage > lastPage) {
        setPostsPage(lastPage);
      } else {
        await load();
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete post.");
    } finally {
      setDeletingPost(false);
    }
  };
  const togglePin = async (p: any) => {
    await supabase.from("community_posts").update({ is_pinned: !p.is_pinned }).eq("id", p.id);
    load();
  };
  const setRfcStatus = async (r: any, status: string) => {
    const { error } = await supabase
      .from("rfcs")
      .update({ status: status as any })
      .eq("id", r.id);
    if (error) return toast.error(error.message);
    toast.success(`Marked ${status}`);
    load();
  };
  const removeRfc = async (r: any) => {
    if (!confirm(`Delete proposal "${r.title}"?`)) return;
    const { error } = await supabase.from("rfcs").delete().eq("id", r.id);
    if (error) return toast.error(error.message);
    toast.success("Deleted");
    load();
  };
  const togglePoll = async (p: any) => {
    const closed = p.closes_at && new Date(p.closes_at).getTime() < Date.now();
    await supabase
      .from("polls")
      .update({ closes_at: closed ? null : new Date().toISOString() })
      .eq("id", p.id);
    load();
  };
  const removePoll = async (p: any) => {
    if (!confirm(`Delete poll "${p.question}"?`)) return;
    const { error } = await supabase.from("polls").delete().eq("id", p.id);
    if (error) return toast.error(error.message);
    toast.success("Deleted");
    load();
  };

  const postTotalPages = Math.max(1, Math.ceil(postCount / POSTS_PAGE_SIZE));
  const firstPostNumber = postCount === 0 ? 0 : postsPage * POSTS_PAGE_SIZE + 1;
  const lastPostNumber = Math.min((postsPage + 1) * POSTS_PAGE_SIZE, postCount);

  return (
    <div className="flex-1 space-y-8 px-6 py-6 lg:px-10">
      {section === "posts" && (
        <>
          <section>
            <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
              <MessageSquare className="h-5 w-5" /> Posts ({postCount})
            </h2>
            <AdminTableFilters
              search={postSearch}
              searchPlaceholder="Search post title…"
              onSearchChange={(value) => {
                setPostSearch(value);
                setPostsPage(0);
              }}
              filters={[
                {
                  key: "cop",
                  label: "CoP",
                  value: postCopFilter,
                  options: [
                    { value: "all", label: "All CoPs" },
                    ...COPS.map((cop) => ({ value: cop.key, label: cop.name })),
                  ],
                  onChange: (value) => {
                    if (value === "all") {
                      setPostCopFilter("all");
                    } else {
                      const cop = COPS.find((option) => option.key === value);
                      if (cop) setPostCopFilter(cop.key);
                    }
                    setPostsPage(0);
                  },
                },
                {
                  key: "featured",
                  label: "pin status",
                  value: postFeaturedFilter,
                  options: [
                    { value: "all", label: "All posts" },
                    { value: "pinned", label: "Pinned" },
                    { value: "unpinned", label: "Not pinned" },
                  ],
                  onChange: (value) => {
                    setPostFeaturedFilter(value);
                    setPostsPage(0);
                  },
                },
              ]}
              onClear={() => {
                setPostSearch("");
                setPostCopFilter("all");
                setPostFeaturedFilter("all");
                setPostsPage(0);
              }}
            />
            <div>
              <TooltipProvider delayDuration={250}>
                <table className="w-full table-fixed text-sm">
                  <colgroup>
                    <col style={{ width: "32%" }} />
                    <col style={{ width: "16%" }} />
                    <col style={{ width: "18%" }} />
                    <col style={{ width: "13%" }} />
                    <col style={{ width: "11%" }} />
                    <col style={{ width: "10%" }} />
                  </colgroup>
                  <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="p-3">Title</th>
                      <th className="p-3">Author</th>
                      <th className="p-3">CoP</th>
                      <th className="p-3">Engagement</th>
                      <th className="whitespace-nowrap p-3">When</th>
                      <th className="p-3"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {posts.map((p) => (
                      <tr key={p.id} className="border-b transition hover:bg-muted/40">
                        <td className="p-3">
                          <div className="font-medium">
                            {p.is_pinned && "📌 "}
                            {p.title}
                          </div>
                          <div className="text-[11px] text-muted-foreground line-clamp-1">
                            {p.content}
                          </div>
                        </td>
                        <td className="p-3 text-xs">{authors[p.author_id]?.full_name ?? "—"}</td>
                        <td className="p-3 text-xs">
                          {COPS.find((c) => c.key === p.community_of_practice)?.name ??
                            p.community_of_practice}
                        </td>
                        <td className="p-3 text-xs">
                          ❤ {p.likes_count} · 💬 {p.comments_count}
                        </td>
                        <td className="whitespace-nowrap p-3 text-xs text-muted-foreground">
                          <time
                            dateTime={p.created_at}
                            title={format(new Date(p.created_at), "PPpp")}
                          >
                            {formatCompactPostAge(p.created_at)}
                          </time>
                        </td>
                        <td className="p-3 text-right">
                          <div className="flex justify-end gap-1">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label={p.is_pinned ? "Unpin post" : "Pin post"}
                                  onClick={() => togglePin(p)}
                                  className="rounded p-1 hover:bg-muted"
                                >
                                  <Pin className="h-3.5 w-3.5" />
                                </button>
                              </TooltipTrigger>
                              <TooltipContent>{p.is_pinned ? "Unpin" : "Pin"}</TooltipContent>
                            </Tooltip>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label="Edit post"
                                  onClick={() => setEditPost(p)}
                                  className="rounded p-1 hover:bg-muted"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                              </TooltipTrigger>
                              <TooltipContent>Edit</TooltipContent>
                            </Tooltip>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label="Delete post"
                                  onClick={() => setPostToDelete(p)}
                                  className="rounded p-1 text-destructive hover:bg-destructive/10"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </TooltipTrigger>
                              <TooltipContent>Delete</TooltipContent>
                            </Tooltip>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {postsLoading && (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-xs text-muted-foreground">
                          Loading posts…
                        </td>
                      </tr>
                    )}
                    {!postsLoading && posts.length === 0 && (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-xs text-muted-foreground">
                          No posts yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </TooltipProvider>
              <div className="flex flex-wrap items-center justify-between gap-3 border-y bg-card px-4 py-2">
                <p className="text-xs text-muted-foreground">
                  Showing {firstPostNumber}–{lastPostNumber} of {postCount}
                </p>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    Page {postsPage + 1} of {postTotalPages}
                  </span>
                  {postsPage > 0 && !postsLoading && (
                    <button
                      type="button"
                      aria-label="Previous posts page"
                      onClick={() => setPostsPage((page) => Math.max(0, page - 1))}
                      className="rounded-md border px-2.5 py-1 text-xs"
                    >
                      Previous
                    </button>
                  )}
                  {postsPage + 1 < postTotalPages && !postsLoading && (
                    <button
                      type="button"
                      aria-label="Next posts page"
                      onClick={() => setPostsPage((page) => page + 1)}
                      className="rounded-md border px-2.5 py-1 text-xs"
                    >
                      Next
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>

          <EditDialog
            open={!!editPost}
            onClose={() => setEditPost(null)}
            title="Edit post"
            record={editPost}
            fields={[
              { name: "title", label: "Title" },
              { name: "content", label: "Content", multiline: true },
            ]}
            onSave={async (vals) => {
              const { error } = await supabase
                .from("community_posts")
                .update(vals as never)
                .eq("id", editPost.id);
              if (error) throw error;
              setEditPost(null);
              load();
            }}
          />
          <AlertDialog
            open={!!postToDelete}
            onOpenChange={(open) => {
              if (!open && !deletingPost) setPostToDelete(null);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this post?</AlertDialogTitle>
                <AlertDialogDescription>
                  This will permanently delete “{postToDelete?.title}”. This action cannot be
                  undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deletingPost}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={deletingPost}
                  onClick={(event) => {
                    event.preventDefault();
                    void removePost(postToDelete);
                  }}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  {deletingPost ? "Deleting…" : "Delete post"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
      {section === "rfcs" && (
        <>
          <section>
            <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
              <Lightbulb className="h-5 w-5" /> RFC proposals ({rfcs.length})
            </h2>
            <div className="grid gap-2">
              {rfcs.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between rounded-xl border bg-card p-4 gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate">{r.title}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {authors[r.author_id]?.full_name ?? "—"} ·{" "}
                      {COPS.find((c) => c.key === r.cop)?.name ?? r.cop} ·{" "}
                      <span className="uppercase">{r.status}</span>
                    </div>
                  </div>
                  <CustomSelect
                    value={r.status}
                    onValueChange={(value) => setRfcStatus(r, value)}
                    className="h-7 rounded border bg-background px-2 text-xs"
                  >
                    <option value="open">open</option>
                    <option value="under_review">under_review</option>
                    <option value="accepted">accepted</option>
                    <option value="rejected">rejected</option>
                    <option value="archived">archived</option>
                  </CustomSelect>
                  <button onClick={() => setEditRfc(r)} className="rounded p-1 hover:bg-muted">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() => removeRfc(r)}
                    className="rounded p-1 text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  <a
                    href={`/cops/${r.cop}`}
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    Open <ArrowRight className="h-3 w-3" />
                  </a>
                </div>
              ))}
              {rfcs.length === 0 && (
                <div className="rounded-xl border bg-card p-6 text-center text-xs text-muted-foreground">
                  No proposals yet.
                </div>
              )}
            </div>
          </section>

          <EditDialog
            open={!!editRfc}
            onClose={() => setEditRfc(null)}
            title="Edit proposal"
            record={editRfc}
            fields={[
              { name: "title", label: "Title" },
              { name: "summary", label: "Summary", multiline: true },
              { name: "decision_notes", label: "Decision notes", multiline: true },
            ]}
            onSave={async (vals) => {
              const { error } = await supabase
                .from("rfcs")
                .update(vals as never)
                .eq("id", editRfc.id);
              if (error) throw error;
              setEditRfc(null);
              load();
            }}
          />
        </>
      )}
      {section === "polls" && (
        <>
          <section>
            <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
              <Vote className="h-5 w-5" /> Polls ({polls.length})
            </h2>
            <div className="grid gap-2">
              {polls.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-xl border bg-card p-4 gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate">{p.question}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {authors[p.created_by]?.full_name ?? "—"} ·{" "}
                      {COPS.find((c) => c.key === p.cop)?.name ?? p.cop} ·{" "}
                      {(p.options as any[])?.length ?? 0} options ·{" "}
                      {p.is_active ? "active" : "closed"}
                    </div>
                  </div>
                  <button
                    onClick={() => togglePoll(p)}
                    className="rounded border px-2 py-1 text-xs hover:bg-muted"
                  >
                    {p.is_active ? "Close" : "Reopen"}
                  </button>
                  <button
                    onClick={() => removePoll(p)}
                    className="rounded p-1 text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {polls.length === 0 && (
                <div className="rounded-xl border bg-card p-6 text-center text-xs text-muted-foreground">
                  No polls yet.
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

/* ---------- Programs ---------- */

function ProgramsTab({ section }: { section: "events" | "mentorship" | "resources" | "deals" }) {
  const [events, setEvents] = useState<any[]>([]);
  const [eventSearch, setEventSearch] = useState("");
  const [eventTypeFilter, setEventTypeFilter] = useState("all");
  const [eventStatusFilter, setEventStatusFilter] = useState("all");
  const [eventFeaturedFilter, setEventFeaturedFilter] = useState("all");
  const [bookings, setBookings] = useState<any[]>([]);
  const [resources, setResources] = useState<any[]>([]);
  const [resourceSearch, setResourceSearch] = useState("");
  const [resourceTypeFilter, setResourceTypeFilter] = useState("all");
  const [resourceTierFilter, setResourceTierFilter] = useState("all");
  const [resourceFeaturedFilter, setResourceFeaturedFilter] = useState("all");
  const [deals, setDeals] = useState<any[]>([]);
  const [dealSearch, setDealSearch] = useState("");
  const [dealTypeFilter, setDealTypeFilter] = useState("all");
  const [dealStatusFilter, setDealStatusFilter] = useState("all");
  const [dealTierFilter, setDealTierFilter] = useState("all");
  const [editEvent, setEditEvent] = useState<any | null>(null);
  const [editResource, setEditResource] = useState<any | null>(null);
  const [editDeal, setEditDeal] = useState<any | null>(null);
  const [createResourceOpen, setCreateResourceOpen] = useState(false);

  const load = async () => {
    const [{ data: e }, { data: b }, resourceResult, { data: d }] = await Promise.all([
      supabase.rpc("get_staff_events").limit(30),
      supabase
        .from("mentorship_bookings")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("knowledge_resources")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("deal_opportunities")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(30),
    ]);
    if (resourceResult.error) {
      toast.error(`Unable to load Knowledge Hub publications: ${resourceResult.error.message}`);
    }
    setEvents(e ?? []);
    setBookings(b ?? []);
    setResources(resourceResult.data ?? []);
    setDeals(d ?? []);
  };
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    setEditEvent(null);
    setEditResource(null);
    setEditDeal(null);
    setCreateResourceOpen(false);
  }, [section]);

  const eventTypes = Array.from(
    new Set(events.map((event) => event.event_type).filter(Boolean)),
  ).sort();
  const filteredEvents = events.filter((event) => {
    if (eventTypeFilter !== "all" && event.event_type !== eventTypeFilter) return false;
    if (eventStatusFilter !== "all" && event.status !== eventStatusFilter) return false;
    if (
      eventFeaturedFilter !== "all" &&
      event.is_featured !== (eventFeaturedFilter === "featured")
    ) {
      return false;
    }
    const needle = eventSearch.trim().toLowerCase();
    return (
      !needle ||
      [
        event.title,
        ...formatEventSchedule(event.schedule, event.start_date, event.end_date),
        event.event_type,
        event.status,
      ].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(needle),
      )
    );
  });
  const resourceTypes = Array.from(
    new Set(resources.map((resource) => resource.resource_type).filter(Boolean)),
  ).sort();
  const filteredResources = resources.filter((resource) => {
    if (resourceTypeFilter !== "all" && resource.resource_type !== resourceTypeFilter) return false;
    if (resourceTierFilter !== "all" && resource.min_tier_required !== resourceTierFilter) {
      return false;
    }
    if (
      resourceFeaturedFilter !== "all" &&
      resource.is_featured !== (resourceFeaturedFilter === "featured")
    ) {
      return false;
    }
    return resource.title.toLowerCase().includes(resourceSearch.trim().toLowerCase());
  });
  const dealTypes = Array.from(new Set(deals.map((deal) => deal.deal_type).filter(Boolean))).sort();
  const filteredDeals = deals.filter((deal) => {
    if (dealTypeFilter !== "all" && deal.deal_type !== dealTypeFilter) return false;
    if (dealStatusFilter !== "all" && deal.status !== dealStatusFilter) return false;
    if (dealTierFilter !== "all" && deal.min_tier_required !== dealTierFilter) return false;
    const needle = dealSearch.trim().toLowerCase();
    return (
      !needle ||
      [deal.title, deal.enterprise_name, deal.deal_type].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(needle),
      )
    );
  });

  const del = async (table: string, id: string, label: string) => {
    if (!confirm(`Delete ${label}?`)) return;
    const { error } = await supabase
      .from(table as any)
      .delete()
      .eq("id", id);
    if (error) return toast.error(error.message);
    toast.success("Deleted");
    load();
  };
  const toggleField = async (table: string, id: string, field: string, value: any) => {
    const { error } = await supabase
      .from(table as any)
      .update({ [field]: value })
      .eq("id", id);
    if (error) return toast.error(error.message);
    load();
  };

  return (
    <div className="flex-1 space-y-6 px-6 py-6 lg:px-10">
      {section === "events" && (
        <section>
          <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
            <Calendar className="h-5 w-5" /> Events ({filteredEvents.length})
          </h2>
          <AdminTableFilters
            search={eventSearch}
            searchPlaceholder="Search event title, location…"
            onSearchChange={setEventSearch}
            filters={[
              {
                key: "event-type",
                label: "event type",
                value: eventTypeFilter,
                options: [
                  { value: "all", label: "All event types" },
                  ...eventTypes.map((eventType) => ({
                    value: eventType,
                    label: eventType,
                  })),
                ],
                onChange: setEventTypeFilter,
              },
              {
                key: "event-status",
                label: "status",
                value: eventStatusFilter,
                options: [
                  { value: "all", label: "All statuses" },
                  { value: "draft", label: "Draft" },
                  { value: "published", label: "Published" },
                  { value: "cancelled", label: "Cancelled" },
                  { value: "completed", label: "Completed" },
                ],
                onChange: setEventStatusFilter,
              },
              {
                key: "event-featured",
                label: "featured status",
                value: eventFeaturedFilter,
                options: [
                  { value: "all", label: "All events" },
                  { value: "featured", label: "Featured" },
                  { value: "not-featured", label: "Not featured" },
                ],
                onChange: setEventFeaturedFilter,
              },
            ]}
            onClear={() => {
              setEventSearch("");
              setEventTypeFilter("all");
              setEventStatusFilter("all");
              setEventFeaturedFilter("all");
            }}
          />
          <TooltipProvider delayDuration={250}>
            <table className="w-full table-fixed text-sm">
              <colgroup>
                <col style={{ width: "30%" }} />
                <col style={{ width: "24%" }} />
                <col style={{ width: "14%" }} />
                <col style={{ width: "14%" }} />
                <col style={{ width: "8%" }} />
                <col style={{ width: "10%" }} />
              </colgroup>
              <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="p-3">Title</th>
                  <th className="p-3">Schedule</th>
                  <th className="p-3">Type</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Featured</th>
                  <th className="p-3"></th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map((event) => (
                  <tr key={event.id} className="border-b transition hover:bg-muted/40">
                    <td className="p-3 font-medium">{event.title}</td>
                    <td className="p-3 text-xs text-muted-foreground">
                      {formatEventSchedule(event.schedule, event.start_date, event.end_date).join(
                        " · ",
                      )}
                    </td>
                    <td className="p-3 text-xs">{event.event_type}</td>
                    <td className="p-3">
                      <CustomSelect
                        value={event.status}
                        onValueChange={(value) => toggleField("events", event.id, "status", value)}
                        aria-label={`Set status for ${event.title}`}
                        className="h-7 w-full rounded border bg-background px-2 text-xs"
                      >
                        <option value="draft">draft</option>
                        <option value="published">published</option>
                        <option value="cancelled">cancelled</option>
                        <option value="completed">completed</option>
                      </CustomSelect>
                    </td>
                    <td className="p-3 text-center">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label={event.is_featured ? "Unfeature event" : "Feature event"}
                            onClick={() =>
                              toggleField("events", event.id, "is_featured", !event.is_featured)
                            }
                            className="rounded p-1 hover:bg-muted"
                          >
                            <Star
                              className={`mx-auto h-3.5 w-3.5 ${event.is_featured ? "fill-gold text-gold" : ""}`}
                            />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          {event.is_featured ? "Unfeature" : "Feature"}
                        </TooltipContent>
                      </Tooltip>
                    </td>
                    <td className="p-3 text-right">
                      <div className="flex justify-end gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Edit ${event.title}`}
                              onClick={() => setEditEvent(event)}
                              className="rounded p-1 hover:bg-muted"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Edit</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Delete ${event.title}`}
                              onClick={() => del("events", event.id, event.title)}
                              className="rounded p-1 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Delete</TooltipContent>
                        </Tooltip>
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredEvents.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-xs text-muted-foreground">
                      {events.length === 0 ? "No events." : "No events match these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </TooltipProvider>
        </section>
      )}

      {section === "mentorship" && (
        <section className="rounded-xl border bg-card p-5">
          <h3 className="mb-3 font-display text-lg inline-flex items-center gap-2">
            <HeartHandshake className="h-4 w-4" /> Mentorship bookings{" "}
            <span className="text-xs text-muted-foreground">({bookings.length})</span>
          </h3>
          <div className="space-y-2">
            {bookings.map((b) => (
              <div
                key={b.id}
                className="flex items-center gap-3 border-b py-2 last:border-0 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{b.topic}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {formatDistanceToNow(new Date(b.created_at), { addSuffix: true })}
                  </div>
                </div>
                <CustomSelect
                  value={b.status}
                  onValueChange={(value) =>
                    toggleField("mentorship_bookings", b.id, "status", value)
                  }
                  className="h-7 rounded border bg-background px-2 text-xs"
                >
                  <option value="requested">requested</option>
                  <option value="confirmed">confirmed</option>
                  <option value="declined">declined</option>
                  <option value="completed">completed</option>
                  <option value="cancelled">cancelled</option>
                </CustomSelect>
                <button
                  onClick={() => del("mentorship_bookings", b.id, b.topic)}
                  className="rounded p-1 text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {bookings.length === 0 && (
              <div className="text-center text-xs text-muted-foreground py-4">No bookings.</div>
            )}
          </div>
        </section>
      )}

      {section === "resources" && (
        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-xl inline-flex items-center gap-2">
              <BookOpen className="h-5 w-5" /> Knowledge resources ({filteredResources.length})
            </h2>
            <Button size="sm" onClick={() => setCreateResourceOpen(true)}>
              <Plus aria-hidden="true" /> Add publication
            </Button>
          </div>
          <AdminTableFilters
            search={resourceSearch}
            searchPlaceholder="Search resource title…"
            onSearchChange={setResourceSearch}
            filters={[
              {
                key: "resource-type",
                label: "resource type",
                value: resourceTypeFilter,
                options: [
                  { value: "all", label: "All resource types" },
                  ...resourceTypes.map((resourceType) => ({
                    value: resourceType,
                    label: resourceType,
                  })),
                ],
                onChange: setResourceTypeFilter,
              },
              {
                key: "minimum-tier",
                label: "minimum tier",
                value: resourceTierFilter,
                options: [
                  { value: "all", label: "All minimum tiers" },
                  ...Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
                ],
                onChange: setResourceTierFilter,
              },
              {
                key: "resource-featured",
                label: "featured status",
                value: resourceFeaturedFilter,
                options: [
                  { value: "all", label: "All resources" },
                  { value: "featured", label: "Featured" },
                  { value: "not-featured", label: "Not featured" },
                ],
                onChange: setResourceFeaturedFilter,
              },
            ]}
            onClear={() => {
              setResourceSearch("");
              setResourceTypeFilter("all");
              setResourceTierFilter("all");
              setResourceFeaturedFilter("all");
            }}
          />
          <TooltipProvider delayDuration={250}>
            <table className="w-full table-fixed text-sm">
              <colgroup>
                <col style={{ width: "38%" }} />
                <col style={{ width: "15%" }} />
                <col style={{ width: "12%" }} />
                <col style={{ width: "18%" }} />
                <col style={{ width: "8%" }} />
                <col style={{ width: "9%" }} />
              </colgroup>
              <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="p-3">Title</th>
                  <th className="p-3">Type</th>
                  <th className="p-3">Downloads</th>
                  <th className="p-3">Minimum tier</th>
                  <th className="p-3">Featured</th>
                  <th className="p-3"></th>
                </tr>
              </thead>
              <tbody>
                {filteredResources.map((resource) => (
                  <tr key={resource.id} className="border-b transition hover:bg-muted/40">
                    <td className="p-3 font-medium">{resource.title}</td>
                    <td className="p-3 text-xs">{resource.resource_type}</td>
                    <td className="p-3 text-xs">{resource.downloads_count}</td>
                    <td className="p-3 text-xs">
                      {TIER_LABELS[resource.min_tier_required] ?? resource.min_tier_required}
                    </td>
                    <td className="p-3 text-center">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label={
                              resource.is_featured ? "Unfeature resource" : "Feature resource"
                            }
                            onClick={() =>
                              toggleField(
                                "knowledge_resources",
                                resource.id,
                                "is_featured",
                                !resource.is_featured,
                              )
                            }
                            className="rounded p-1 hover:bg-muted"
                          >
                            <Star
                              className={`mx-auto h-3.5 w-3.5 ${resource.is_featured ? "fill-gold text-gold" : ""}`}
                            />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          {resource.is_featured ? "Unfeature" : "Feature"}
                        </TooltipContent>
                      </Tooltip>
                    </td>
                    <td className="p-3 text-right">
                      <div className="flex justify-end gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Edit ${resource.title}`}
                              onClick={() => setEditResource(resource)}
                              className="rounded p-1 hover:bg-muted"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Edit</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Delete ${resource.title}`}
                              onClick={() =>
                                del("knowledge_resources", resource.id, resource.title)
                              }
                              className="rounded p-1 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Delete</TooltipContent>
                        </Tooltip>
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredResources.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-xs text-muted-foreground">
                      {resources.length === 0
                        ? "No resources."
                        : "No resources match these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </TooltipProvider>
        </section>
      )}

      {section === "resources" && (
        <CreatePublicationDialog
          open={createResourceOpen}
          onClose={() => setCreateResourceOpen(false)}
          onCreated={load}
        />
      )}

      {section === "deals" && (
        <section>
          <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
            <Briefcase className="h-5 w-5" /> Deal opportunities ({filteredDeals.length})
          </h2>
          <AdminTableFilters
            search={dealSearch}
            searchPlaceholder="Search deal or enterprise…"
            onSearchChange={setDealSearch}
            filters={[
              {
                key: "deal-type",
                label: "deal type",
                value: dealTypeFilter,
                options: [
                  { value: "all", label: "All deal types" },
                  ...dealTypes.map((dealType) => ({ value: dealType, label: dealType })),
                ],
                onChange: setDealTypeFilter,
              },
              {
                key: "deal-status",
                label: "status",
                value: dealStatusFilter,
                options: [
                  { value: "all", label: "All statuses" },
                  { value: "draft", label: "Draft" },
                  { value: "open", label: "Open" },
                  { value: "matched", label: "Matched" },
                  { value: "closed", label: "Closed" },
                ],
                onChange: setDealStatusFilter,
              },
              {
                key: "deal-tier",
                label: "minimum tier",
                value: dealTierFilter,
                options: [
                  { value: "all", label: "All minimum tiers" },
                  ...Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
                ],
                onChange: setDealTierFilter,
              },
            ]}
            onClear={() => {
              setDealSearch("");
              setDealTypeFilter("all");
              setDealStatusFilter("all");
              setDealTierFilter("all");
            }}
          />
          <TooltipProvider delayDuration={250}>
            <table className="w-full table-fixed text-sm">
              <colgroup>
                <col style={{ width: "30%" }} />
                <col style={{ width: "20%" }} />
                <col style={{ width: "14%" }} />
                <col style={{ width: "14%" }} />
                <col style={{ width: "14%" }} />
                <col style={{ width: "8%" }} />
              </colgroup>
              <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="p-3">Opportunity</th>
                  <th className="p-3">Enterprise</th>
                  <th className="p-3">Deal type</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Minimum tier</th>
                  <th className="p-3"></th>
                </tr>
              </thead>
              <tbody>
                {filteredDeals.map((deal) => (
                  <tr key={deal.id} className="border-b transition hover:bg-muted/40">
                    <td className="p-3 font-medium">{deal.title}</td>
                    <td className="p-3 text-xs">{deal.enterprise_name}</td>
                    <td className="p-3 text-xs">{deal.deal_type}</td>
                    <td className="p-3">
                      <CustomSelect
                        value={deal.status}
                        onValueChange={(value) =>
                          toggleField("deal_opportunities", deal.id, "status", value)
                        }
                        aria-label={`Set status for ${deal.title}`}
                        className="h-7 w-full rounded border bg-background px-2 text-xs"
                      >
                        <option value="draft">draft</option>
                        <option value="open">open</option>
                        <option value="matched">matched</option>
                        <option value="closed">closed</option>
                      </CustomSelect>
                    </td>
                    <td className="p-3 text-xs">
                      {TIER_LABELS[deal.min_tier_required] ?? deal.min_tier_required}
                    </td>
                    <td className="p-3 text-right">
                      <div className="flex justify-end gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Edit ${deal.title}`}
                              onClick={() => setEditDeal(deal)}
                              className="rounded p-1 hover:bg-muted"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Edit</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Delete ${deal.title}`}
                              onClick={() => del("deal_opportunities", deal.id, deal.title)}
                              className="rounded p-1 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>Delete</TooltipContent>
                        </Tooltip>
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredDeals.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-xs text-muted-foreground">
                      {deals.length === 0 ? "No deals." : "No deals match these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </TooltipProvider>
        </section>
      )}

      {section === "events" && (
        <EditDialog
          open={!!editEvent}
          onClose={() => setEditEvent(null)}
          title="Edit event"
          record={editEvent}
          fields={[
            { name: "title", label: "Title" },
            { name: "description", label: "Description", multiline: true },
            { name: "location", label: "Location" },
            { name: "meeting_url", label: "Meeting URL" },
          ]}
          onSave={async (vals) => {
            const { error } = await supabase
              .from("events")
              .update(vals as never)
              .eq("id", editEvent.id);
            if (error) throw error;
            setEditEvent(null);
            load();
          }}
        />
      )}
      {section === "resources" && (
        <EditPublicationDialog
          open={!!editResource}
          onClose={() => setEditResource(null)}
          record={editResource}
          onSaved={load}
        />
      )}
      {section === "deals" && (
        <EditDialog
          open={!!editDeal}
          onClose={() => setEditDeal(null)}
          title="Edit deal"
          record={editDeal}
          fields={[
            { name: "title", label: "Title" },
            { name: "enterprise_name", label: "Enterprise" },
            { name: "description", label: "Description", multiline: true },
          ]}
          onSave={async (vals) => {
            const { error } = await supabase
              .from("deal_opportunities")
              .update(vals as never)
              .eq("id", editDeal.id);
            if (error) throw error;
            setEditDeal(null);
            load();
          }}
        />
      )}
    </div>
  );
}

/* ---------- Reusable edit dialog ---------- */

function EditDialog({
  open,
  onClose,
  title,
  record,
  fields,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  record: any;
  fields: { name: string; label: string; multiline?: boolean; richText?: boolean }[];
  onSave: (vals: Record<string, any>) => Promise<void>;
}) {
  const [vals, setVals] = useState<Record<string, any>>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (record) {
      const v: Record<string, any> = {};
      fields.forEach((f) => {
        const value = record[f.name] ?? "";
        v[f.name] = f.richText ? sanitizeRichText(String(value)) : value;
      });
      setVals(v);
    }
  }, [record]);
  if (!record) return null;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {fields.map((f) => (
            <div key={f.name} className="space-y-1">
              {!f.richText && <Label>{f.label}</Label>}
              {f.richText ? (
                <RichTextEditor
                  id={`edit-${f.name}`}
                  label={f.label}
                  value={vals[f.name] ?? ""}
                  onChange={(value) => setVals({ ...vals, [f.name]: value })}
                />
              ) : f.multiline ? (
                <Textarea
                  rows={4}
                  value={vals[f.name] ?? ""}
                  onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })}
                />
              ) : (
                <Input
                  value={vals[f.name] ?? ""}
                  onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })}
                />
              )}
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave(vals);
                toast.success("Saved");
              } catch (e: any) {
                toast.error(e.message ?? "Failed");
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProgramCard({
  icon: Icon,
  title,
  count,
  href,
  children,
}: {
  icon: any;
  title: string;
  count: number;
  href: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border bg-card p-5">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-display text-lg inline-flex items-center gap-2">
          <Icon className="h-4 w-4" /> {title}{" "}
          <span className="text-xs text-muted-foreground">({count})</span>
        </h3>
        <a
          href={href}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          Open <ArrowRight className="h-3 w-3" />
        </a>
      </div>
      <ul className="text-sm">{children}</ul>
    </section>
  );
}

/* ---------- Recognition ---------- */

function RecognitionTab({ members }: { members: Profile[] }) {
  const [search, setSearch] = useState("");
  const [tierFilter, setTierFilter] = useState("all");

  const matchingMembers = members.filter((member) => {
    if (tierFilter !== "all" && member.membership_tier !== tierFilter) return false;
    const needle = search.trim().toLowerCase();
    return (
      !needle ||
      [member.full_name, member.organisation_name].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(needle),
      )
    );
  });
  const top = [...matchingMembers]
    .sort((a, b) => (b.engagement_score ?? 0) - (a.engagement_score ?? 0))
    .slice(0, 15);

  return (
    <div className="flex-1 space-y-8 p-6 lg:p-8">
      <section>
        <h2 className="mb-3 font-display text-xl inline-flex items-center gap-2">
          <Activity className="h-5 w-5" /> Engagement leaderboard
        </h2>
        <AdminTableFilters
          search={search}
          searchPlaceholder="Search member or organisation…"
          onSearchChange={setSearch}
          filters={[
            {
              key: "tier",
              label: "membership tier",
              value: tierFilter,
              options: [
                { value: "all", label: "All tiers" },
                ...Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
              ],
              onChange: setTierFilter,
            },
          ]}
          onClear={() => {
            setSearch("");
            setTierFilter("all");
          }}
        />
        <div>
          <table className="w-full table-fixed text-sm">
            <colgroup>
              <col style={{ width: "8%" }} />
              <col style={{ width: "32%" }} />
              <col style={{ width: "20%" }} />
              <col style={{ width: "12%" }} />
              <col style={{ width: "28%" }} />
            </colgroup>
            <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="p-3">#</th>
                <th className="p-3">Member</th>
                <th className="p-3">Tier</th>
                <th className="p-3">Score</th>
                <th className="p-3">Last active</th>
              </tr>
            </thead>
            <tbody>
              {top.map((m, i) => (
                <tr key={m.id} className="border-b transition hover:bg-muted/40">
                  <td className="p-3 font-display">{i + 1}</td>
                  <td className="p-3">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{m.full_name || "—"}</div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {m.organisation_name}
                      </div>
                    </div>
                  </td>
                  <td className="p-3">
                    <TierBadge tier={m.membership_tier} />
                  </td>
                  <td className="p-3 font-semibold">{m.engagement_score ?? 0}</td>
                  <td className="p-3 text-xs text-muted-foreground">
                    {m.last_active_at
                      ? formatDistanceToNow(new Date(m.last_active_at), { addSuffix: true })
                      : "—"}
                  </td>
                </tr>
              ))}
              {top.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-10 text-center text-sm text-muted-foreground">
                    No members match these filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ---------- Messaging & broadcast helpers ---------- */

function AdminSendMessage({
  recipientId,
  actorId,
  onSent,
}: {
  recipientId: string;
  actorId: string;
  onSent?: () => void;
}) {
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const content = body.trim();
    if (!content) return;
    setBusy(true);
    const { error } = await supabase.from("direct_messages").insert({
      sender_id: actorId,
      recipient_id: recipientId,
      content,
    });
    setBusy(false);
    if (error) return toast.error(error.message);
    setBody("");
    toast.success("Message sent");
    await logAudit({
      actorId,
      action: "note.create",
      targetType: "profile",
      targetId: recipientId,
      metadata: { channel: "dm", preview: content.slice(0, 80) },
    });
    onSent?.();
  };
  return (
    <div className="space-y-2">
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={3}
        placeholder="Write a direct message. The member will see it in Messages and be notified."
        className="w-full rounded-md border bg-background p-2 text-sm"
      />
      <div className="flex justify-end">
        <button
          disabled={busy || !body.trim()}
          onClick={send}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
        >
          <MessageSquare className="h-3 w-3" /> Send DM
        </button>
      </div>
    </div>
  );
}

function AdminSendNotification({
  recipientIds,
  onSent,
}: {
  recipientIds: string[];
  onSent?: () => void;
}) {
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!title.trim()) return toast.error("Title required");
    if (recipientIds.length === 0) return toast.error("No recipients");
    setBusy(true);
    const { data, error } = await supabase.rpc("admin_broadcast_notification", {
      _recipient_ids: recipientIds,
      _title: title.trim(),
      _message: message.trim(),
      _link: link.trim() || undefined,
    });
    setBusy(false);
    if (error) return toast.error(error.message);
    toast.success(
      `Notification sent to ${data ?? recipientIds.length} member${recipientIds.length === 1 ? "" : "s"}`,
    );
    setTitle("");
    setMessage("");
    setLink("");
    onSent?.();
  };
  return (
    <div className="space-y-2">
      <Input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Notification title"
        className="h-9 text-sm"
      />
      <Textarea
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        rows={3}
        placeholder="Message body (optional)"
        className="text-sm"
      />
      <Input
        value={link}
        onChange={(e) => setLink(e.target.value)}
        placeholder="Link (optional, e.g. /events or https://…)"
        className="h-9 text-sm"
      />
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-muted-foreground">
          {recipientIds.length} recipient{recipientIds.length === 1 ? "" : "s"}
        </span>
        <button
          disabled={busy || !title.trim() || recipientIds.length === 0}
          onClick={send}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
        >
          <Mail className="h-3 w-3" /> Send notification
        </button>
      </div>
    </div>
  );
}

function BroadcastButton({ recipientIds, label }: { recipientIds: string[]; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        disabled={recipientIds.length === 0}
        className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
      >
        <Mail className="h-3 w-3" /> {label}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Broadcast notification</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            This sends an in-app notification to the {recipientIds.length} member
            {recipientIds.length === 1 ? "" : "s"} currently in your filtered CRM view.
          </p>
          <AdminSendNotification recipientIds={recipientIds} onSent={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ─────────────────────────── Applications & payments ─────────────────────────── */

type AppRow = any;
type PayRow = any;
type ApplicationPaymentRow = {
  id: string;
  app: AppRow | null;
  payment: PayRow | null;
  payments: PayRow[];
  successfulAmountKobo: number;
};

function money(kobo: number) {
  return "₦" + Math.round((kobo ?? 0) / 100).toLocaleString("en-NG");
}

function ApplicationsTab({ members }: { members: Profile[] }) {
  const [apps, setApps] = useState<AppRow[]>([]);
  const [pays, setPays] = useState<PayRow[]>([]);
  const [q, setQ] = useState("");
  const [requestedTierFilter, setRequestedTierFilter] = useState("all");
  const [paymentFilter, setPaymentFilter] = useState("all");
  const [accountTierFilter, setAccountTierFilter] = useState("all");
  const [open, setOpen] = useState<AppRow | null>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    const [{ data: a }, { data: p }] = await Promise.all([
      supabase
        .from("membership_applications")
        .select("*")
        .order("created_at", { ascending: false }),
      supabase.from("membership_payments").select("*").order("created_at", { ascending: false }),
    ]);
    setApps((a ?? []) as AppRow[]);
    setPays((p ?? []) as PayRow[]);
    setLoading(false);
  };
  useEffect(() => {
    load();
  }, []);

  const payByEmail = useMemo(() => {
    const m = new Map<string, PayRow>();
    for (const p of pays) {
      const k = String(p.email ?? "").toLowerCase();
      const prev = m.get(k);
      if (!prev || (p.status === "success" && prev.status !== "success")) m.set(k, p);
    }
    return m;
  }, [pays]);

  const profileByEmail = useMemo(() => {
    const m = new Map<string, Profile>();
    for (const p of members) m.set(String(p.email ?? "").toLowerCase(), p);
    return m;
  }, [members]);

  const allRows = useMemo(() => {
    const appsByEmail = new Map<string, AppRow[]>();
    const appsByPaymentReference = new Map<string, AppRow>();
    for (const app of apps) {
      const email = String(app.email ?? "").toLowerCase();
      appsByEmail.set(email, [...(appsByEmail.get(email) ?? []), app]);
      if (app.payment_reference) appsByPaymentReference.set(app.payment_reference, app);
    }

    const paymentsByEmail = new Map<string, PayRow[]>();
    for (const payment of pays) {
      const email = String(payment.email ?? "").toLowerCase();
      const key = email || `payment-${payment.id}`;
      paymentsByEmail.set(key, [...(paymentsByEmail.get(key) ?? []), payment]);
    }

    const matchedAppIds = new Set<string>();
    const paymentRows: ApplicationPaymentRow[] = Array.from(paymentsByEmail.entries()).map(
      ([email, memberPayments]) => {
        const payment =
          memberPayments.find((candidate) => candidate.status === "success") ?? memberPayments[0];
        const app =
          memberPayments
            .map((candidate) => appsByPaymentReference.get(candidate.reference))
            .find(Boolean) ??
          appsByEmail.get(email)?.[0] ??
          null;
        if (app) matchedAppIds.add(app.id);
        return {
          id: `payment-${email}`,
          app,
          payment,
          payments: memberPayments,
          successfulAmountKobo: memberPayments
            .filter((candidate) => candidate.status === "success")
            .reduce((total, candidate) => total + (candidate.amount_kobo ?? 0), 0),
        };
      },
    );
    const applicationRows: ApplicationPaymentRow[] = apps
      .filter((app) => !matchedAppIds.has(app.id))
      .map((app) => ({
        id: `application-${app.id}`,
        app,
        payment: null,
        payments: [],
        successfulAmountKobo: 0,
      }));
    return [...paymentRows, ...applicationRows];
  }, [apps, pays]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return allRows
      .filter((row) => {
        const app = row.app;
        const payment = row.payment;
        const email = String(app?.email ?? payment?.email ?? "").toLowerCase();
        const requestedTier = app?.requested_tier ?? payment?.tier;
        if (requestedTierFilter !== "all" && requestedTier !== requestedTierFilter) return false;
        const paymentStatus = payment
          ? payment.status === "success"
            ? "paid"
            : "pending"
          : app?.payment_required
            ? "pending"
            : "not_required";
        if (paymentFilter !== "all" && paymentStatus !== paymentFilter) return false;
        const accountTier = profileByEmail.get(email)?.membership_tier ?? "no_account";
        if (accountTierFilter !== "all" && accountTier !== accountTierFilter) return false;
        return (
          !needle ||
          [
            app?.full_name,
            payment?.full_name,
            email,
            app?.organisation_name,
            app?.tier_label,
            ...row.payments.map((memberPayment) => memberPayment.reference),
          ].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(needle),
          )
        );
      })
      .sort((a, b) => {
        const aDate = a.payment?.paid_at ?? a.payment?.created_at ?? a.app?.created_at ?? "";
        const bDate = b.payment?.paid_at ?? b.payment?.created_at ?? b.app?.created_at ?? "";
        return bDate.localeCompare(aDate);
      });
  }, [allRows, q, profileByEmail, requestedTierFilter, paymentFilter, accountTierFilter]);

  const totals = useMemo(() => {
    const paid = pays.filter((p) => p.status === "success");
    const pendingEmails = new Set<string>();
    for (const app of apps) {
      const email = String(app.email ?? "").toLowerCase();
      if (app.payment_required && payByEmail.get(email)?.status !== "success") {
        pendingEmails.add(email);
      }
    }
    for (const [email, payment] of payByEmail) {
      if (payment.status !== "success") pendingEmails.add(email);
    }
    return {
      memberships: allRows.length,
      pendingPay: pendingEmails.size,
      collected: paid.reduce((s, p) => s + (p.amount_kobo ?? 0), 0),
      paidCount: paid.length,
    };
  }, [apps, pays, payByEmail, allRows]);

  return (
    <div className="flex-1 p-6 lg:p-8">
      <p className="mb-4 rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
        Membership records are retained for reference. Membership activates automatically on
        submission, and paid tiers are granted after payment verification.
      </p>
      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard label="Membership" value={loading ? "—" : totals.memberships} />
        <MetricCard
          label="Awaiting payment"
          value={loading ? "—" : totals.pendingPay}
          tone="text-gold-foreground"
        />
        <MetricCard
          label="Payments received"
          value={loading ? "—" : totals.paidCount}
          tone="text-primary"
        />
        <MetricCard
          label="Total collected"
          value={loading ? "—" : money(totals.collected)}
          tone="text-primary"
        />
      </div>
      <AdminTableFilters
        search={q}
        searchPlaceholder="Search name, email, organisation…"
        onSearchChange={setQ}
        filters={[
          {
            key: "requested-tier",
            label: "requested tier",
            value: requestedTierFilter,
            options: [
              { value: "all", label: "All requested tiers" },
              ...Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
            ],
            onChange: setRequestedTierFilter,
          },
          {
            key: "payment",
            label: "payment status",
            value: paymentFilter,
            options: [
              { value: "all", label: "All payments" },
              { value: "paid", label: "Paid" },
              { value: "pending", label: "Pending" },
              { value: "not_required", label: "Not required" },
            ],
            onChange: setPaymentFilter,
          },
          {
            key: "account-tier",
            label: "account tier",
            value: accountTierFilter,
            options: [
              { value: "all", label: "All account tiers" },
              ...Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
              { value: "no_account", label: "No account" },
            ],
            onChange: setAccountTierFilter,
          },
        ]}
        onClear={() => {
          setQ("");
          setRequestedTierFilter("all");
          setPaymentFilter("all");
          setAccountTierFilter("all");
        }}
      />

      <div>
        <table className="w-full table-fixed text-sm">
          <thead className="sticky top-[8.5rem] z-10 border-b bg-muted text-left text-[11px] uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="p-3">Applicant</th>
              <th className="p-3">Organisation</th>
              <th className="p-3">Tier</th>
              <th className="p-3">Fee</th>
              <th className="p-3">Payment</th>
              <th className="p-3">Account tier</th>
              <th className="p-3">Date</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={7} className="p-10 text-center text-muted-foreground">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={7} className="p-10 text-center text-muted-foreground">
                  No matching members or payments.
                </td>
              </tr>
            )}
            {rows.map((row) => {
              const { app, payment, successfulAmountKobo } = row;
              const email = String(app?.email ?? payment?.email ?? "");
              const prof = profileByEmail.get(email.toLowerCase());
              const paymentStatus = payment
                ? payment.status === "success"
                  ? "paid"
                  : "pending"
                : app?.payment_required
                  ? "pending"
                  : "not_required";
              return (
                <tr
                  key={row.id}
                  onClick={() => app && setOpen(app)}
                  className={`${app ? "cursor-pointer " : ""}border-b transition hover:bg-muted/40`}
                >
                  <td className="p-3">
                    <div
                      className="truncate font-medium"
                      title={app?.full_name || payment?.full_name || "—"}
                    >
                      {app?.full_name || payment?.full_name || "—"}
                    </div>
                    <div className="truncate text-xs text-muted-foreground" title={email}>
                      {email}
                    </div>
                  </td>
                  <td className="p-3">
                    <div className="truncate" title={app?.organisation_name || "—"}>
                      {app?.organisation_name || "—"}
                    </div>
                    <div
                      className="truncate text-xs text-muted-foreground"
                      title={app?.organisation_type || "—"}
                    >
                      {app?.organisation_type || "—"}
                    </div>
                  </td>
                  <td className="p-3">
                    <div
                      className="truncate"
                      title={
                        app?.tier_label ||
                        TIER_LABELS[app?.requested_tier ?? payment?.tier] ||
                        payment?.tier ||
                        "—"
                      }
                    >
                      {app?.tier_label ||
                        TIER_LABELS[app?.requested_tier ?? payment?.tier] ||
                        payment?.tier ||
                        "—"}
                    </div>
                  </td>
                  <td className="p-3">
                    {payment
                      ? money(successfulAmountKobo || payment.amount_kobo)
                      : app?.amount_naira > 0
                        ? "₦" + Number(app.amount_naira).toLocaleString("en-NG")
                        : "Free"}
                  </td>
                  <td className="p-3">
                    {paymentStatus === "not_required" ? (
                      <span className="text-xs text-muted-foreground">Not required</span>
                    ) : paymentStatus === "paid" ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-success/20 px-2 py-0.5 text-xs text-primary">
                        Paid
                      </span>
                    ) : (
                      <span className="rounded-md bg-gold/25 px-2 py-0.5 text-xs text-gold-foreground">
                        {payment?.status || "Pending"}
                      </span>
                    )}
                  </td>
                  <td className="p-3">
                    {prof ? (
                      <TierBadge tier={prof.membership_tier} />
                    ) : (
                      <span className="text-xs text-muted-foreground">No account</span>
                    )}
                  </td>
                  <td className="p-3 text-xs text-muted-foreground">
                    {(payment?.paid_at ?? payment?.created_at ?? app?.created_at)
                      ? format(
                          new Date(payment?.paid_at ?? payment?.created_at ?? app?.created_at),
                          "d MMM yyyy",
                        )
                      : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Dialog open={!!open} onOpenChange={(v) => !v && setOpen(null)}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          {open && (
            <>
              <DialogHeader>
                <DialogTitle>
                  {open.organisation_name} — {open.tier_label || TIER_LABELS[open.requested_tier]}
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-4 text-sm">
                <Detail label="Contact" value={`${open.full_name} · ${open.role_title || "—"}`} />
                <Detail label="Email" value={open.email} />
                <Detail label="Phone" value={open.phone || "—"} />
                <Detail label="Location" value={open.location || "—"} />
                <Detail label="Website" value={open.website_url || "—"} />
                <Detail label="LinkedIn" value={open.linkedin_url || "—"} />
                <Detail label="AUM / budget" value={open.aum_range || "—"} />
                <Detail label="Investment stage" value={open.investment_stage || "—"} />
                <Detail label="Capital provided" value={open.details?.capital_provided || "—"} />
                <Detail label="SDG focus" value={(open.sdg_focus ?? []).join(", ") || "—"} />
                <Detail label="Sectors" value={(open.sectors ?? []).join(", ") || "—"} />
                <Detail label="Goals" value={(open.goals ?? []).join(", ") || "—"} />
                <Detail
                  label="Can contribute"
                  value={(open.contributions ?? []).join(", ") || "—"}
                />
                <Detail label="Events" value={(open.events_interested ?? []).join(", ") || "—"} />
                <Detail label="Heard about NIEC" value={open.heard_from || "—"} />
                <Detail label="Preferred channel" value={open.comm_preference || "—"} />
                <Detail label="Statement of intent" value={open.statement || "—"} />
                <Detail
                  label="Team notified"
                  value={
                    open.emailed_at
                      ? format(new Date(open.emailed_at), "d MMM yyyy, HH:mm")
                      : "Not sent"
                  }
                />
                <div className="rounded-lg border p-3">
                  <div className="mb-2 text-xs uppercase tracking-wide text-muted-foreground">
                    Payments
                  </div>
                  {pays.filter(
                    (p) => String(p.email).toLowerCase() === String(open.email).toLowerCase(),
                  ).length === 0 && (
                    <div className="text-xs text-muted-foreground">
                      No payment attempts recorded.
                    </div>
                  )}
                  {pays
                    .filter(
                      (p) => String(p.email).toLowerCase() === String(open.email).toLowerCase(),
                    )
                    .map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center justify-between border-b py-1.5 last:border-0"
                      >
                        <span>
                          {money(p.amount_kobo)} · {TIER_LABELS[p.tier] ?? p.tier}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {p.status} ·{" "}
                          {p.created_at ? format(new Date(p.created_at), "d MMM yyyy") : ""}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
              <DialogFooter>
                <a
                  href={`mailto:${open.email}`}
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted"
                >
                  <Mail className="h-4 w-4" /> Email applicant
                </a>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="whitespace-pre-wrap">{value}</div>
    </div>
  );
}
