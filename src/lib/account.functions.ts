import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createClient } from "@supabase/supabase-js";

export type AccountLifecycleStatus = "active" | "suspended" | "deactivated" | "banned" | "deleted";

const SIGN_IN_BLOCKED_STATUSES: AccountLifecycleStatus[] = ["deactivated", "banned", "deleted"];

export const updateAccountLifecycle = createServerFn({ method: "POST" })
  .inputValidator(
    (input: {
      targetId: string;
      status: AccountLifecycleStatus;
      reason?: string;
    }) => {
      if (
        !input ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          input.targetId,
        )
      ) {
        throw new Error("Select a valid account.");
      }
      if (!["active", "suspended", "deactivated", "banned", "deleted"].includes(input.status)) {
        throw new Error("Select a valid account status.");
      }
      if (input.reason != null && typeof input.reason !== "string") {
        throw new Error("The reason must be text.");
      }
      const reason = input.reason?.trim() ?? "";
      if (input.status === "banned" && !reason) {
        throw new Error("A reason is required to ban an account.");
      }
      if (reason.length > 1000) throw new Error("The reason must be 1,000 characters or fewer.");
      return { ...input, reason: reason || null };
    },
  )
  .handler(async ({ data }) => {
    const authorization = getRequest().headers.get("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) throw new Error("Sign in again before managing this account.");

    const supabaseUrl = process.env["SUPABASE_URL"];
    const publishableKey = process.env["SUPABASE_PUBLISHABLE_KEY"];
    if (!supabaseUrl || !publishableKey) {
      throw new Error("Supabase is not configured for account management.");
    }

    const authClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: claimsData, error: claimsError } = await authClient.auth.getClaims(token);
    const actorId = claimsData?.claims?.sub;
    if (claimsError || !actorId) throw new Error("Your session could not be verified. Sign in again.");

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error: lifecycleError } = await supabaseAdmin.rpc("admin_set_account_lifecycle", {
      _actor_id: actorId,
      _target_id: data.targetId,
      _status: data.status,
      _reason: data.reason,
    });
    if (lifecycleError) {
      if (lifecycleError.message === "forbidden") throw new Error("Admin access required.");
      throw new Error(`Could not update the account: ${lifecycleError.message}`);
    }

    const { error: authError } = await supabaseAdmin.auth.admin.updateUserById(data.targetId, {
      ban_duration: SIGN_IN_BLOCKED_STATUSES.includes(data.status) ? "876000h" : "none",
    });
    return {
      status: data.status,
      warning: authError
        ? `Account status was saved, but sign-in access could not be updated: ${authError.message}. Retry the sign-in access sync.`
        : null,
    };
  });

export const deleteOwnAccount = createServerFn({ method: "POST" })
  .inputValidator((input: { password: string; confirmation: string }) => {
    if (!input || typeof input.password !== "string" || input.password.length === 0 || input.password.length > 1024) {
      throw new Error("Enter your current password to continue.");
    }
    if (input.confirmation !== "DELETE") {
      throw new Error('Type "DELETE" to confirm account deletion.');
    }
    return input;
  })
  .handler(async ({ data }) => {
    const authorization = getRequest().headers.get("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) throw new Error("Sign in again before deleting your account.");

    const supabaseUrl = process.env["SUPABASE_URL"];
    const publishableKey = process.env["SUPABASE_PUBLISHABLE_KEY"];
    if (!supabaseUrl || !publishableKey) {
      throw new Error("Supabase is not configured for account deletion.");
    }

    const authClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: claimsData, error: claimsError } = await authClient.auth.getClaims(token);
    const userId = claimsData?.claims?.sub;
    if (claimsError || !userId) throw new Error("Your session could not be verified. Sign in again.");

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(userId);
    if (userError || !userData.user?.email) throw new Error("Could not verify the account email.");

    const { error: passwordError } = await authClient.auth.signInWithPassword({
      email: userData.user.email,
      password: data.password,
    });
    if (passwordError) throw new Error("The current password is incorrect.");

    const avatarBucket = supabaseAdmin.storage.from("avatars");
    const avatarPaths: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const { data: files, error: listError } = await avatarBucket.list(userId, { limit: 100, offset });
      if (listError) throw new Error(`Could not prepare profile image deletion: ${listError.message}`);
      for (const file of files ?? []) {
        if (file.id) avatarPaths.push(`${userId}/${file.name}`);
      }
      if (!files || files.length < 100) break;
    }
    for (let index = 0; index < avatarPaths.length; index += 100) {
      const { error: storageError } = await avatarBucket.remove(avatarPaths.slice(index, index + 100));
      if (storageError) throw new Error(`Could not remove profile images: ${storageError.message}`);
    }

    const { error: signOutError } = await supabaseAdmin.auth.admin.signOut(token, "global");
    if (signOutError) throw new Error(`Could not revoke account sessions: ${signOutError.message}`);

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(userId, false);
    if (deleteError) throw new Error(`Could not delete the account: ${deleteError.message}`);

    return { deleted: true };
  });
