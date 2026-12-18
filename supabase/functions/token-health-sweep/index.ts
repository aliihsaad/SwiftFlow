// @ts-nocheck - Deno runtime
/**
 * Token Health Sweep (internal-only)
 *
 * Runs ~daily per account (invoked hourly by scheduler-tick; each account is
 * rechecked once its last check is >20h old). For every connected Instagram
 * account it probes the token with GET graph.instagram.com/me and records:
 *   - metadata.token_health: valid | expiring_soon | invalid
 *   - metadata.token_checked_at
 *
 * Expiry is owned by the connect callback and the instagram-token-refresh
 * worker, which store Meta's `expires_in`. This sweep never writes the
 * token_expires_at column. Instagram Login tokens cannot be inspected with
 * debug_token, and nulling a known expiry stops automatic renewal.
 *
 * Only a definitive token rejection (Graph error 190/102 or HTTP 401) marks a
 * token invalid. Rate limits, provider errors and unrecognized responses leave
 * the account untouched. Read-only towards Meta; never deletes accounts.
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { assertInternalInvoke } from "../_shared/internal-auth.ts"
import { decryptMetaToken } from "../_shared/meta-account.ts"
import { INSTAGRAM_GRAPH_API_BASE_URL, metaGraphFetch } from "../_shared/meta-graph.ts"
import { redactSensitiveLogValue } from "../_shared/log-redaction.ts"
import { sendConnectionAlertEmail } from "../_shared/instagram-connection-alert.ts"
import {
  deriveConnectionWarning,
  shouldSendConnectionAlert,
} from "../_shared/instagram-connection-warning.ts"
import {
  type InstagramTokenProbe,
  buildTokenHealthMetadataPatch,
  isTokenCheckDue,
  resolveInstagramTokenCheck,
} from "../_shared/token-health.ts"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

const MAX_ACCOUNTS_PER_RUN = 50

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

const PROBE_TIMEOUT_MS = 20_000

async function probeInstagramToken(accessToken: string): Promise<InstagramTokenProbe> {
  try {
    const response = await metaGraphFetch(`${INSTAGRAM_GRAPH_API_BASE_URL}/me?fields=id`, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    const body = await response.json().catch(() => null)
    return { kind: "response", httpStatus: response.status, body }
  } catch {
    return { kind: "network_error" }
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  const unauthorized = await assertInternalInvoke(req, corsHeaders)
  if (unauthorized) return unauthorized


  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )

  try {
    const { data: accounts, error } = await supabase
      .from("social_accounts")
      .select("id, workspace_id, platform, account_name, access_token, token_expires_at, metadata")
      .eq("platform", "instagram")
      .limit(500)

    if (error) throw new Error(`Failed to list social accounts: ${error.message}`)

    const now = new Date()
    const due = (accounts || [])
      .filter((account) => isTokenCheckDue(account.metadata?.token_checked_at, now))
      .slice(0, MAX_ACCOUNTS_PER_RUN)

    const results = { checked: 0, valid: 0, expiring_soon: 0, invalid: 0, skipped: 0, errors: 0, alerts_sent: 0 }

    for (const account of due) {
      try {
        const token = await decryptMetaToken(account.access_token)
        if (!token) {
          results.errors++
          continue
        }

        const check = resolveInstagramTokenCheck(
          await probeInstagramToken(token),
          account.token_expires_at,
          now,
        )
        if (check.action === "skip") {
          // Inconclusive: leave health, expiry and check time as they are so
          // the account is simply retried on a later run.
          results.skipped++
          console.warn("[TOKEN_HEALTH] Inconclusive token check; account left unchanged", {
            account_id: account.id,
            workspace_id: account.workspace_id,
            reason: check.reason,
          })
          continue
        }

        // Metadata only. token_expires_at is deliberately not written here.
        const metadataPatch = buildTokenHealthMetadataPatch(account.metadata, check.status, now)

        // Email owners before the write so the dedupe stamp lands in the same
        // update. sendConnectionAlertEmail never throws.
        const warning = deriveConnectionWarning(
          { ...account, metadata: metadataPatch },
          now,
        )
        if (warning && shouldSendConnectionAlert(metadataPatch, now)) {
          if (await sendConnectionAlertEmail(supabase, account, warning, metadataPatch)) {
            results.alerts_sent++
          }
        }

        const { error: updateError } = await supabase
          .from("social_accounts")
          .update({ metadata: metadataPatch })
          .eq("id", account.id)

        if (updateError) {
          results.errors++
          continue
        }

        results.checked++
        results[check.status]++
        if (check.status !== "valid") {
          console.warn("[TOKEN_HEALTH] Account needs attention", {
            account_id: account.id,
            workspace_id: account.workspace_id,
            platform: account.platform,
            status: check.status,
            expires_at: account.token_expires_at,
          })
        }
      } catch (accountError) {
        results.errors++
        console.error("[TOKEN_HEALTH] Check failed:", redactSensitiveLogValue(accountError))
      }
    }

    return json({ success: true, due: due.length, ...results })
  } catch (error) {
    console.error("[TOKEN_HEALTH] Fatal error:", redactSensitiveLogValue(error))
    return json({ success: false, error: error?.message || "Token health sweep failed" }, 500)
  }
})
