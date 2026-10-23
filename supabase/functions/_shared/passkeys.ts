import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from "npm:@simplewebauthn/server@13.3.0";
import { z } from "npm:zod@3";

const allowedOrigins = new Set([
  "https://opix-io.lovable.app",
  "https://id-preview--10403c39-25db-4f50-9ed3-aec7a65aab5f.lovable.app",
  "http://localhost:8080",
]);
const bodySchema = z.object({
  challenge_id: z.string().uuid().optional(),
  response: z.record(z.unknown()).optional(),
  device_label: z.string().trim().min(1).max(80).optional(),
  backup_code: z.string().trim().min(1).max(64).optional(),
  action: z.enum(["codes", "remove"]).optional(),
  id: z.string().uuid().optional(),
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
async function hash(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

export function passkeyHandler(kind: "register-options" | "register-verify" | "auth-options" | "auth-verify" | "manage") {
  return async (req: Request) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    try {
      const origin = req.headers.get("origin") ?? "";
      if (!allowedOrigins.has(origin)) return json({ error: "This domain is not enabled for Opix passkeys." }, 403);
      const rpID = new URL(origin).hostname;
      const authorization = req.headers.get("authorization");
      if (!authorization?.startsWith("Bearer ")) return json({ error: "Sign in first." }, 401);
      const url = Deno.env.get("SUPABASE_URL");
      const anon = Deno.env.get("SUPABASE_ANON_KEY");
      const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!url || !anon || !service) throw new Error("Authentication configuration unavailable.");
      const token = authorization.slice(7);
      const client = createClient(url, anon);
      const { data: claims, error: authError } = await client.auth.getClaims(token);
      if (authError || !claims?.claims?.sub || claims.claims.role !== "authenticated") return json({ error: "Sign in again." }, 401);
      const userID = claims.claims.sub;
      const db = createClient(url, service, { auth: { persistSession: false } });
      const parsed = bodySchema.safeParse(await req.json().catch(() => null));
      if (!parsed.success) return json({ error: "Invalid passkey request." }, 400);
      const body = parsed.data;
      const { data: credentials, error: readError } = await db.from("passkeys").select("*").eq("user_id", userID);
      if (readError) throw readError;
      const all = credentials ?? [];
      const local = all.filter(c => c.rp_id === rpID);
      const proofType = `verified:${await hash(token)}:${rpID}`;
      const hasProof = async () => {
        const { data, error } = await db.from("passkey_challenges").select("id").eq("user_id", userID).eq("type", proofType).gt("expires_at", new Date().toISOString()).limit(1);
        if (error) throw error;
        return Boolean(data?.length);
      };
      const saveProof = async () => {
        const { error } = await db.from("passkey_challenges").insert({ user_id: userID, type: proofType, challenge: crypto.randomUUID(), expires_at: new Date(Date.now() + 10 * 60_000).toISOString() });
        if (error) throw error;
      };
      const codes = async () => {
        const values = Array.from({ length: 8 }, () => {
          const bytes = crypto.getRandomValues(new Uint8Array(12));
          return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("").match(/.{1,6}/g)?.join("-") ?? "";
        });
        const rows = await Promise.all(values.map(async code => ({ user_id: userID, code_hash: await hash(code.replace(/-/g, "")) })));
        const { error: removeError } = await db.from("passkey_backup_codes").delete().eq("user_id", userID);
        if (removeError) throw removeError;
        const { error } = await db.from("passkey_backup_codes").insert(rows);
        if (error) throw error;
        return values;
      };

      if (kind === "manage") {
        if (!await hasProof()) return json({ error: "Confirm with your device or a backup code first.", needs_verification: true }, 403);
        if (body.action === "codes") return json({ backup_codes: await codes() });
        if (body.action === "remove" && body.id) {
          const { error } = await db.from("passkeys").delete().eq("user_id", userID).eq("id", body.id);
          if (error) throw error;
          return json({ removed: true });
        }
        return json({ error: "Choose a valid action." }, 400);
      }

      if (kind === "register-options" || kind === "auth-options") {
        if (kind === "auth-options" && !all.length) return json({ required: false });
        if (kind === "register-options" && all.length && !await hasProof()) return json({ error: "Confirm an existing passkey or backup code before adding another device.", needs_verification: true }, 403);
        const options = kind === "register-options"
          ? await generateRegistrationOptions({ rpName: "Opix", rpID, userID: new TextEncoder().encode(userID), userName: String(claims.claims.email ?? userID), attestationType: "none", excludeCredentials: local.map(c => ({ id: c.credential_id, transports: c.transports })), authenticatorSelection: { residentKey: "preferred", userVerification: "required" } })
          : await generateAuthenticationOptions({ rpID, userVerification: "required", allowCredentials: local.map(c => ({ id: c.credential_id, transports: c.transports })) });
        const { data: challenge, error } = await db.from("passkey_challenges").insert({ user_id: userID, type: `${kind}:${rpID}:${await hash(token)}`, challenge: options.challenge }).select("id").single();
        if (error) throw error;
        return json({ required: kind === "auth-options", available_here: local.length > 0, options, challenge_id: challenge.id });
      }

      if (kind === "auth-verify" && body.backup_code) {
        const normalized = body.backup_code.toLowerCase().replace(/[\s-]/g, "");
        if (!/^[a-f0-9]{24}$/.test(normalized)) return json({ error: "Invalid or already used backup code." }, 400);
        const { data, error } = await db.from("passkey_backup_codes").update({ used_at: new Date().toISOString() }).eq("user_id", userID).eq("code_hash", await hash(normalized)).is("used_at", null).select("id");
        if (error) throw error;
        if (data?.length !== 1) return json({ error: "Invalid or already used backup code." }, 400);
        await saveProof();
        return json({ verified: true });
      }
      if (!body.challenge_id || !body.response) return json({ error: "Missing device response." }, 400);
      const optionsKind = kind === "register-verify" ? "register-options" : "auth-options";
      const { data: challenges, error: challengeError } = await db.from("passkey_challenges").delete().eq("id", body.challenge_id).eq("user_id", userID).eq("type", `${optionsKind}:${rpID}:${await hash(token)}`).gt("expires_at", new Date().toISOString()).select("challenge");
      if (challengeError) throw challengeError;
      if (challenges?.length !== 1) return json({ error: "Device request expired or was already used. Try again." }, 400);
      const expectedChallenge = challenges[0].challenge;
      if (kind === "register-verify") {
        if (all.length && !await hasProof()) return json({ error: "Confirm an existing device first." }, 403);
        const result = await verifyRegistrationResponse({ response: body.response as never, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
        if (!result.verified || !result.registrationInfo) return json({ error: "Device verification failed." }, 400);
        const credential = result.registrationInfo.credential;
        const { error } = await db.from("passkeys").insert({ user_id: userID, credential_id: credential.id, public_key: encode(credential.publicKey), counter: credential.counter, transports: credential.transports ?? [], device_label: body.device_label ?? "Device", rp_id: rpID });
        if (error) throw error;
        await saveProof();
        return json({ verified: true, backup_codes: all.length ? undefined : await codes() });
      }
      const credential = local.find(c => c.credential_id === body.response?.id);
      if (!credential) return json({ error: "This passkey does not belong to your account on this domain." }, 400);
      const result = await verifyAuthenticationResponse({ response: body.response as never, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true, credential: { id: credential.credential_id, publicKey: decode(credential.public_key), counter: Number(credential.counter), transports: credential.transports } });
      if (!result.verified) return json({ error: "Device verification failed." }, 400);
      const { data: updated, error } = await db.from("passkeys").update({ counter: result.authenticationInfo.newCounter, last_used_at: new Date().toISOString() }).eq("id", credential.id).eq("counter", credential.counter).select("id");
      if (error) throw error;
      if (updated?.length !== 1) return json({ error: "Another verification is in progress. Try again." }, 409);
      await saveProof();
      return json({ verified: true });
    } catch (error) {
      console.error("Passkey request failed", error instanceof Error ? error.message : "Unknown error");
      return json({ error: "Unable to complete device verification. Please try again." }, 400);
    }
  };
}