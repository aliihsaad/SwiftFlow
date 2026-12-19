// @ts-nocheck - Deno runtime
/**
 * Emails workspace owners when an Instagram connection needs attention.
 * Never throws and never includes tokens or secrets in the email or logs.
 */

import {
  getAutomationFailureAlertRecipients,
  sendResendEmail,
  textToSimpleHtml,
} from "./resend-email.ts"
import { redactSensitiveLogValue } from "./log-redaction.ts"
import type { ConnectionWarningReason } from "./instagram-connection-warning.ts"

export async function loadWorkspaceOwnerEmails(supabase: any, workspaceId: string): Promise<string[]> {
  const emails = new Set<string>()
  try {
    const { data: members, error } = await supabase
      .from("workspace_members")
      .select("user_id")
      .eq("workspace_id", workspaceId)
      .eq("role", "owner")
    if (error) throw error

    for (const member of members || []) {
      if (!member?.user_id) continue
      try {
        const { data, error: lookupError } = await supabase.auth.admin.getUserById(member.user_id)
        if (lookupError) {
          // Ids only: the error could echo the owner's details.
          console.warn("[CONNECTION_ALERT] Owner lookup failed", redactSensitiveLogValue({
            workspace_id: workspaceId,
            user_id: member.user_id,
          }))
          continue
        }
        const email = data?.user?.email
        if (typeof email === "string" && email.trim()) emails.add(email.trim())
      } catch (error) {
        console.warn("[CONNECTION_ALERT] Owner lookup failed", {
          workspace_id: workspaceId,
          error: redactSensitiveLogValue(error),
        })
      }
    }
  } catch (error) {
    console.warn("[CONNECTION_ALERT] Could not list workspace owners", {
      workspace_id: workspaceId,
      error: redactSensitiveLogValue(error),
    })
  }

  if (emails.size > 0) return [...emails]
  return getAutomationFailureAlertRecipients()
}

function buildCopy(
  reason: ConnectionWarningReason,
  accountLabel: string,
  expiresAt: string | null | undefined,
  now: Date,
): { subject: string; text: string } {
  const action = "Open SwiftFlow → Settings → Instagram to reconnect."
  if (reason === "reconnect_required") {
    return {
      subject: `Reconnect Instagram: ${accountLabel} is disconnected`,
      text: `SwiftFlow can no longer use your Instagram account ${accountLabel}. Instagram rejected the connection, so your automations are not replying right now.\n\n${action}`,
    }
  }
  if (reason === "expiry_unknown") {
    return {
      subject: `Check your Instagram connection: ${accountLabel}`,
      text: `SwiftFlow can't tell when the connection to your Instagram account ${accountLabel} runs out. It could stop working without warning, and your automations would stop replying.\n\nTo be safe, reconnect it now. ${action}`,
    }
  }
  const parsed = expiresAt ? new Date(expiresAt) : null
  const known = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
  if (known && known.getTime() <= now.getTime()) {
    return {
      subject: `Your Instagram connection has expired: ${accountLabel}`,
      text: `Your Instagram connection for ${accountLabel} expired on ${known.toISOString().slice(0, 10)}. ${action}`,
    }
  }
  const when = known ? ` on ${known.toISOString().slice(0, 10)}` : " soon"
  return {
    subject: `Your Instagram connection expires soon: ${accountLabel}`,
    text: `The connection to your Instagram account ${accountLabel} expires${when}. Once it does, your automations will stop replying.\n\nReconnect before then. ${action}`,
  }
}

export async function sendConnectionAlertEmail(
  supabase: any,
  account: { id: string; workspace_id: string; account_name?: string | null; token_expires_at?: string | null },
  reason: ConnectionWarningReason,
  metadata: Record<string, unknown>,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    const recipients = await loadWorkspaceOwnerEmails(supabase, account.workspace_id)
    if (recipients.length === 0) return false

    const accountLabel = account.account_name ? `@${String(account.account_name).replace(/^@/, "")}` : "your Instagram account"
    const { subject, text } = buildCopy(reason, accountLabel, account.token_expires_at, now)

    await sendResendEmail({ to: recipients, subject, text, html: textToSimpleHtml(text) })

    metadata.token_alert_last_sent_at = new Date().toISOString()
    metadata.token_alert_reason = reason
    return true
  } catch (error) {
    console.warn("[CONNECTION_ALERT] Email failed", {
      account_id: account.id,
      workspace_id: account.workspace_id,
      reason,
      error: redactSensitiveLogValue(error),
    })
    return false
  }
}
