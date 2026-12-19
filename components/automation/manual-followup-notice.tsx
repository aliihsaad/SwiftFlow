"use client"

import { useState } from "react"
import useSWR, { useSWRConfig } from "swr"
import { MessageSquareWarning } from "lucide-react"

import { useWorkspacePermission } from "@/components/workspace/workspace-role-provider"
import {
  fetchOutageRecovery,
  OUTAGE_RECOVERY_KEY,
  OutageRecoveryDialog,
} from "@/components/automation/outage-recovery-dialog"
import type { OutageRecoverySummary } from "@/lib/outage-recovery"

export function ManualFollowupNotice() {
  const canWrite = useWorkspacePermission("automation:write")
  const { mutate } = useSWRConfig()
  const { data } = useSWR<{ summary: OutageRecoverySummary }>(
    canWrite ? OUTAGE_RECOVERY_KEY : null,
    fetchOutageRecovery,
  )
  const [open, setOpen] = useState(false)

  const summary = data?.summary
  if (!canWrite || !summary) return null

  return (
    <>
      {summary.showManualNotice && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mb-4 flex w-full items-center gap-3 rounded-2xl border border-amber-400/15 bg-amber-400/[0.06] px-4 py-3 text-left text-sm text-amber-100 transition-colors hover:bg-amber-400/[0.1]"
        >
          <MessageSquareWarning className="size-4 shrink-0 text-amber-200" aria-hidden="true" />
          <span>{summary.manual.length} people to message by hand</span>
        </button>
      )}
      <OutageRecoveryDialog
        open={open}
        onOpenChange={setOpen}
        summary={summary}
        initialSection="manual"
        onChanged={() => void mutate(OUTAGE_RECOVERY_KEY)}
      />
    </>
  )
}
