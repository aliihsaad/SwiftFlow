import Link from "next/link"
import { TriangleAlert } from "lucide-react"

import type { collectConnectionWarnings } from "@/supabase/functions/_shared/instagram-connection-warning"

type Warnings = ReturnType<typeof collectConnectionWarnings>

// Settings picks its tab from local state, not the URL, so link to the page itself.
const RECONNECT_HREF = "/dashboard/settings"

function describe(warning: Warnings[number]): string {
  const name = warning.accountName ? `@${warning.accountName.replace(/^@/, "")}` : "Your Instagram account"
  if (warning.reason === "reconnect_required") return `${name} needs to be reconnected.`
  if (warning.reason === "expiry_unknown") return `${name} has an unknown connection expiry.`
  const parsed = warning.expiresAt ? new Date(warning.expiresAt) : null
  if (!parsed || Number.isNaN(parsed.getTime())) return `${name} connection expires soon.`
  const date = parsed.toISOString().slice(0, 10)
  return parsed.getTime() <= Date.now() ? `${name} connection expired on ${date}.` : `${name} connection expires on ${date}.`
}

export function InstagramConnectionBanner({ warnings }: { warnings: Warnings }) {
  if (warnings.length === 0) return null

  return (
    <div
      role="alert"
      className="flex flex-col gap-1.5 border-b border-amber-400/20 bg-amber-400/10 px-4 py-2.5 text-sm text-amber-100"
    >
      {warnings.map((warning, index) => (
        <div key={`${warning.accountName ?? "account"}-${index}`} className="flex items-center gap-2">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{describe(warning)}</span>
          <Link href={RECONNECT_HREF} className="shrink-0 font-medium underline underline-offset-2">
            Reconnect
          </Link>
        </div>
      ))}
    </div>
  )
}
