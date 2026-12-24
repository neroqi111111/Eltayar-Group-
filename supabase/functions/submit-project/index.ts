import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const allowedOrigin = Deno.env.get("SITE_ORIGIN") || "https://neroqi111111.github.io";
const corsHeaders = {
  "Access-Control-Allow-Origin": allowedOrigin,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

const json = (status: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "Method not allowed" });

  const origin = req.headers.get("origin");
  if (origin && origin !== allowedOrigin) return json(403, { success: false, error: "Origin not allowed" });

  const contentLength = Number(req.headers.get("content-length") || "0");
  if (contentLength > 12_000) return json(413, { success: false, error: "Request is too large." });

  try {
    const body = await req.json();

    // Honeypot: silently accept bots without storing data or consuming a legitimate visitor's quota.
    if (typeof body.website === "string" && body.website.trim()) {
      return json(200, { success: true, reference_code: "received" });
    }

    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return json(500, { success: false, error: "Request service is not configured." });

    // Supabase's Cloudflare edge supplies cf-connecting-ip. Never trust a client-provided
    // X-Forwarded-For value as a fallback. Fail closed if the trusted header is absent.
    const clientIp = req.headers.get("cf-connecting-ip");
    if (!clientIp) {
      console.error("rate limit unavailable: trusted client IP header missing");
      return json(503, { success: false, error: "Request protection is temporarily unavailable. Please try again shortly." });
    }

    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: limitRows, error: limitError } = await db.rpc(
      "check_submit_project_rate_limit",
      { p_client_ip: clientIp },
    );

    if (limitError || !Array.isArray(limitRows) || limitRows.length !== 1) {
      console.error("rate limit check failed", limitError?.message || "unexpected response");
      return json(503, { success: false, error: "Request protection is temporarily unavailable. Please try again shortly." });
    }

    const limit = limitRows[0];
    if (limit.allowed !== true) {
      const retryAfter = Math.max(1, Number(limit.retry_after_seconds) || 600);
      return json(429, {
        success: false,
        error: "Too many requests. Please wait a few minutes before trying again.",
        retry_after_seconds: retryAfter,
      }, { "Retry-After": String(retryAfter) });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    const contact = body.preferred_contact === "whatsapp" ? "whatsapp" : "email";
    const packageName = typeof body.package_name === "string" ? body.package_name.trim() : "";
    const details = typeof body.details === "string" ? body.details.trim() : "";

    if (name.length < 1 || name.length > 100) return json(400, { success: false, error: "Enter a name between 1 and 100 characters." });
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json(400, { success: false, error: "Enter a valid email address." });
    }
    if (phone.length > 30 || packageName.length < 1 || packageName.length > 100 ||
        details.length < 15 || details.length > 4000 || body.consent !== true) {
      return json(400, { success: false, error: "Check the required fields and privacy consent." });
    }

    const reference = "ETG-" + crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const { error } = await db.from("project_requests").insert({
      reference_code: reference,
      customer_name: name,
      email,
      phone: phone || null,
      preferred_contact: contact,
      package_name: packageName,
      project_details: details,
      launch_discount: body.launch_discount === true,
      consent: true,
      status: "new",
    });

    if (error) {
      console.error("request insert failed", error.message);
      return json(500, { success: false, error: "Could not save your request. Please try again or email us." });
    }

    // Optional notification. Request storage succeeds even if email delivery fails.
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const notifyTo = Deno.env.get("NOTIFY_EMAIL");
    if (resendKey && notifyTo) {
      try {
        const mail = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Authorization": "Bearer " + resendKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: Deno.env.get("NOTIFY_FROM") || "Eltayar Requests <onboarding@resend.dev>",
            to: [notifyTo],
            subject: `New project request ${reference}`,
            text: `Reference: ${reference}\nName: ${name}\nEmail: ${email}\nPhone: ${phone || "—"}\nPreferred contact: ${contact}\nPackage: ${packageName}\nLaunch discount requested: ${body.launch_discount === true ? "Yes" : "No"}\n\nDetails:\n${details}`,
          }),
        });
        if (!mail.ok) console.error("notification delivery failed", mail.status);
      } catch (e) {
        console.error("notification error", String(e));
      }
    }

    return json(200, { success: true, reference_code: reference });
  } catch (e) {
    console.error("bad request", String(e));
    return json(400, { success: false, error: "Invalid request payload." });
  }
});
