import { Link, Outlet, useRouterState, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  LayoutDashboard,
  MessageSquare,
  Users,
  Calendar,
  Briefcase,
  BookOpen,
  Layers,
  User,
  Bell,
  Settings,
  LogOut,
  Menu,
  X,
  Search,
  Mail,
  GraduationCap,
  CreditCard,
  ArrowLeft,
  FileText,
  Network,
  Award,
  History,
  Activity,
  ChevronDown,
  Shield,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { UserAvatar } from "@/components/Avatar";
import { PublicHeader } from "@/components/PublicHeader";
import { TierBadge } from "@/components/TierBadge";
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
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import { NiecLogo } from "@/components/brand/NiecLogo";
import { toast } from "sonner";
import { pathWithNext, safeInternalPath } from "@/lib/safe-navigation";

type NavItem = {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  badge?: boolean;
  comingSoon?: boolean;
};
const ADMIN_NAV = [
  { tab: "overview", label: "Overview", icon: LayoutDashboard },
  { tab: "crm", label: "Users", icon: Users },
  { tab: "applications", label: "Membership", icon: FileText },
  { tab: "cops", label: "CoP Health", icon: Layers },
  { tab: "content", label: "Content", icon: MessageSquare },
  { tab: "programs", label: "Programs", icon: Calendar },
  { tab: "recognition", label: "Recognition", icon: Award },
  { tab: "audit", label: "Audit log", icon: History },
  // { tab: "analytics", label: "Analytics", icon: Activity },
] as const;
const STANDALONE_PROGRAMS = [
  { section: "mentorship", label: "Mentorship bookings", icon: GraduationCap },
  { section: "resources", label: "Knowledge resources", icon: BookOpen },
  { section: "deals", label: "Deal opportunities", icon: Briefcase },
] as const;
const NAV: NavItem[] = [
  { to: "/dashboard", label: "Home", icon: LayoutDashboard },
  { to: "/community", label: "Feeds", icon: MessageSquare },
  { to: "/members", label: "Members", icon: Users },
  { to: "/messages", label: "Messages", icon: Mail, comingSoon: true },
  { to: "/member/events", label: "Events", icon: Calendar },
  { to: "/deal-room", label: "Deal Room", icon: Briefcase, comingSoon: true },
  { to: "/knowledge", label: "Knowledge Hub", icon: BookOpen },
  { to: "/cops", label: "CoPs", icon: Layers },
  { to: "/mentorship", label: "Mentorship", icon: GraduationCap, comingSoon: true },
  { to: "/profile", label: "My Profile", icon: User },
  { to: "/upgrade", label: "Membership", icon: CreditCard },
  { to: "/payments", label: "Payment History", icon: CreditCard },
  { to: "/notifications", label: "Notifications", icon: Bell, badge: true },
] as const;

export function AppShell() {
  const { user, profile, isStaff, signOut, loading } = useAuth();
  const navigate = useNavigate();
  const path = useRouterState({ select: (r) => r.location.pathname });
  const currentPath = useRouterState({
    select: (r) => `${r.location.pathname}${r.location.searchStr}`,
  });
  const adminSearch = new URLSearchParams(currentPath.split("?")[1] ?? "");
  const adminTab = adminSearch.get("tab") ?? "crm";
  const adminContentSection = adminSearch.get("contentSection") ?? "posts";
  const adminProgramSection = adminSearch.get("programSection") ?? "events";
  const [contentOpen, setContentOpen] = useState(false);
  const [programsOpen, setProgramsOpen] = useState(false);
  const returnPath = safeInternalPath(currentPath);
  const isPublicKnowledgeResource = /^\/knowledge\/[^/]+$/.test(path);
  const isPublicEvent = /^\/event\/[^/]+$/.test(path);
  const isPublicContentDetail = isPublicKnowledgeResource || isPublicEvent;
  const isPublicCatalogPage = path === "/resources" || path === "/events";
  const isPublicSignupPage = path === "/apply";
  const isPublicPage = isPublicContentDetail || isPublicCatalogPage || isPublicSignupPage;
  const isAdminPortal = isStaff && path.startsWith("/admin");
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    setContentOpen(adminTab === "content");
  }, [adminTab]);

  useEffect(() => {
    setProgramsOpen(adminTab === "programs" && adminProgramSection === "events");
  }, [adminTab, adminProgramSection]);

  useEffect(() => {
    if (!loading && !user && !isPublicPage) {
      navigate({
        to: "/login",
        search: returnPath ? { next: returnPath } : {},
        replace: true,
      });
    }
  }, [loading, user, navigate, isPublicPage, returnPath]);

  useEffect(() => {
    if (
      !loading &&
      user &&
      profile &&
      !isStaff &&
      profile.account_status === "active" &&
      profile.crm_stage !== "applicant" &&
      path !== "/onboarding" &&
      !isPublicPage
    ) {
      const onboardingNext = currentPath === "/dashboard" ? undefined : returnPath;
      navigate({ href: pathWithNext("/onboarding", onboardingNext), replace: true });
    }
  }, [loading, user, profile, isStaff, navigate, path, currentPath, returnPath, isPublicPage]);

  useEffect(() => {
    if (!user) return;
    const load = async () => {
      const { count } = await supabase
        .from("notifications")
        .select("*", { count: "exact", head: true })
        .eq("recipient_id", user.id)
        .eq("is_read", false);
      setUnread(count ?? 0);
    };
    load();
    const ch = supabase
      .channel("notif-" + user.id)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "notifications",
          filter: `recipient_id=eq.${user.id}`,
        },
        load,
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [user]);

  if (isPublicPage && (!user || (!isStaff && profile?.membership_status === "pending"))) {
    return (
      <div className="min-h-screen bg-background">
        <PublicHeader />
        <Outlet />
      </div>
    );
  }

  if (
    loading ||
    !user ||
    !profile ||
    (!isStaff &&
      profile.account_status === "active" &&
      profile.crm_stage !== "applicant" &&
      !isPublicPage)
  ) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted-foreground">
        Loading…
      </div>
    );
  }

  if (profile.account_status !== "active" && !isPublicPage) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <section className="w-full max-w-lg rounded-2xl border bg-card p-8 text-center shadow-sm">
          <Shield className="mx-auto mb-4 h-10 w-10 text-muted-foreground" />
          <h1 className="font-display text-2xl">Account access restricted</h1>
          <p className="mt-3 text-sm text-muted-foreground">
            Your account is currently {profile.account_status}.
            {profile.account_status_reason
              ? ` ${profile.account_status_reason}`
              : " Contact NIEC support if you think this is a mistake."}
          </p>
          <button
            type="button"
            onClick={() => void signOut()}
            className="mt-6 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground"
          >
            Sign out
          </button>
        </section>
      </main>
    );
  }

  const Sidebar = (
    <aside className="flex h-full w-64 flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex shrink-0 items-center justify-between border-b border-sidebar-border px-4 py-4">
        {isAdminPortal ? (
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                navigate({ to: "/dashboard" });
              }}
              aria-label="Back to main sidebar"
              title="Back to main sidebar"
              className="rounded-md p-1.5 hover:bg-white/10"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <span className="truncate text-sm font-semibold">Admin portal</span>
          </div>
        ) : (
          <Link to="/dashboard" className="flex items-center">
            <NiecLogo variant="horizontal" theme="dark" size={48} withTagline />
          </Link>
        )}
        <button className="lg:hidden" onClick={() => setOpen(false)}>
          <X className="h-5 w-5" />
        </button>
      </div>

      <nav className="sidebar-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4">
        {isAdminPortal ? (
          ADMIN_NAV.map(({ tab, label, icon: Icon }) =>
            tab === "content" ? (
              <div key={tab}>
                <button
                  type="button"
                  aria-expanded={contentOpen}
                  aria-controls="admin-content-navigation"
                  onClick={() => setContentOpen((isOpen) => !isOpen)}
                  className={cn(
                    "my-0.5 flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition",
                    adminTab === tab
                      ? "bg-sidebar-accent/15 text-white"
                      : "text-sidebar-foreground/80 hover:bg-white/5 hover:text-white",
                  )}
                >
                  <Icon className="h-4 w-4" />
                  <span className="flex-1 text-left">{label}</span>
                  <ChevronDown
                    className={cn("h-4 w-4 transition-transform", contentOpen && "rotate-180")}
                  />
                </button>
                {contentOpen && (
                  <div
                    id="admin-content-navigation"
                    className="ml-5 border-l border-sidebar-border pl-3"
                  >
                    {(
                      [
                        { section: "posts", label: "Posts" },
                        { section: "rfcs", label: "RFC proposals" },
                        { section: "polls", label: "Polls" },
                      ] as const
                    ).map(({ section, label: sectionLabel }) => (
                      <Link
                        key={section}
                        to="/admin"
                        search={{ tab: "content", contentSection: section }}
                        onClick={() => setOpen(false)}
                        className={cn(
                          "my-0.5 flex items-center rounded-md px-3 py-2 text-sm transition",
                          adminTab === "content" && adminContentSection === section
                            ? "text-white"
                            : "text-sidebar-foreground/70 hover:bg-white/5 hover:text-white",
                        )}
                      >
                        {sectionLabel}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            ) : tab === "programs" ? (
              <div key={tab}>
                <button
                  type="button"
                  aria-expanded={programsOpen}
                  aria-controls="admin-programs-navigation"
                  onClick={() => setProgramsOpen((isOpen) => !isOpen)}
                  className={cn(
                    "my-0.5 flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition",
                    adminTab === tab && adminProgramSection === "events"
                      ? "bg-sidebar-accent/15 text-white"
                      : "text-sidebar-foreground/80 hover:bg-white/5 hover:text-white",
                  )}
                >
                  <Icon className="h-4 w-4" />
                  <span className="flex-1 text-left">{label}</span>
                  <ChevronDown
                    className={cn("h-4 w-4 transition-transform", programsOpen && "rotate-180")}
                  />
                </button>
                {programsOpen && (
                  <div
                    id="admin-programs-navigation"
                    className="ml-5 border-l border-sidebar-border pl-3"
                  >
                    {([{ section: "events", label: "Events" }] as const).map(
                      ({ section, label: sectionLabel }) => (
                        <Link
                          key={section}
                          to="/admin"
                          search={{ tab: "programs", programSection: section }}
                          onClick={() => setOpen(false)}
                          className={cn(
                            "my-0.5 flex items-center rounded-md px-3 py-2 text-sm transition",
                            adminTab === "programs" && adminProgramSection === section
                              ? "text-white"
                              : "text-sidebar-foreground/70 hover:bg-white/5 hover:text-white",
                          )}
                        >
                          {sectionLabel}
                        </Link>
                      ),
                    )}
                  </div>
                )}
                {STANDALONE_PROGRAMS.map(({ section, label: sectionLabel, icon: SectionIcon }) => (
                  <Link
                    key={section}
                    to="/admin"
                    search={{ tab: "programs", programSection: section }}
                    onClick={() => setOpen(false)}
                    className={cn(
                      "my-0.5 flex items-center gap-3 rounded-md px-3 py-2 text-sm transition",
                      adminTab === "programs" && adminProgramSection === section
                        ? "bg-sidebar-accent/15 text-white"
                        : "text-sidebar-foreground/80 hover:bg-white/5 hover:text-white",
                    )}
                  >
                    <SectionIcon className="h-4 w-4" />
                    <span className="flex-1">{sectionLabel}</span>
                  </Link>
                ))}
              </div>
            ) : (
              <Link
                key={tab}
                to="/admin"
                search={{ tab }}
                onClick={() => setOpen(false)}
                className={cn(
                  "my-0.5 flex items-center gap-3 rounded-md px-3 py-2 text-sm transition",
                  adminTab === tab
                    ? "bg-sidebar-accent/15 text-white"
                    : "text-sidebar-foreground/80 hover:bg-white/5 hover:text-white",
                )}
              >
                <Icon className="h-4 w-4" />
                <span className="flex-1">{label}</span>
              </Link>
            ),
          )
        ) : (
          <>
            {NAV.map(({ to, label, icon: Icon, badge, comingSoon }) => {
              const active = path === to || path.startsWith(to + "/");
              const itemContent = (
                <>
                  <Icon className="h-4 w-4" />
                  <span className="flex-1">{label}</span>
                  {comingSoon && (
                    <span className="rounded-full bg-sidebar-accent/20 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-sidebar-accent">
                      Coming Soon
                    </span>
                  )}
                  {badge && unread > 0 && (
                    <span className="rounded-full bg-destructive px-1.5 text-[10px] font-bold text-destructive-foreground">
                      {unread > 9 ? "9+" : unread}
                    </span>
                  )}
                </>
              );

              if (comingSoon) {
                return (
                  <button
                    key={to}
                    type="button"
                    onClick={() =>
                      toast.info(
                        to === "/messages"
                          ? "Message is not available at the moment"
                          : `${label} is not available at the moment`,
                      )
                    }
                    aria-disabled="true"
                    className="my-0.5 flex cursor-not-allowed items-center gap-3 rounded-md px-3 py-2 text-sm text-sidebar-foreground/60"
                  >
                    {itemContent}
                  </button>
                );
              }

              return (
                <Link
                  key={to}
                  to={to}
                  onClick={() => setOpen(false)}
                  className={cn(
                    "group relative my-0.5 flex items-center gap-3 rounded-md px-3 py-2 text-sm transition",
                    active
                      ? "bg-sidebar-accent/15 text-white"
                      : "text-sidebar-foreground/80 hover:bg-white/5 hover:text-white",
                  )}
                >
                  {itemContent}
                </Link>
              );
            })}
            {isStaff && (
              <Link
                to="/admin"
                search={{ tab: "overview" }}
                onClick={() => setOpen(false)}
                className="mt-3 flex items-center gap-3 rounded-md border border-sidebar-border/60 bg-sidebar-accent/15 px-3 py-2 text-sm text-white"
              >
                <Settings className="h-4 w-4" />
                <span className="flex-1">Admin Panel</span>
              </Link>
            )}
          </>
        )}
      </nav>

      <div className="shrink-0 border-t border-sidebar-border p-3">
        <div className="flex items-center gap-3 rounded-md px-2 py-2">
          <UserAvatar
            name={profile.full_name || profile.email}
            src={profile.avatar_url}
            size={36}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-white">
              {profile.full_name || "Member"}
            </div>
            <div className="mt-0.5">
              <TierBadge
                tier={profile.membership_tier}
                className={
                  ["growth_partner", "anchor"].includes(profile.membership_tier ?? "")
                    ? "text-white"
                    : undefined
                }
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() => setConfirmLogout(true)}
            title="Sign out"
            className="rounded p-1.5 text-sidebar-muted hover:bg-white/10 hover:text-white"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  );

  return (
    <div className="flex min-h-screen bg-background lg:h-dvh lg:min-h-0 lg:overflow-hidden">
      <AlertDialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Log out?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to log out of your account?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void signOut()}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              Log out
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="hidden lg:block lg:h-dvh lg:shrink-0">{Sidebar}</div>
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 cursor-pointer bg-black/50"
            onClick={() => setOpen(false)}
          />
          <div className="absolute inset-y-0 left-0">{Sidebar}</div>
        </div>
      )}

      <main className="flex min-w-0 flex-1 flex-col lg:h-dvh lg:min-h-0 lg:overflow-y-auto">
        <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b bg-card/80 px-6 backdrop-blur lg:px-10">
          <button className="lg:hidden" onClick={() => setOpen(true)}>
            <Menu className="h-5 w-5" />
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const q = String(fd.get("q") || "").trim();
              navigate({ to: "/members", search: q ? { q } : {} });
            }}
            className="relative hidden flex-1 max-w-md md:block"
          >
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              name="q"
              placeholder="Search members…"
              className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm outline-none focus:border-primary"
            />
          </form>
          <div className="ml-auto flex items-center gap-3 text-sm text-muted-foreground">
            {/* <span className="hidden md:inline">{profile.organisation_name || "—"}</span> */}
            <Link
              to="/notifications"
              aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
              title="Notifications"
              className={cn(
                "relative rounded-md p-2 transition hover:bg-muted",
                path.startsWith("/notifications")
                  ? "text-primary"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Bell className="h-5 w-5" />
              {unread > 0 && (
                <span className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-destructive px-1 text-center text-[10px] leading-4 text-destructive-foreground">
                  {unread > 9 ? "9+" : unread}
                </span>
              )}
            </Link>
          </div>
        </header>
        <div className="flex-1">
          {profile.membership_status === "pending" && !isPublicPage ? (
            <div className="p-6 lg:p-10">
              <div className="mx-auto max-w-2xl rounded-2xl border bg-card p-8 text-center shadow-sm">
                <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-gold/20 text-gold-foreground">
                  ⏳
                </div>
                <h1 className="font-display text-2xl">Complete your onboarding</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  Finish your onboarding to activate your account and access features available to
                  your membership tier.
                </p>
                <button
                  onClick={signOut}
                  className="mt-6 inline-flex items-center gap-2 rounded-md border px-4 py-2 text-sm hover:bg-muted"
                >
                  <LogOut className="h-4 w-4" /> Sign out
                </button>
              </div>
            </div>
          ) : (
            <Outlet />
          )}
        </div>
      </main>
    </div>
  );
}
