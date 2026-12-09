import { useMemo, useState } from "react";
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
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/custom-select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { TIER_LABELS, COPS } from "@/lib/niec";
import { supabase } from "@/integrations/supabase/client";
import type { BulkSelection } from "@/lib/use-bulk-selection";
import type { Json } from "@/integrations/supabase/types";

type BulkAction =
  | "approve"
  | "suspend"
  | "reinstate"
  | "change_tier"
  | "assign_cop"
  | "send_message"
  | "delete";
type ResultStatus = "success" | "skipped" | "failed";
type BulkResult = {
  id: string;
  status: ResultStatus;
  reason: string | null;
  old_value: Json | null;
  new_value: Json | null;
};
type BulkProfile = {
  id: string;
  full_name: string | null;
  email: string | null;
  membership_status: string;
  membership_tier: string;
  account_status: string;
};
type Role = { user_id: string; role: "member" | "admin" | "super_admin" };

type Props = {
  selection: BulkSelection;
  selectedCount: number;
  selectedProfiles: BulkProfile[];
  roles: Role[];
  actorId: string;
  isSuperAdmin: boolean;
  onClear: () => void;
  onExportSelected: () => void;
  onCompleted: () => Promise<void>;
};

const BATCH_SIZE = 500;
const TIER_CHOICES = ["observer", "anchor", "growth_partner", "contributor"] as const;
const MESSAGE_TEMPLATES = {
  custom: { subject: "", body: "" },
  membership: {
    subject: "An update about your NIEC membership",
    body: "Hello {{name}},\n\nWe have an update about your NIEC membership. Please sign in to your account to learn more.",
  },
  community: {
    subject: "What's happening in the NIEC community",
    body: "Hello {{name}},\n\nThere are new updates in the NIEC community. Sign in to explore what's new.",
  },
} as const;

function isValidEmail(email: string | null): boolean {
  return Boolean(email && /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(email));
}

