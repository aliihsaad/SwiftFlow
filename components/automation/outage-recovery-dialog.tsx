"use client"

import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useToast } from "@/components/ui/use-toast"
import {
  groupRowsByAutomation,
  OUTAGE_SKIP_REASON_LABELS,
  type OutageRecoveryDecision,
  type OutageRecoveryRow,
  type OutageRecoverySummary,
} from "@/lib/outage-recovery"

export const OUTAGE_RECOVERY_KEY = "/api/automations/recovery"

export async function fetchOutageRecovery(url: string): Promise<{ summary: OutageRecoverySummary }> {
  const res = await fetch(url)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || "Failed to load outage recovery")
  return data
}

export const OUTAGE_RECOVERY_GENERIC_ERROR = "Could not complete the request. Please try again."

/** POSTs an action and returns the parsed body: `{ success, queued, results }` for resend. */
export async function postRecovery(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(OUTAGE_RECOVERY_KEY, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(typeof data?.error === "string" && data.error ? data.error : OUTAGE_RECOVERY_GENERIC_ERROR)
  }
  return data && typeof data === "object" ? data : {}
}

function reasonLabel(decision: OutageRecoveryDecision): string {
  if (decision === "replay" || decision === "older_comment") return ""
  return OUTAGE_SKIP_REASON_LABELS[decision]
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
}

function personName(row: OutageRecoveryRow): string {
  if (!row.username) return "Unknown user"
  // Follower-gate rows fall back to the numeric Instagram id, which is not a handle.
  if (row.username === row.subject_id) return `Instagram user ${row.subject_id}`
  return `@${row.username}`
}

interface OutageRecoveryDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  summary: OutageRecoverySummary
  initialSection?: "resend" | "manual"
  onChanged: () => void
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="text-sm font-semibold text-white/90">{children}</h3>
}

function AutomationGroups({
  rows,
  renderRow,
}: {
  rows: OutageRecoveryRow[]
  renderRow: (row: OutageRecoveryRow) => React.ReactNode
}) {
  return (
    <div className="mt-3 space-y-3">
      {groupRowsByAutomation(rows).map((group) => (
        <div key={group.automationId} className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">{group.automationName}</p>
          <ul className="mt-2 divide-y divide-white/[0.06]">{group.rows.map(renderRow)}</ul>
        </div>
      ))}
    </div>
  )
}

