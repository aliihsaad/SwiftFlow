// @ts-nocheck - Deno runtime
import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { executeWorkflowGraph } from "../process-automations/graph-executor.ts"
import { assertInternalInvoke } from "../_shared/internal-auth.ts"
import { decryptMetaAccountRow } from "../_shared/meta-account.ts"
import { enrichCommentPostContext } from "../_shared/automation-context.ts"
import { redactSensitiveLogValue, redactSensitiveString } from "../_shared/log-redaction.ts"
import { upsertAutomationNodeRuns } from "../_shared/automation-node-runs.ts"
import {
  getAutomationFailureAlertRecipients,
  sendResendEmail,
  textToSimpleHtml,
} from "../_shared/resend-email.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function summarizeFailedNodes(
  nodeResults: Record<string, { success: boolean; output?: any; error?: string }> | undefined,
  maxItems = 10,
) {
  return Object.entries(nodeResults || {})
    .filter(([, nodeResult]) => nodeResult?.success === false)
    .slice(0, maxItems)
    .map(([nodeId, nodeResult]) => ({
      nodeId,
      error: String(nodeResult?.error || 'Node failed'),
    }));
}

async function sendAutomationFailureAlert(params: {
  automation: any
  workspaceId: string
  runId: string
  eventId?: string
  triggerType?: string
  graphResult: {
    processed?: number
    dmsSent?: number
    errors?: number
    nodeResults?: Record<string, { success: boolean; output?: any; error?: string }>
  }
}) {
  const recipients = getAutomationFailureAlertRecipients()
  if (!recipients.length) return

  const failedNodes = summarizeFailedNodes(params.graphResult.nodeResults)
  const subject = `[SwiftFlow] Automation failure alert: ${params.automation?.name || params.automation?.id || 'Unknown automation'}`

  const lines = [
    'SwiftFlow automation run reported one or more node failures.',
    '',
    `Automation: ${params.automation?.name || 'Unknown'} (${params.automation?.id || 'n/a'})`,
    `Workspace ID: ${params.workspaceId}`,
    `Run ID: ${params.runId}`,
    params.eventId ? `Event ID: ${params.eventId}` : null,
    params.triggerType ? `Trigger: ${params.triggerType}` : null,
    `Error count: ${Number(params.graphResult.errors || 0)}`,
    `Processed nodes: ${Number(params.graphResult.processed || 0)}`,
    `DMs sent: ${Number(params.graphResult.dmsSent || 0)}`,
    '',
    failedNodes.length ? 'Failed nodes:' : 'Failed nodes: none listed',
    ...failedNodes.map((item) => `- ${item.nodeId}: ${item.error}`),
  ].filter(Boolean).join('\n')

  await sendResendEmail({
    to: recipients,
    subject,
    text: lines,
    html: textToSimpleHtml(lines),
  })
}


serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const unauthorized = await assertInternalInvoke(req, corsHeaders);
  if (unauthorized) return unauthorized;

  // Only the invocation that successfully claimed this run may fail it.
  // Preserve existing action checkpoints; an exception never authorizes replay.
  let claimedRun: { database: any; id: string; workspaceId: string; automationId: string } | null = null;
  try {
    const body = await req.json();
    const runId = body?.run_id as string | undefined;
    const automationId = body?.automation_id as string | undefined;
    const workspaceId = body?.workspace_id as string | undefined;
    const requestedWorkflowVersionId = body?.workflow_version_id as string | undefined;
    const eventId = body?.event_id as string | undefined;
    const triggerType = body?.trigger_type as string | undefined;
    const triggerContext = (body?.trigger_context || {}) as Record<string, unknown>;

    if (!automationId || !workspaceId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing automation_id or workspace_id' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    let effectiveRunId = runId;
    if (!effectiveRunId) {
      const { data: createdRun, error: createRunError } = await supabase
        .from('automation_runs')
        .insert({
          workspace_id: workspaceId,
          automation_id: automationId,
          workflow_version_id: requestedWorkflowVersionId || null,
          event_id: eventId || null,
          status: 'queued',
          trigger_type: triggerType || null,
          trigger_context: triggerContext,
        })
        .select('id')
        .single();
      if (createRunError || !createdRun) {
        throw new Error(`Failed to create automation run: ${createRunError?.message || 'unknown'}`);
      }
      effectiveRunId = createdRun.id;
    }

    // Atomic claim: only a 'queued' run may transition to 'running'. Both the
    // orchestrator's background dispatch and the stalled-run reclaim invoke
    // this worker, so the claim is what guarantees exactly-once execution.
    const { data: claimedRows, error: claimError } = await supabase
      .from('automation_runs')
      .update({
        status: 'running',
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', effectiveRunId)
      .eq('workspace_id', workspaceId)
      .eq('automation_id', automationId)
      .eq('status', 'queued')
      .select('id, workflow_version_id');

    if (claimError) {
      throw new Error(`Failed to claim automation run: ${claimError.message}`);
    }
    if (!claimedRows || claimedRows.length === 0) {
      return new Response(JSON.stringify({
        success: true,
        run_id: effectiveRunId,
        status: 'already_claimed',
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    claimedRun = { database: supabase, id: effectiveRunId, workspaceId, automationId };

    const { data: automation, error: automationError } = await supabase
      .from('automations')
      .select(`
        *,
        social_accounts!automations_social_account_id_fkey (
          id,
          account_id,
          access_token,
          platform,
          metadata
        )
      `)
      .eq('id', automationId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (automationError || !automation) {
      throw new Error(`Automation not found: ${automationError?.message || automationId}`);
    }

    const pinnedWorkflowVersionId = claimedRows[0]?.workflow_version_id as string | undefined;
    if (automation.editor_version === 'canvas') {
      if (!pinnedWorkflowVersionId) {
        throw new Error('Canvas automation run is missing its immutable workflow version');
      }

      const { data: workflowVersion, error: workflowVersionError } = await supabase
        .from('automation_workflow_versions')
        .select('id, workflow_graph')
        .eq('id', pinnedWorkflowVersionId)
        .eq('automation_id', automationId)
        .maybeSingle();

      if (workflowVersionError || !workflowVersion) {
        throw new Error(
          `Pinned workflow version not found: ${workflowVersionError?.message || pinnedWorkflowVersionId}`,
        );
      }

      automation.workflow_graph = workflowVersion.workflow_graph;
      automation.workflow_version_id = workflowVersion.id;
    }

    if (!automation.is_active) {
      await supabase
        .from('automation_runs')
        .update({
          status: 'skipped',
          error_message: 'Automation is inactive',
          finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', effectiveRunId);

      return new Response(JSON.stringify({
        success: true,
        run_id: effectiveRunId,
        status: 'skipped',
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Outage replays only: the person may have been served another way since this run was queued.
    if (typeof triggerContext.replay_of === 'string') {
      const { data: alreadyDelivered, error: replayCheckError } = await supabase.rpc('outage_replay_already_delivered', {
        p_workspace_id: workspaceId,
        p_replay_run_id: effectiveRunId,
      });
      if (replayCheckError) {
        throw new Error('Replay delivery check failed');
      }
      if (alreadyDelivered === true) {
        await supabase
          .from('automation_runs')
          .update({
            status: 'skipped',
            error_message: 'already_delivered',
            finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', effectiveRunId)
          .eq('workspace_id', workspaceId);

        return new Response(JSON.stringify({
          success: true,
          run_id: effectiveRunId,
          status: 'skipped',
          reason: 'already_delivered',
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const account = automation.social_accounts ? await decryptMetaAccountRow(automation.social_accounts) : null;
    if (!account?.access_token) {
      throw new Error('Missing social account access token for automation');
    }

    // Ground AI replies and {{post_caption}} templates in the commented media.
    const enrichedContext = await enrichCommentPostContext(triggerContext, automation, account);

    const graphResult = await executeWorkflowGraph(
      supabase, automation, enrichedContext, account, { runId: effectiveRunId },
    );
    await upsertAutomationNodeRuns({
      supabase,
      workspaceId,
      automation,
      runId: effectiveRunId,
      triggerContext: enrichedContext,
      nodeResults: graphResult.nodeResults || {},
    });

    const waitingForContinuation = Number(graphResult.pendingContinuations || 0) > 0;
    const runStatus = waitingForContinuation
      ? 'waiting'
      : graphResult.errors > 0 ? 'failed' : 'completed';
    const isTerminal = runStatus === 'failed' || runStatus === 'completed';
    const { error: completionError } = await supabase
      .from('automation_runs')
      .update({
        status: runStatus,
        node_results: graphResult.nodeResults || {},
        processed_count: graphResult.processed || 0,
        dms_sent_count: graphResult.dmsSent || 0,
        pending_continuation_count: graphResult.pendingContinuations || 0,
        error_count: graphResult.errors || 0,
        error_message: graphResult.errors > 0 ? 'One or more nodes failed' : null,
        finished_at: isTerminal ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', effectiveRunId)
      .eq('workspace_id', workspaceId);
    if (completionError) throw new Error(`Failed to save run completion: ${completionError.message}`);

    if (eventId && isTerminal) {
      await supabase
        .from('automation_events')
        .update({
          status: runStatus === 'completed' ? 'processed' : 'failed',
          processed_at: new Date().toISOString(),
        })
        .eq('id', eventId);
    }

    if (graphResult.processed > 0 || graphResult.dmsSent > 0) {
      const { error: statsError } = await supabase.rpc('increment_automation_stats', {
        p_workspace_id: workspaceId,
        p_automation_id: automation.id,
        p_triggered: graphResult.processed,
        p_dms_sent: graphResult.dmsSent,
      });
      if (statsError) console.error('[RUN_WORKER] Failed to update counters:', redactSensitiveLogValue(statsError));
    }

    if (graphResult.errors > 0 && effectiveRunId) {
      try {
        await sendAutomationFailureAlert({
          automation,
          workspaceId,
          runId: effectiveRunId,
          eventId,
          triggerType,
          graphResult,
        })
      } catch (alertError) {
        console.error('[RUN_WORKER] Failed to send automation failure alert email:', redactSensitiveLogValue(alertError))
      }
    }

    return new Response(JSON.stringify({
      success: true,
      run_id: effectiveRunId,
      status: runStatus,
      result: graphResult,
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('[RUN_WORKER] Error:', redactSensitiveLogValue(error));
    const safeError = redactSensitiveString(String(error?.message || 'Run worker failed')).slice(0, 1000);
    if (claimedRun) {
      try {
        const { error: persistenceError } = await claimedRun.database.from('automation_runs')
          .update({ status: 'failed', error_count: 1, error_message: safeError,
            finished_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', claimedRun.id).eq('workspace_id', claimedRun.workspaceId)
          .eq('automation_id', claimedRun.automationId).eq('status', 'running');
        if (persistenceError) console.error('[RUN_WORKER] Failed to persist failure:', redactSensitiveLogValue(persistenceError));
      } catch (persistenceError) {
        console.error('[RUN_WORKER] Failed to persist failure:', redactSensitiveLogValue(persistenceError));
      }
    }
    return new Response(JSON.stringify({ success: false, error: safeError }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