function csvEscape(value: unknown): string {
  let text = value == null ? "" : String(value);
  if (/^[\t\r\n=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function UserBulkActions({
  selection,
  selectedCount,
  selectedProfiles,
  roles,
  actorId,
  isSuperAdmin,
  onClear,
  onExportSelected,
  onCompleted,
}: Props) {
  const [action, setAction] = useState<BulkAction | null>(null);
  const [confirmation, setConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [resultOperationId, setResultOperationId] = useState<string | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: selectedCount });
  const [dialogError, setDialogError] = useState("");
  const [dialogNotice, setDialogNotice] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [results, setResults] = useState<BulkResult[]>([]);
  const [resultProfiles, setResultProfiles] = useState<BulkProfile[]>([]);
  const [showResults, setShowResults] = useState(false);
  const [resultAction, setResultAction] = useState<BulkAction | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [tier, setTier] = useState<(typeof TIER_CHOICES)[number]>("observer");
  const [copSearch, setCopSearch] = useState("");
  const [selectedCops, setSelectedCops] = useState<Set<string>>(new Set(["icc"]));
  const [copMode, setCopMode] = useState<"add" | "remove">("add");
  const [channel, setChannel] = useState<"email" | "in_app" | "both">("both");
  const [template, setTemplate] = useState<keyof typeof MESSAGE_TEMPLATES>("custom");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [deletePhrase, setDeletePhrase] = useState("");

  const roleByUser = useMemo(
    () => new Map(roles.map((entry) => [entry.user_id, entry.role])),
    [roles],
  );
  const eligibleCount = useMemo(() => {
    if (action === "approve") {
      return selectedProfiles.filter((profile) => profile.membership_status === "pending").length;
    }
    if (action === "suspend") {
      return selectedProfiles.filter(
        (profile) =>
          profile.id !== actorId &&
          roleByUser.get(profile.id) !== "admin" &&
          roleByUser.get(profile.id) !== "super_admin" &&
          profile.membership_status !== "suspended",
      ).length;
    }
    if (action === "reinstate") {
      return selectedProfiles.filter(
        (profile) =>
          profile.id !== actorId &&
          roleByUser.get(profile.id) !== "admin" &&
          roleByUser.get(profile.id) !== "super_admin" &&
          profile.membership_status === "suspended",
      ).length;
    }
    if (action === "change_tier") {
      return selectedProfiles.filter((profile) => profile.membership_tier !== tier).length;
    }
    if (action === "delete") {
      return selectedProfiles.filter(
        (profile) =>
          profile.id !== actorId &&
          roleByUser.get(profile.id) !== "admin" &&
          roleByUser.get(profile.id) !== "super_admin" &&
          profile.account_status !== "deleted",
      ).length;
    }
    if (action === "send_message" && channel !== "in_app") {
      return selectedProfiles.filter((profile) => isValidEmail(profile.email)).length;
    }
    return selectedCount;
  }, [action, actorId, channel, roleByUser, selectedCount, selectedProfiles, tier]);

  const openAction = (nextAction: BulkAction) => {
    setAction(nextAction);
    setOperationId(crypto.randomUUID());
    setRetryable(false);
    setDialogError("");
    setDialogNotice("");
    setReason("");
    setNotes("");
    setDeletePhrase("");
    setCopSearch("");
    setSelectedCops(new Set(["icc"]));
    setCopMode("add");
    setTemplate("custom");
    setSubject("");
    setBody("");
    setConfirmation(false);
  };

  const applyAction = async () => {
    if (!action || busy) return;
    if (action === "suspend" && !reason.trim()) {
      setDialogError("A reason is required to suspend members.");
      return;
    }
    if (action === "delete" && deletePhrase !== "DELETE") {
      setDialogError('Type "DELETE" to confirm this action.');
      return;
    }
    if (action === "send_message" && (!subject.trim() || !body.trim())) {
      setDialogError("A subject and message body are required.");
      return;
    }
    if (action === "assign_cop" && selectedCops.size === 0) {
      setDialogError("Choose at least one CoP.");
      return;
    }

    setBusy(true);
    setDialogError("");
    setProgress({ done: 0, total: selectedCount });
    const currentOperationId = operationId ?? crypto.randomUUID();
    if (!operationId) setOperationId(currentOperationId);
    const isRetry = resultOperationId === currentOperationId;
    const collected = new Map(isRetry ? results.map((result) => [result.id, result]) : []);
    const profileSnapshot = new Map(
      isRetry
        ? [...resultProfiles, ...selectedProfiles].map((profile) => [profile.id, profile])
        : selectedProfiles.map((profile) => [profile.id, profile]),
    );
    const recordResults = (batch: BulkResult[]) => {
      batch.forEach((result) => collected.set(result.id, result));
    };
    const params: Json = {
      reason: reason.trim(),
      notes: notes.trim(),
      tier,
      cops: Array.from(selectedCops),
      cop_mode: copMode,
      channel,
      subject: subject.trim(),
      body: body.trim(),
    };
    const rpcAction = action === "change_tier" ? "change_tier" : action;
    const hasOrganisationTypeFilter =
      selection.mode === "all_matching" && selection.filters.organisation_type !== "all";

    const runBatch = async (
      userIds: string[] | null,
      afterId: string | null,
    ): Promise<BulkResult[]> => {
      const filters: Json | null =
        userIds === null && selection.mode === "all_matching"
          ? {
              search: selection.filters.search,
              stage: selection.filters.stage,
              membership_status: selection.filters.membership_status,
              tier: selection.filters.tier,
              tag: selection.filters.tag,
            }
          : null;
      const { data, error } = await supabase.rpc("admin_bulk_users", {
        _action: rpcAction,
        _operation_id: currentOperationId,
        _user_ids: userIds,
        _filters: filters,
        _excluded_ids:
          userIds === null && selection.mode === "all_matching"
            ? Array.from(selection.excluded_ids)
            : [],
        _after_id: afterId,
        _params: params,
      });
      if (error) throw new Error(error.message);
      return data ?? [];
    };

    try {
      if (selection.mode === "ids" || hasOrganisationTypeFilter) {
        const ids =
          selection.mode === "ids"
            ? Array.from(selection.ids)
            : selectedProfiles.map((profile) => profile.id);
        for (let start = 0; start < ids.length; start += BATCH_SIZE) {
          const batch = await runBatch(ids.slice(start, start + BATCH_SIZE), null);
          recordResults(batch);
          setProgress({ done: collected.size, total: selectedCount });
        }
      } else {
        let afterId: string | null = null;
        while (true) {
          const batch = await runBatch(null, afterId);
          if (batch.length === 0) break;
          recordResults(batch);
          afterId = batch[batch.length - 1].id;
          setProgress({ done: collected.size, total: selectedCount });
          if (batch.length < BATCH_SIZE) break;
        }
      }

      if (action === "send_message" && channel !== "in_app") {
        let delivered = 0;
        const totalEmails = Array.from(collected.values()).filter(
          (result) => result.status === "success",
        ).length;
        setProgress({ done: 0, total: totalEmails });
        let hasMore = true;
        while (hasMore) {
          const { data, error } = await supabase.functions.invoke<{
            has_more: boolean;
            results: Array<{ user_id: string; status: "sent" | "failed"; reason: string | null }>;
          }>("bulk-message-worker", {
            body: { operation_id: currentOperationId },
          });
          if (error)
            throw new Error(`Messages are queued, but delivery could not start: ${error.message}`);
          if (!data) throw new Error("Messages are queued, but the worker returned no status.");
          for (const delivery of data.results) {
            delivered += 1;
            if (delivery.status === "failed") {
              const result = collected.get(delivery.user_id);
              if (result) {
                collected.set(delivery.user_id, {
                  ...result,
                  status: "failed",
                  reason: delivery.reason || "Email delivery failed.",
                });
              }
            }
          }
          setProgress({ done: delivered, total: totalEmails });
          hasMore = data.has_more;
        }
      }

      const completedResults = Array.from(collected.values());
      setResults(completedResults);
      setResultProfiles(Array.from(profileSnapshot.values()));
      setResultOperationId(currentOperationId);
      setResultAction(action);
      setRetryable(false);
      setAction(null);
      setShowResults(true);
      await onCompleted();
      if (
        completedResults.length > 0 &&
        completedResults.every((result) => result.status === "success")
      ) {
        onClear();
      }
      setOperationId(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The bulk action failed.";
      setDialogError(message);
      setRetryable(true);
      setResults(Array.from(collected.values()));
      setResultProfiles(Array.from(profileSnapshot.values()));
      setResultOperationId(currentOperationId);
      setResultAction(action);
      setAction(null);
      setShowResults(true);
      await onCompleted();
    } finally {
      setBusy(false);
      setConfirmation(false);
    }
  };

  const requestApply = () => {
    if (action === "suspend" || action === "delete" || action === "send_message") {
      setConfirmation(true);
      return;
    }
    void applyAction();
  };

  const downloadFailures = () => {
    const failures = results.filter((result) => result.status !== "success");
    const profileById = new Map(resultProfiles.map((profile) => [profile.id, profile]));
    const csv = [
      ["Name", "Email", "Status", "Reason"].map(csvEscape).join(","),
      ...failures.map((result) => {
        const profile = profileById.get(result.id);
        return [
          profile?.full_name || profile?.email || "—",
          profile?.email ?? "",
          result.status,
          result.reason ?? "",
        ]
          .map(csvEscape)
          .join(",");
      }),
    ].join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `bulk-action-failures-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const counts = useMemo(
    () => ({
      succeeded: results.filter((result) => result.status === "success").length,
      skipped: results.filter((result) => result.status === "skipped").length,
      failed: results.filter((result) => result.status === "failed").length,
    }),
    [results],
  );

  const resumeQueuedDelivery = async () => {
    if (!resultOperationId || busy) return;
    setBusy(true);
    setDialogError("");
    try {
      let hasMore = true;
      let updatedResults = results;
      while (hasMore) {
        const { data, error } = await supabase.functions.invoke<{
          has_more: boolean;
          results: Array<{ user_id: string; status: "sent" | "failed"; reason: string | null }>;
        }>("bulk-message-worker", {
          body: { operation_id: resultOperationId },
        });
        if (error) throw new Error(error.message);
        if (!data) throw new Error("The message worker returned no status.");
        updatedResults = updatedResults.map((result) => {
          const delivery = data.results.find((entry) => entry.user_id === result.id);
          return delivery?.status === "failed"
            ? { ...result, status: "failed", reason: delivery.reason || "Email delivery failed." }
            : result;
        });
        setResults(updatedResults);
        hasMore = data.has_more;
      }
      await onCompleted();
      setRetryable(false);
      setOperationId(null);
      if (
        updatedResults.length > 0 &&
        updatedResults.every((result) => result.status === "success")
      ) {
        onClear();
      }
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : "Could not resume message delivery.");
    } finally {
      setBusy(false);
    }
  };
  const confirmText =
    action === "suspend"
      ? `Suspend ${eligibleCount} member${eligibleCount === 1 ? "" : "s"}? Members who are admins or already suspended will be skipped.`
      : action === "delete"
        ? `Soft-delete ${eligibleCount} user${eligibleCount === 1 ? "" : "s"}? This can be undone by restoring the account.`
        : `Queue this message for ${eligibleCount} user${eligibleCount === 1 ? "" : "s"}?`;

  const actionForm = () => {
    if (!action) return null;
    return (
      <Dialog open={action !== null} onOpenChange={(open) => !busy && !open && setAction(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {
                {
                  approve: "Approve members",
                  suspend: "Suspend members",
                  reinstate: "Reinstate members",
                  change_tier: "Change membership tier",
                  assign_cop: "Assign to a CoP",
                  send_message: "Send a message",
                  delete: "Delete users",
                }[action]
              }
            </DialogTitle>
          </DialogHeader>

          {busy ? (
            <div className="space-y-3" aria-live="polite">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-9 w-full" />
              <p className="text-sm text-muted-foreground">
                Processing {progress.done} of {progress.total} users…
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {action === "approve"
                  ? `${eligibleCount} of ${selectedCount} selected users have pending membership and can be approved.`
                  : action === "suspend"
                    ? `${eligibleCount} of ${selectedCount} selected users can be suspended. This changes membership status, not account sign-in access.`
                    : action === "reinstate"
                      ? `${eligibleCount} of ${selectedCount} selected users have suspended membership and can be reinstated.`
                      : action === "change_tier"
                        ? `${eligibleCount} of ${selectedCount} users will change tier; ${selectedCount - eligibleCount} are already on this tier.`
                        : action === "assign_cop"
                          ? `Choose a CoP and whether to add or remove the selected users. Existing memberships are skipped.`
                          : action === "send_message"
                            ? `${eligibleCount} recipient${eligibleCount === 1 ? "" : "s"} will receive the message. Users without a valid email are skipped for email or both channels.`
                            : `This will soft-delete ${eligibleCount} of ${selectedCount} selected users. Your account and admin accounts cannot be deleted.`}
              </p>

              {action === "suspend" && (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="bulk-suspend-reason">Reason (required)</Label>
                    <Input
                      id="bulk-suspend-reason"
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      disabled={retryable}
                      maxLength={500}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="bulk-suspend-notes">Notes (optional)</Label>
                    <Textarea
                      id="bulk-suspend-notes"
                      value={notes}
                      onChange={(event) => setNotes(event.target.value)}
                      disabled={retryable}
                      rows={3}
                      maxLength={2000}
                    />
                  </div>
                </div>
              )}

              {action === "change_tier" && (
                <div className="space-y-1.5">
                  <Label htmlFor="bulk-tier">New tier</Label>
                  <CustomSelect
                    id="bulk-tier"
                    value={tier}
                    onValueChange={(value) => setTier(value as (typeof TIER_CHOICES)[number])}
                    disabled={retryable}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    {TIER_CHOICES.map((choice) => (
                      <option key={choice} value={choice}>
                        {TIER_LABELS[choice]}
                      </option>
                    ))}
                  </CustomSelect>
                </div>
              )}

              {action === "assign_cop" && (
                <div className="space-y-3">
                  <Input
                    value={copSearch}
                    onChange={(event) => setCopSearch(event.target.value)}
                    disabled={retryable}
                    placeholder="Search CoPs"
                    aria-label="Search CoPs"
                  />
                  <div className="max-h-40 space-y-2 overflow-y-auto rounded-md border p-3">
                    {COPS.filter((entry) =>
                      entry.name.toLowerCase().includes(copSearch.toLowerCase()),
                    ).map((entry) => (
                      <label key={entry.key} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={selectedCops.has(entry.key)}
                          disabled={retryable}
                          onChange={(event) =>
                            setSelectedCops((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(entry.key);
                              else next.delete(entry.key);
                              return next;
                            })
                          }
                        />
                        {entry.name}
                      </label>
                    ))}
                  </div>
                  <CustomSelect
                    value={copMode}
                    onValueChange={(value) => setCopMode(value as "add" | "remove")}
                    aria-label="CoP assignment operation"
                    disabled={retryable}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="add">Add to</option>
                    <option value="remove">Remove from</option>
                  </CustomSelect>
                </div>
              )}

              {action === "send_message" && (
                <div className="space-y-3">
                  <CustomSelect
                    value={channel}
                    onValueChange={(value) => setChannel(value as typeof channel)}
                    aria-label="Message channel"
                    disabled={retryable}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="email">Email</option>
                    <option value="in_app">In-app notification</option>
                    <option value="both">Email and in-app notification</option>
                  </CustomSelect>
                  <CustomSelect
                    value={template}
                    onValueChange={(value) => {
                      const selectedTemplate = value as keyof typeof MESSAGE_TEMPLATES;
                      setTemplate(selectedTemplate);
                      setSubject(MESSAGE_TEMPLATES[selectedTemplate].subject);
                      setBody(MESSAGE_TEMPLATES[selectedTemplate].body);
                    }}
                    aria-label="Message template"
                    disabled={retryable}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="custom">Custom message</option>
                    <option value="membership">Membership update</option>
                    <option value="community">Community update</option>
                  </CustomSelect>
                  <Input
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    placeholder="Subject"
                    aria-label="Message subject"
                    disabled={retryable}
                    maxLength={200}
                  />
                  <Textarea
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    placeholder="Message"
                    aria-label="Message body"
                    disabled={retryable}
                    rows={6}
                    maxLength={10000}
                  />
                  <p className="text-xs text-muted-foreground">
                    Use {"{{name}}"} and {"{{email}}"} to personalize the message.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={testBusy || retryable}
                    onClick={async () => {
                      if (!subject.trim() || !body.trim()) {
                        setDialogError("Add a subject and body before sending a test.");
                        return;
                      }
                      setTestBusy(true);
                      setDialogError("");
                      setDialogNotice("");
                      try {
                        const { data, error } = await supabase.functions.invoke<{
                          results: Array<{ status: "sent" | "failed"; reason: string | null }>;
                        }>("bulk-message-worker", {
                          body: { action: "test", subject, body },
                        });
                        if (error) setDialogError(`Could not send test: ${error.message}`);
                        else if (data?.results.some((result) => result.status === "failed")) {
                          setDialogError(
                            data.results.find((result) => result.status === "failed")?.reason ||
                              "Test email delivery failed.",
                          );
                        } else setDialogNotice("Test email sent to your account.");
                      } catch (error) {
                        setDialogError(
                          error instanceof Error ? error.message : "Could not send test.",
                        );
                      } finally {
                        setTestBusy(false);
                      }
                    }}
                  >
                    {testBusy ? "Sending test…" : "Send a test to me"}
                  </Button>
                </div>
              )}

              {action === "delete" && (
                <div className="space-y-1.5">
                  <Label htmlFor="bulk-delete-confirm">Type DELETE to confirm</Label>
                  <Input
                    id="bulk-delete-confirm"
                    value={deletePhrase}
                    onChange={(event) => setDeletePhrase(event.target.value)}
                    disabled={retryable}
                    autoComplete="off"
                  />
                </div>
              )}

              {dialogError && (
                <p className="text-sm text-destructive" role="alert">
                  {dialogError}
                </p>
              )}
              {dialogNotice && (
                <p className="text-sm text-primary" role="status">
                  {dialogNotice}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setAction(null)}>
              Cancel
            </Button>
            {action === "send_message" && channel !== "in_app" && (
              <span className="sr-only" aria-live="polite">
                Email messages are queued for delivery.
              </span>
            )}
            <Button
              type="button"
              onClick={requestApply}
              disabled={
                busy ||
                selectedCount === 0 ||
                (action === "suspend" && !reason.trim()) ||
                (action === "delete" && deletePhrase !== "DELETE") ||
                (action === "send_message" && (!subject.trim() || !body.trim()))
              }
            >
              {busy
                ? "Processing…"
                : action === "send_message"
                  ? `Queue for ${eligibleCount}`
                  : action === "delete"
                    ? `Delete ${eligibleCount}`
                    : action === "suspend"
                      ? `Suspend ${eligibleCount}`
                      : "Apply"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  };

  return (
    <>
      {selectedCount > 0 && (
        <div className="sticky bottom-0 z-20 border-t bg-card/95 p-3 shadow-lg backdrop-blur">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="text-sm font-semibold" aria-live="polite">
                {selectedCount} selected
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={onClear}>
                Clear selection
              </Button>
            </div>
            <div className="hidden flex-wrap items-center gap-2 sm:flex">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openAction("approve")}
              >
                Approve
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openAction("suspend")}
              >
                Suspend
              </Button>
              {selectedProfiles.some((profile) => profile.membership_status === "suspended") && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => openAction("reinstate")}
                >
                  Reinstate
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openAction("change_tier")}
              >
                Change tier
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openAction("assign_cop")}
              >
                Assign to CoP
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openAction("send_message")}
              >
                Send message
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={onExportSelected}>
                Export selected
              </Button>
              <details className="relative">
                <summary className="cursor-pointer list-none rounded-md border px-3 py-2 text-sm">
                  More
                </summary>
                <div className="absolute bottom-full right-0 mb-2 min-w-48 rounded-md border bg-card p-2 shadow-lg">
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="block">
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            className="w-full"
                            disabled={!isSuperAdmin}
                            onClick={() => openAction("delete")}
                          >
                            Delete
                          </Button>
                        </span>
                      </TooltipTrigger>
                      {!isSuperAdmin && (
                        <TooltipContent>Only a super admin can delete users.</TooltipContent>
                      )}
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </details>
            </div>
            <details className="relative sm:hidden">
              <summary className="cursor-pointer list-none rounded-md border px-3 py-2 text-sm">
                Actions
              </summary>
              <div className="absolute bottom-full right-0 mb-2 grid min-w-52 gap-1 rounded-md border bg-card p-2 shadow-lg">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openAction("approve")}
                >
                  Approve
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openAction("suspend")}
                >
                  Suspend
                </Button>
                {selectedProfiles.some((profile) => profile.membership_status === "suspended") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => openAction("reinstate")}
                  >
                    Reinstate
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openAction("change_tier")}
                >
                  Change tier
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openAction("assign_cop")}
                >
                  Assign to CoP
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openAction("send_message")}
                >
                  Send message
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={onExportSelected}>
                  Export selected
                </Button>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="block">
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="w-full"
                          disabled={!isSuperAdmin}
                          onClick={() => openAction("delete")}
                        >
                          Delete
                        </Button>
                      </span>
                    </TooltipTrigger>
                    {!isSuperAdmin && (
                      <TooltipContent>Only a super admin can delete users.</TooltipContent>
                    )}
                  </Tooltip>
                </TooltipProvider>
              </div>
            </details>
          </div>
        </div>
      )}

      {actionForm()}

      <AlertDialog open={confirmation} onOpenChange={(open) => !busy && setConfirmation(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm bulk action</AlertDialogTitle>
            <AlertDialogDescription>{confirmText}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void applyAction();
              }}
            >
              {busy ? "Processing…" : "Confirm"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={showResults} onOpenChange={setShowResults}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Bulk action results</DialogTitle>
          </DialogHeader>
          <p className="text-sm">
            {counts.succeeded} succeeded, {counts.skipped} skipped, {counts.failed} failed
          </p>
          {dialogError && (
            <p className="text-sm text-destructive" role="alert">
              {dialogError}
            </p>
          )}
          {busy && <p className="text-sm text-muted-foreground">Checking queued deliveries…</p>}
          {resultAction === "send_message" && dialogError && resultOperationId && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void resumeQueuedDelivery()}
            >
              Resume queued delivery
            </Button>
          )}
          {retryable && resultAction && resultOperationId && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setDialogError("");
                setAction(resultAction);
                setOperationId(resultOperationId);
                setShowResults(false);
              }}
            >
              Retry remaining users
            </Button>
          )}
          {(counts.skipped > 0 || counts.failed > 0) && (
            <details className="rounded-md border p-3">
              <summary className="cursor-pointer text-sm font-medium">
                Skipped or failed users
              </summary>
              <ul className="mt-2 max-h-60 space-y-2 overflow-y-auto text-sm">
                {results
                  .filter((result) => result.status !== "success")
                  .map((result) => {
                    const profile = resultProfiles.find((entry) => entry.id === result.id);
                    return (
                      <li key={result.id}>
                        <span className="font-medium">
                          {profile?.full_name || profile?.email || result.id}
                        </span>
                        {" — "}
                        {result.status}: {result.reason || "No reason provided"}
                      </li>
                    );
                  })}
              </ul>
            </details>
          )}
          {(counts.skipped > 0 || counts.failed > 0) && (
            <Button type="button" variant="outline" onClick={downloadFailures}>
              Download failures as CSV
            </Button>
          )}
          <DialogFooter>
            <Button type="button" onClick={() => setShowResults(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
