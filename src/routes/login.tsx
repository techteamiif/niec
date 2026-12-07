import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { useAuth, type Profile } from "@/lib/auth";
import { ShieldCheck, Eye, EyeOff } from "lucide-react";
import { PublicHeader } from "@/components/PublicHeader";
import { pathWithNext, safeReturnPath } from "@/lib/safe-navigation";

function getPostLoginPath(next: string, requiresOnboarding: boolean) {
  if (!requiresOnboarding) return next;
  return next === "/dashboard" || next === "/onboarding"
    ? "/onboarding"
    : pathWithNext("/onboarding", next);
}

function isSignInBlocked(status: Profile["account_status"]) {
  return status === "deactivated" || status === "banned" || status === "deleted";
}

function getSignInRestrictionMessage(status: Profile["account_status"]) {
  switch (status) {
    case "banned":
      return "This account has been banned and cannot sign in. Please contact NIEC support.";
    case "deactivated":
      return "This account has been deactivated and cannot sign in. Please contact NIEC support.";
    case "deleted":
      return "This account has been deleted and cannot sign in. Please contact NIEC support.";
    default:
      return "This account cannot sign in. Please contact NIEC support.";
  }
}

async function rejectRestrictedSignIn(status: Profile["account_status"]) {
  const message = getSignInRestrictionMessage(status);
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) {
    toast.error(`${message} Please sign out and try again.`);
    return;
  }
  toast.error(message);
}

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [
      { title: "Sign in — NIEC Connect | Impact Investors Foundation" },
      { name: "description", content: "Sign in to your NIEC member account to access the community feed, Communities of Practice, events, Deal Room and Knowledge Hub." },
      { property: "og:title", content: "Sign in — NIEC Connect" },
      { property: "og:description", content: "Access the Nigeria Impact Economy Community members' platform." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  validateSearch: (s: Record<string, unknown>): { next?: string } => ({
    next: safeReturnPath(s.next),
  }),
  component: LoginPage,
});

function LoginPage() {
  const { user, profile, loading, isStaff } = useAuth();
  const navigate = useNavigate();
  const next = Route.useSearch().next ?? "/dashboard";
  const navigationStarted = useRef(false);
  const [mode, setMode] = useState<"signin" | "magic">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loading || busy || !user || !profile || navigationStarted.current) return;
    navigationStarted.current = true;
    if (isSignInBlocked(profile.account_status)) {
      void rejectRestrictedSignIn(profile.account_status);
      return;
    }
    const destination = getPostLoginPath(next, !isStaff && profile.crm_stage !== "applicant");
    void navigate({ href: destination, replace: true });
  }, [loading, busy, user, profile, isStaff, navigate, next]);

  const handle = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === "signin") {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        const { data: memberProfile, error: profileError } = await supabase
          .rpc("get_my_profile")
          .maybeSingle();
        if (profileError) throw profileError;
        if (!memberProfile) throw new Error("Could not load your account status.");
        if (isSignInBlocked(memberProfile.account_status)) {
          navigationStarted.current = true;
          await rejectRestrictedSignIn(memberProfile.account_status);
          return;
        }
        const { data: roles, error: rolesError } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", data.user.id);
        if (rolesError) throw rolesError;
        navigationStarted.current = true;
        const staff = (roles ?? []).some(({ role }) => role === "admin" || role === "super_admin");
        const destination = getPostLoginPath(
          next,
          !staff && memberProfile?.crm_stage !== "applicant",
        );
        await navigate({ href: destination, replace: true });
      } else {
        const { error } = await supabase.auth.signInWithOtp({
          email,
          options: { emailRedirectTo: window.location.origin + next },
        });
        if (error) throw error;
        toast.success("Magic link sent", { description: "Check your inbox to sign in." });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Authentication failed";
      if (mode === "signin" && message.toLowerCase().includes("ban")) {
        toast.error(getSignInRestrictionMessage("banned"));
      } else {
        toast.error(message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7FBFA]">
      <PublicHeader />

      {/* <section className="bg-primary px-6 py-14 text-center text-white">
        <div className="mx-auto max-w-2xl">
          <h1 className="font-display text-3xl md:text-5xl text-gold">
            {mode === "signin" ? <>Welcome back</> : <>Magic link <span className="text-gold">sign-in</span></>}
          </h1>
        </div>
      </section> */}

      <main className="mx-auto max-w-lg space-y-6 px-6 py-10">
        <section className="rounded-2xl border bg-white p-6 shadow-sm md:p-8">
          <h2 className="font-display text-xl text-primary">Welcome back</h2>
          <p className="mt-2 text-sm text-black/75">
            Sign in to continue connecting with the NIEC community and access your member benefits.
          </p>
          <form onSubmit={handle} className="mt-5 space-y-4">
            <div>
              <label className="text-xs font-medium tracking-wider text-muted-foreground">Email Address *</label>
              <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                placeholder="name@organisation.org"
                className="mt-1.5 h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary" />
            </div>
            {mode === "signin" && (
              <div>
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium tracking-wider text-muted-foreground">Password *</label>
                  <Link
                    to="/forgot-password"
                    search={next !== "/dashboard" ? { next } : {}}
                    className="text-xs text-primary hover:underline"
                  >
                    Forgot password?
                  </Link>
                </div>
                <div className="relative mt-1.5">
                  <input
                    required
                    type={showPassword ? "text" : "password"}
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 pr-10 text-sm outline-none focus:border-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>
            )}
            <button disabled={busy} type="submit"
              className="h-11 w-full rounded-md bg-primary text-sm font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-60">
              {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Send magic link"}
            </button>
          </form>

          {/* <div className="mt-4 text-center text-sm">
            <button onClick={() => setMode(mode === "signin" ? "magic" : "signin")} className="text-muted-foreground hover:text-primary hover:underline">
              {mode === "signin" ? "Use a magic link instead" : "Use password instead"}
            </button>
          </div> */}

          <div className="mt-5 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5" /> Your account is protected
          </div>
        </section>

        <p className="text-center text-sm text-muted-foreground">
          New to NIEC?{" "}
          <Link
            to="/apply"
            search={next !== "/dashboard" ? { next } : {}}
            className="font-semibold text-primary hover:underline"
          >
            Sign up
          </Link>
        </p>
      </main>

      <footer className="mt-10 border-t py-8 text-center text-xs text-muted-foreground">
        Nigeria Impact Economy Community · Impact Investors Foundation · <a href="mailto:info@impactinvestorsfoundation.org" className="text-primary hover:underline">info@impactinvestorsfoundation.org</a>
      </footer>
    </div>
  );
}
