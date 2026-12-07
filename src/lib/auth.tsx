import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";

export type AppRole = "member" | "admin" | "super_admin";

export interface Profile {
  id: string;
  account_status: "active" | "suspended" | "deactivated" | "banned" | "deleted";
  account_status_reason: string | null;
  account_status_updated_at: string;
  account_status_updated_by: string | null;
  account_deleted_at: string | null;
  full_name: string;
  email: string;
  crm_stage: string;
  organisation_name: string;
  organisation_type: string;
  role_title: string;
  membership_tier:
    | "observer"
    | "contributor"
    | "growth_partner"
    | "anchor"
    | "strategic_partner";
  paid_membership_tier?:
    | "observer"
    | "contributor"
    | "growth_partner"
    | "anchor"
    | "strategic_partner";
  membership_status: "pending" | "active" | "lapsed" | "suspended";
  membership_expires_at: string | null;
  membership_trial_started_at: string | null;
  membership_trial_expires_at: string | null;
  membership_trial_expired_at: string | null;
  membership_trial_tier:
    | "observer"
    | "contributor"
    | "growth_partner"
    | "anchor"
    | "strategic_partner"
    | null;
  application_data: Json;
  avatar_url: string | null;
  cover_image_url: string | null;
  phone: string | null;
  bio: string | null;
  location: string;
  sdg_focus: string[] | null;
  sectors: string[] | null;
  linkedin_url: string | null;
  website_url: string | null;
  engagement_score: number;
}

interface AuthCtx {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  roles: AppRole[];
  loading: boolean;
  isStaff: boolean;
  isSuperAdmin: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [roles, setRoles] = useState<AppRole[]>([]);
  const [loading, setLoading] = useState(true);

  const loadProfile = useCallback(async (uid: string) => {
    const [{ data: p }, { data: r }] = await Promise.all([
      supabase.rpc("get_my_profile").maybeSingle(),
      supabase.from("user_roles").select("role").eq("user_id", uid),
    ]);
    const profile = (p as Omit<Profile, "paid_membership_tier"> | null) ?? null;
    if (profile) {
      const expiryReached =
        profile.membership_expires_at !== null &&
        profile.membership_expires_at < new Date().toISOString().slice(0, 10);
      const trialExpired =
        profile.membership_trial_started_at !== null &&
        profile.membership_trial_expired_at === null &&
        profile.membership_trial_expires_at !== null &&
        profile.membership_expires_at === null &&
        profile.membership_tier === profile.membership_trial_tier &&
        new Date(profile.membership_trial_expires_at).getTime() <= Date.now();
      const isLapsed = profile.membership_status === "lapsed" || expiryReached;
      setProfile({
        ...profile,
        paid_membership_tier: isLapsed || trialExpired ? "observer" : profile.membership_tier,
        membership_tier: isLapsed || trialExpired ? "observer" : profile.membership_tier,
        membership_status: expiryReached ? "lapsed" : profile.membership_status,
      });
    } else {
      setProfile(null);
    }
    setRoles(((r ?? []) as { role: AppRole }[]).map((x) => x.role));
  }, []);


  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, s) => {
      setSession(s);
      setUser(s?.user ?? null);
      if (s?.user) {
        setTimeout(() => loadProfile(s.user.id), 0);
      } else {
        setProfile(null);
        setRoles([]);
      }
    });
    supabase.auth.getSession().then(({ data: { session: s } }) => {
      setSession(s);
      setUser(s?.user ?? null);
      if (s?.user) loadProfile(s.user.id).finally(() => setLoading(false));
      else setLoading(false);
    });
    return () => subscription.unsubscribe();
  }, [loadProfile]);

  useEffect(() => {
    const expiresAt = profile?.membership_trial_expires_at;
    if (
      !user ||
      !profile ||
      !expiresAt ||
      profile.membership_trial_expired_at ||
      profile.membership_expires_at ||
      new Date(expiresAt).getTime() <= Date.now()
    ) {
      return;
    }

    const refreshDelay = new Date(expiresAt).getTime() - Date.now() + 1000;
    const timeout = window.setTimeout(() => {
      void loadProfile(user.id);
    }, refreshDelay);
    return () => window.clearTimeout(timeout);
  }, [loadProfile, profile, user]);

  useEffect(() => {
    if (!user) return;
    const channel = supabase
      .channel(`account-lifecycle-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "account_lifecycle_refresh",
          filter: `user_id=eq.${user.id}`,
        },
        () => {
          void loadProfile(user.id);
        },
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [loadProfile, user]);

  const refresh = useCallback(async () => {
    if (user) await loadProfile(user.id);
  }, [loadProfile, user]);
  const signOut = async () => {
    await supabase.auth.signOut();
    window.location.href = "/login";
  };

  const isStaff = roles.includes("admin") || roles.includes("super_admin");
  const isSuperAdmin = roles.includes("super_admin");

  return (
    <Ctx.Provider value={{ user, session, profile, roles, loading, isStaff, isSuperAdmin, refresh, signOut }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth must be used within AuthProvider");
  return v;
}
