"use client"

import { useState } from "react"
import useSWR, { useSWRConfig } from "swr"
import { Loader2, TriangleAlert } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/ui/use-toast"
import { useWorkspacePermission } from "@/components/workspace/workspace-role-provider"
import {
  fetchOutageRecovery,
  OUTAGE_RECOVERY_KEY,
  OutageRecoveryDialog,
} from "@/components/automation/outage-recovery-dialog"
import { outageBannerText, type OutageRecoverySummary } from "@/lib/outage-recovery"

export function OutageRecoveryBanner() {
  const canWrite = useWorkspacePermission("automation:write")
  const { mutate } = useSWRConfig()
  const { toast } = useToast()
  const { data } = useSWR<{ summary: OutageRecoverySummary }>(
    canWrite ? OUTAGE_RECOVERY_KEY : null,
    fetchOutageRecovery,
  )
  const [dialogOpen, setDialogOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [dismissing, setDismissing] = useState(false)

  const summary = data?.summary
  if (!canWrite || !summary) return null

  const dismiss = async () => {
    setDismissing(true)
    try {
      const res = await fetch(OUTAGE_RECOVERY_KEY, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss",
          runIds: summary.resend.map((r) => r.run_id),
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok)
        throw new Error(
          typeof body?.error === "string" && body.error
            ? body.error
            : "Could not complete the request. Please try again.",
        )
      setConfirmOpen(false)
      await mutate(OUTAGE_RECOVERY_KEY)
    } catch (error) {
      toast({
        title: "Something went wrong",
        description: error instanceof Error ? error.message : "Could not complete the request. Please try again.",
        variant: "destructive",
      })
    } finally {
      setDismissing(false)
    }
  }

  return (
    <>
      {summary.showBanner && (
        <div
          role="status"
          className="mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-2xl border border-amber-400/15 bg-amber-400/[0.06] px-4 py-3 text-sm text-amber-100 sm:mx-5 lg:mx-8"
        >
          <TriangleAlert className="size-4 shrink-0 text-amber-200" aria-hidden="true" />
          <p className="min-w-0 flex-1">{outageBannerText(summary)}</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => setDialogOpen(true)}>
              Review
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmOpen(true)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}

      <OutageRecoveryDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        summary={summary}
        initialSection="resend"
        onChanged={() => void mutate(OUTAGE_RECOVERY_KEY)}
      />

      <AlertDialog open={confirmOpen} onOpenChange={(next) => (dismissing ? undefined : setConfirmOpen(next))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Hide this without sending anything?</AlertDialogTitle>
            <AlertDialogDescription>Nothing will be sent to the people who missed their DM.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={dismissing}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={dismissing}
              onClick={(event) => {
                event.preventDefault()
                void dismiss()
              }}
            >
              {dismissing ? <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" /> : null}
              Dismiss
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
