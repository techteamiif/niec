import { createClient } from "npm:@supabase/supabase-js@2.105.4";

type MessageRequest = {
  action?: string;
  operation_id?: string;
  subject?: string;
  body?: string;
};

type QueuedMessage = {
  id: string;
  recipient_id: string;
  email: string;
  subject: string;
  body: string;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function textResponse(body: string, status: number) {
  return new Response(body, { status, headers: corsHeaders });
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[char];
  });
}

async function deliverEmail(
  apiKey: string,
  fromEmail: string,
  email: string,
  subject: string,
  body: string,
  idempotencyKey: string,
) {
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;color:#12261f;max-width:600px;margin:0 auto;padding:24px">',
    '<div style="border-bottom:3px solid #c9a227;padding-bottom:12px">',
    '<p style="margin:0;color:#c9a227;font-size:11px;letter-spacing:1.5px;text-transform:uppercase">NIEC Connect</p>',
    `<h1 style="margin:8px 0 0;color:#0b4f3a;font-size:22px">${escapeHtml(subject)}</h1>`,
    "</div>",
    `<p style="font-size:15px;line-height:1.6;white-space:pre-wrap">${escapeHtml(body)}</p>`,
    "</div>",
  ].join("");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [email],
      subject,
      html,
      text: body,
    }),
  });
  if (!response.ok) {
    throw new Error(`Email provider rejected delivery (${response.status}).`);
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return textResponse("Method not allowed", 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const fromEmail = Deno.env.get("RESEND_FROM_EMAIL");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !resendApiKey || !fromEmail) {
    console.error("[bulk-message-worker] Required function secrets are not configured");
    return textResponse("Message worker is not configured", 503);
  }

  const authorization = request.headers.get("Authorization");
  const token = authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return textResponse("Unauthorized", 401);

  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await authClient.auth.getUser(token);
  if (userError || !userData.user) return textResponse("Unauthorized", 401);
  const { data: isStaff, error: staffError } = await authClient.rpc("is_staff", {
    _user_id: userData.user.id,
  });
  if (staffError || !isStaff) return textResponse("Forbidden", 403);

  let payload: MessageRequest;
  try {
    payload = await request.json();
  } catch {
    return textResponse("Invalid JSON payload", 400);
  }

  if (payload.action === "test") {
    const subject = payload.subject?.trim();
    const body = payload.body?.trim();
    if (!subject || !body || subject.length > 200 || body.length > 10000) {
      return textResponse("A valid subject and body are required", 400);
    }
    const { data: testOperationId, error: testQueueError } = await authClient.rpc(
      "admin_queue_message_test",
      { _subject: subject, _body: body },
    );
    if (testQueueError || !testOperationId) {
      console.error("[bulk-message-worker] Could not queue test message", testQueueError);
      return textResponse("Could not queue the test email", 400);
    }
    payload.operation_id = testOperationId;
  }

  if (
    !payload.operation_id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      payload.operation_id,
    )
  ) {
    return textResponse("A valid bulk operation id is required", 400);
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: messages, error: claimError } = await serviceClient.rpc(
    "claim_bulk_message_queue",
    {
      _operation_id: payload.operation_id,
      _actor_id: userData.user.id,
      _limit: 25,
    },
  );
  if (claimError) {
    console.error("[bulk-message-worker] Could not claim queue items", claimError);
    return textResponse("Could not claim queued messages", 500);
  }

  const results: Array<{ user_id: string; status: "sent" | "failed"; reason: string | null }> = [];
  for (const [index, message] of ((messages ?? []) as QueuedMessage[]).entries()) {
    let deliveryError: string | null = null;
    try {
      await deliverEmail(
        resendApiKey,
        fromEmail,
        message.email,
        message.subject,
        message.body,
        `bulk-message/${message.id}`,
      );
    } catch (error) {
      deliveryError = error instanceof Error ? error.message : "Email delivery failed.";
    }

    const sent = deliveryError === null;
    const { error: finishError } = await serviceClient.rpc("finish_bulk_message_queue", {
      _queue_id: message.id,
      _actor_id: userData.user.id,
      _sent: sent,
      _error: deliveryError,
    });
    if (finishError) {
      console.error("[bulk-message-worker] Could not update queue status", finishError);
      return textResponse("Could not update message delivery status", 500);
    }
    results.push({
      user_id: message.recipient_id,
      status: sent ? "sent" : "failed",
      reason: deliveryError,
    });
    if (index < (messages?.length ?? 0) - 1) {
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }

  const { count, error: countError } = await serviceClient
    .from("bulk_message_queue")
    .select("id", { count: "exact", head: true })
    .eq("operation_id", payload.operation_id)
    .eq("status", "queued");
  if (countError) {
    console.error("[bulk-message-worker] Could not check remaining messages", countError);
    return textResponse("Could not check the message queue", 500);
  }

  return jsonResponse({
    processed: results.length,
    results,
    has_more: (count ?? 0) > 0,
    test: payload.action === "test",
  });
});