function OutageRecoveryDialogBody({
  onOpenChange,
  summary,
  initialSection,
  onChanged,
  busy,
  setBusy,
}: Omit<OutageRecoveryDialogProps, "open" | "initialSection"> & {
  initialSection: "resend" | "manual"
  busy: boolean
  setBusy: (busy: boolean) => void
}) {
  const { toast } = useToast()
  const [unticked, setUnticked] = useState<Set<string>>(new Set())

  // Mounted fresh each time the dialog opens, so everything starts ticked.
  useEffect(() => {
    const id = window.setTimeout(() => {
      document.getElementById(`outage-section-${initialSection}`)?.scrollIntoView({ block: "start" })
    }, 50)
    return () => window.clearTimeout(id)
  }, [initialSection])

  const resendIds = useMemo(() => summary.resend.map((r) => r.run_id), [summary.resend])
  const tickedIds = resendIds.filter((id) => !unticked.has(id))
  const untickedIds = resendIds.filter((id) => unticked.has(id))
  const tickedCount = tickedIds.length

  const toggle = (id: string, checked: boolean) => {
    setUnticked((prev) => {
      const next = new Set(prev)
      if (checked) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const run = async (body: Record<string, unknown>, onSuccess: (result: Record<string, unknown>) => void) => {
    setBusy(true)
    try {
      const result = await postRecovery(body)
      onSuccess(result)
      onChanged()
    } catch (error) {
      toast({
        title: "Something went wrong",
        description: error instanceof Error ? error.message : OUTAGE_RECOVERY_GENERIC_ERROR,
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const resend = () =>
    run({ action: "resend", sendRunIds: tickedIds, excludedRunIds: untickedIds }, (result) => {
      // Only what the server says it queued counts; anything unreadable counts as nothing.
      const queued =
        typeof result.queued === "number" && Number.isInteger(result.queued)
          ? Math.min(Math.max(result.queued, 0), tickedCount)
          : 0
      if (queued === 0) {
        // Stay open: onChanged refetches the list so it shows what is resendable now.
        toast({ title: "Nothing was sent. The list changed since you opened it. Please check it again." })
        return
      }
      if (queued < tickedCount) {
        toast({
          title: "Queued. They'll go out over the next few minutes.",
          description: `${tickedCount - queued} of the people you picked couldn't be resent.`,
        })
      } else {
        toast({ title: "Queued. They'll go out over the next few minutes." })
      }
      onOpenChange(false)
    })

  const markHandled = (ids: string[]) => run({ action: "handled", runIds: ids }, () => {})

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-white">Missed DMs</DialogTitle>
        <DialogDescription>Review who missed a DM while Instagram was disconnected.</DialogDescription>
      </DialogHeader>

      <div className="space-y-6">
        {summary.resend.length > 0 && (
          <section id="outage-section-resend">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SectionTitle>Will be resent</SectionTitle>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setUnticked(new Set(resendIds))}
                >
                  Untick all
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setUnticked(new Set())}>
                  Tick all
                </Button>
              </div>
            </div>
            <AutomationGroups
              rows={summary.resend}
              renderRow={(row) => (
                <li key={row.run_id}>
                  <label className="flex cursor-pointer items-center gap-3 py-2 text-sm text-white/80">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 cursor-pointer rounded border-white/20 bg-white/[0.06] accent-cyan-400"
                      checked={!unticked.has(row.run_id)}
                      disabled={busy}
                      onChange={(event) => toggle(row.run_id, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1 truncate">{personName(row)}</span>
                    <span className="shrink-0 text-xs text-white/40">{formatTime(row.failed_at)}</span>
                  </label>
                </li>
              )}
            />
          </section>
        )}

        {summary.manual.length > 0 && (
          <section id="outage-section-manual">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SectionTitle>Message by hand</SectionTitle>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void markHandled(summary.manual.map((r) => r.run_id))}
              >
                Mark all done
              </Button>
            </div>
            <AutomationGroups
              rows={summary.manual}
              renderRow={(row) => (
                <li key={row.run_id} className="flex items-center gap-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-white/80">{personName(row)}</p>
                    <p className="text-xs text-white/40">{reasonLabel(row.decision)}</p>
                    {row.decision === "manual_follower_gate" && (
                      <Link href="/dashboard/messages" className="text-xs text-cyan-300 hover:underline">
                        Open messages
                      </Link>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    aria-label={`Mark ${personName(row)} done`}
                    onClick={() => void markHandled([row.run_id])}
                  >
                    Done
                  </Button>
                </li>
              )}
            />
          </section>
        )}

        {summary.cannotResend.length > 0 && (
          <section id="outage-section-cannot">
            <SectionTitle>Can&apos;t resend</SectionTitle>
            <AutomationGroups
              rows={summary.cannotResend}
              renderRow={(row) => (
                <li key={row.run_id} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate text-white/80">{personName(row)}</span>
                  <span className="shrink-0 text-xs text-white/40">{reasonLabel(row.decision)}</span>
                </li>
              )}
            />
          </section>
        )}
      </div>

      {summary.resend.length > 0 && (
        <div className="flex justify-end pt-2">
          <Button type="button" disabled={busy || tickedCount === 0} onClick={() => void resend()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" /> : null}
            Resend to {tickedCount}
          </Button>
        </div>
      )}
    </>
  )
}

export function OutageRecoveryDialog({
  open,
  onOpenChange,
  summary,
  initialSection = "resend",
  onChanged,
}: OutageRecoveryDialogProps) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent className="max-h-[90dvh] w-[calc(100vw-1rem)] max-w-2xl overflow-y-auto rounded-[26px] border-white/[0.08] bg-[#10121a] p-6 shadow-[0_30px_100px_rgba(0,0,0,.5)] sm:w-full">
        <OutageRecoveryDialogBody
          onOpenChange={onOpenChange}
          summary={summary}
          initialSection={initialSection}
          onChanged={onChanged}
          busy={busy}
          setBusy={setBusy}
        />
      </DialogContent>
    </Dialog>
  )
}
