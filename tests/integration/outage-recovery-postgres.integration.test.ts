import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { beforeAll, afterAll, describe, it, expect } from 'vitest'

let admin: Pool, db: Pool
const databaseName = `outage_recovery_test_${randomUUID().replaceAll('-', '')}`
const workspace = randomUUID(), account = randomUUID(), automation = randomUUID()

beforeAll(async () => {
  const url = new URL(process.env.SWIFTFLOW_TEST_DATABASE_URL || '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.includes('test')) throw new Error('Local test database required')
  admin = new Pool({ connectionString: url.toString() })
  await admin.query(`create database "${databaseName}"`)
  url.pathname = `/${databaseName}`
  db = new Pool({ connectionString: url.toString(), max: 12 })
  for (const role of ['anon', 'authenticated', 'service_role']) await admin.query(`do $$ begin if not exists(select 1 from pg_roles where rolname='${role}') then create role ${role}; end if; end $$`)
  await db.query(readFileSync('tests/integration/postgres/000-base-schema.sql', 'utf8'))
  await db.query(`create schema auth; create function auth.uid() returns uuid language sql as 'select null::uuid';
    create table workspace_members(workspace_id uuid, user_id uuid, role text);
    alter table automations add name text;
    alter table social_accounts add token_expires_at timestamptz;
    alter table automation_runs add workflow_version_id uuid, add trigger_type text, add event_id uuid,
      add dms_sent_count integer not null default 0;
    create table automation_node_runs(id uuid primary key default gen_random_uuid(), workspace_id uuid, automation_id uuid,
      run_id uuid, node_id text, node_type text, status text, output jsonb not null default '{}', error_message text);
    create table instagram_private_reply_deliveries(workspace_id uuid, social_account_id uuid, comment_id text, status text,
      primary key(workspace_id, social_account_id, comment_id));
    create table instagram_campaign_deliveries(workspace_id uuid, social_account_id uuid, campaign_id uuid, kind text,
      subject_id text, status text, primary key(workspace_id, social_account_id, campaign_id, kind, subject_id));`)
  await db.query(readFileSync('supabase/migrations/20261218120000_add_outage_recovery.sql', 'utf8'))
  await db.query('insert into workspaces(id) values($1)', [workspace])
  await insertHealthyAccount(account, workspace)
  await insertAutomation(automation, workspace, account)
})
afterAll(async () => { await db?.end(); if (admin) { await admin.query(`drop database if exists "${databaseName}"`); await admin.end() } })

type PreviewRow = {
  run_id: string; automation_id: string; automation_name: string | null; trigger_type: string
  username: string | null; subject_id: string | null; comment_id: string | null; failed_at: Date
  decision: string; acknowledged: boolean
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000)

// Reconnected an hour ago: failures before then are from the outage.
async function insertHealthyAccount(id: string, workspaceId: string) {
  await db.query(`insert into social_accounts(id,workspace_id,account_id,metadata)
    values($1,$2,$3,jsonb_build_object('token_health','valid','token_issued_at',now()-interval '1 hour'))`, [id, workspaceId, `ig-${id}`])
}
async function insertAutomation(id: string, workspaceId: string, accountId: string, active = true) {
  await db.query("insert into automations(id,workspace_id,social_account_id,name,is_active) values($1,$2,$3,'Reel giveaway',$4)", [id, workspaceId, accountId, active])
}

async function seedFailedCommentRun(opts: {
  errorMessage?: string; completedNodeTypes?: string[]; deliveryStatus?: string
  createdAt?: Date; commenterId?: string; automationId?: string
} = {}) {
  const automationId = opts.automationId ?? automation
  const { rows: [scope] } = await db.query('select workspace_id, social_account_id from automations where id=$1', [automationId])
  const runId = randomUUID(), commentId = `comment-${randomUUID()}`
  const commenterId = opts.commenterId ?? `commenter-${randomUUID()}`, username = `user_${commenterId}`
  const createdAt = opts.createdAt ?? hoursAgo(48)
  await db.query(`insert into automation_runs(id,workspace_id,automation_id,status,trigger_type,trigger_context,created_at)
    values($1,$2,$3,'failed','trigger_new_comment',$4,$5)`,
  [runId, scope.workspace_id, automationId, JSON.stringify({ comment_id: commentId, commenter_id: commenterId, commenter_username: username }), createdAt])
  await db.query(`insert into automation_node_runs(workspace_id,automation_id,run_id,node_id,node_type,status,error_message)
    values($1,$2,$3,'private-reply','action_private_reply','failed',$4)`,
  [scope.workspace_id, automationId, runId, opts.errorMessage ?? 'Reconnect Instagram in Settings before sending this message.'])
  for (const [index, nodeType] of (opts.completedNodeTypes ?? []).entries()) {
    await db.query(`insert into automation_node_runs(workspace_id,automation_id,run_id,node_id,node_type,status)
      values($1,$2,$3,$4,$5,'completed')`, [scope.workspace_id, automationId, runId, `completed-${index}`, nodeType])
  }
  await db.query('insert into instagram_private_reply_deliveries(workspace_id,social_account_id,comment_id,status) values($1,$2,$3,$4)',
    [scope.workspace_id, scope.social_account_id, commentId, opts.deliveryStatus ?? 'failed'])
  return { runId, commentId, commenterId, username, createdAt }
}

async function preview(workspaceId = workspace): Promise<PreviewRow[]> {
  return (await db.query('select * from preview_outage_recovery($1)', [workspaceId])).rows
}
const rowsFor = (rows: PreviewRow[], runId: string) => rows.filter(row => row.run_id === runId)
const decisionOf = (rows: PreviewRow[], runId: string) => rowsFor(rows, runId)[0]?.decision
async function decide(runId: string, decision: string) {
  await db.query('insert into automation_outage_recovery_decisions(workspace_id,run_id,decision) values($1,$2,$3)', [workspace, runId, decision])
}

describe('outage recovery preview', () => {
  it('lists a connection failure from before the reconnect as replay', async () => {
    const run = await seedFailedCommentRun()
    expect(rowsFor(await preview(), run.runId)).toEqual([expect.objectContaining({
      automation_id: automation, automation_name: 'Reel giveaway', trigger_type: 'trigger_new_comment',
      username: run.username, subject_id: run.commenterId, comment_id: run.commentId, failed_at: run.createdAt,
      decision: 'replay', acknowledged: false,
    })])
  })

  it('matches the expired-token error by Graph code 190 too', async () => {
    const run = await seedFailedCommentRun({ errorMessage: 'Some other text' })
    expect(decisionOf(await preview(), run.runId)).toBeUndefined()
    await db.query(`update automation_node_runs set output='{"meta_error":{"code":190}}' where run_id=$1 and node_type='action_private_reply'`, [run.runId])
    expect(decisionOf(await preview(), run.runId)).toBe('replay')
  })

  it('ignores failures after the current token was issued', async () => {
    const run = await seedFailedCommentRun({ createdAt: new Date() })
    expect(decisionOf(await preview(), run.runId)).toBeUndefined()
  })

  it('shows nothing while the account still needs a reconnect', async () => {
    const run = await seedFailedCommentRun()
    expect(decisionOf(await preview(), run.runId)).toBe('replay')
    await db.query(`update social_accounts set metadata=metadata||'{"reconnect_required":true}' where id=$1`, [account])
    try {
      expect(await preview()).toEqual([])
    } finally {
      await db.query("update social_accounts set metadata=metadata-'reconnect_required' where id=$1", [account])
    }
  })

  it('a malformed token_issued_at gives no rows instead of an error', async () => {
    const run = await seedFailedCommentRun()
    expect(decisionOf(await preview(), run.runId)).toBe('replay')
    const { rows: [{ issued }] } = await db.query("select metadata->'token_issued_at' as issued from social_accounts where id=$1", [account])
    await db.query(`update social_accounts set metadata=metadata||'{"token_issued_at":"not a date"}' where id=$1`, [account])
    try {
      expect(await preview()).toEqual([])
    } finally {
      await db.query("update social_accounts set metadata=jsonb_set(metadata,'{token_issued_at}',$2::jsonb) where id=$1", [account, JSON.stringify(issued)])
    }
    // reconnect_required is read the same way: only absent, null or false is healthy.
    const setReconnect = (value: unknown) => db.query("update social_accounts set metadata=jsonb_set(metadata,'{reconnect_required}',$2::jsonb) where id=$1", [account, JSON.stringify(value)])
    try {
      for (const value of [false, null]) {
        await setReconnect(value)
        expect(decisionOf(await preview(), run.runId)).toBe('replay')
      }
      for (const value of ['yes', 1, 'TRUE']) {
        await setReconnect(value)
        expect(await preview()).toEqual([])
      }
    } finally {
      await db.query("update social_accounts set metadata=metadata-'reconnect_required' where id=$1", [account])
    }
  })

  it('ignores failures that were not connection errors', async () => {
    const run = await seedFailedCommentRun({ errorMessage: 'AI provider timeout' })
    expect(decisionOf(await preview(), run.runId)).toBeUndefined()
  })

  it('marks runs with a completed reply or DM node as manual_partial', async () => {
    const run = await seedFailedCommentRun({ completedNodeTypes: ['action_reply_comment'] })
    expect(decisionOf(await preview(), run.runId)).toBe('manual_partial')
  })

  it('marks runs where another side-effect node completed as manual_other_action', async () => {
    const email = await seedFailedCommentRun({ completedNodeTypes: ['action_send_email'] })
    const harmless = await seedFailedCommentRun({ completedNodeTypes: ['action_ai_response', 'action_condition'] })
    const rows = await preview()
    expect(decisionOf(rows, email.runId)).toBe('manual_other_action')
    expect(decisionOf(rows, harmless.runId)).toBe('replay')
  })

  it('lists failed follower-gate runs from the outage as manual_follower_gate', async () => {
    const runId = randomUUID(), senderId = `sender-${randomUUID()}`
    await db.query(`insert into automation_runs(id,workspace_id,automation_id,status,trigger_type,trigger_context,created_at)
      values($1,$2,$3,'failed','trigger_new_message',$4,$5)`,
    [runId, workspace, automation, JSON.stringify({ sender_id: senderId, message_id: `message-${randomUUID()}`, message_text: 'windock' }), hoursAgo(48)])
    await db.query(`insert into automation_node_runs(workspace_id,automation_id,run_id,node_id,node_type,status,error_message)
      values($1,$2,$3,'send-dm','action_send_dm','failed','Error validating access token')`, [workspace, automation, runId])
    expect(rowsFor(await preview(), runId)).toEqual([expect.objectContaining({
      trigger_type: 'trigger_new_message', decision: 'manual_follower_gate',
      subject_id: senderId, username: senderId, comment_id: null, acknowledged: false,
    })])
  })

  it('reports already_delivered when the person got the DM in another run or via the campaign resource', async () => {
    const viaRun = await seedFailedCommentRun()
    await db.query(`insert into automation_runs(workspace_id,automation_id,status,trigger_type,trigger_context,dms_sent_count)
      values($1,$2,'completed','trigger_new_comment',$3,1)`,
    [workspace, automation, JSON.stringify({ comment_id: `comment-${randomUUID()}`, commenter_id: viaRun.commenterId })])
    const viaCampaign = await seedFailedCommentRun()
    await db.query(`insert into instagram_campaign_deliveries(workspace_id,social_account_id,campaign_id,kind,subject_id,status)
      values($1,$2,$3,'resource',$4,'sent')`, [workspace, account, automation, viaCampaign.commenterId])
    const rows = await preview()
    expect(decisionOf(rows, viaRun.runId)).toBe('already_delivered')
    expect(decisionOf(rows, viaCampaign.runId)).toBe('already_delivered')
  })

  it('a failed run that already sent a DM counts as served', async () => {
    const run = await seedFailedCommentRun()
    expect(decisionOf(await preview(), run.runId)).toBe('replay')
    await db.query(`insert into automation_runs(workspace_id,automation_id,status,trigger_type,trigger_context,dms_sent_count)
      values($1,$2,'failed','trigger_new_comment',$3,1)`,
    [workspace, automation, JSON.stringify({ comment_id: `comment-${randomUUID()}`, commenter_id: run.commenterId })])
    expect(decisionOf(await preview(), run.runId)).toBe('already_delivered')
  })

  it('keeps only the newest comment per person per automation', async () => {
    const commenterId = `commenter-${randomUUID()}`
    const older = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(50) })
    const newer = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(30) })
    const rows = await preview()
    expect(decisionOf(rows, newer.runId)).toBe('replay')
    expect(decisionOf(rows, older.runId)).toBe('older_comment')
  })

  it('an older comment never moves up after the newest one is queued or replayed', async () => {
    const commenterId = `commenter-${randomUUID()}`
    const older = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(50) })
    const newest = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(30) })
    await db.query(`insert into automation_runs(workspace_id,automation_id,status,trigger_type,trigger_context)
      select workspace_id,automation_id,'queued',trigger_type,trigger_context||jsonb_build_object('replay_of',id::text)
      from automation_runs where id=$1`, [newest.runId])
    const queued = await preview()
    expect(queued.filter(row => row.subject_id === commenterId && row.decision === 'replay')).toEqual([])
    expect(decisionOf(queued, older.runId)).toBe('older_comment')
    expect(rowsFor(queued, newest.runId)).toEqual([])
    // The replay claims the comment's delivery, which moves the original off 'replay'.
    await db.query("update instagram_private_reply_deliveries set status='sent' where comment_id=$1", [newest.commentId])
    const replayed = await preview()
    expect(replayed.filter(row => row.subject_id === commenterId && row.decision === 'replay')).toEqual([])
    expect(decisionOf(replayed, older.runId)).toBe('older_comment')
  })

  it('an older comment never moves up after the newest one is excluded', async () => {
    const commenterId = `commenter-${randomUUID()}`
    const older = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(50) })
    const newest = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(30) })
    await decide(newest.runId, 'excluded')
    const rows = await preview()
    expect(rows.filter(row => row.subject_id === commenterId && row.decision === 'replay')).toEqual([])
    expect(decisionOf(rows, older.runId)).toBe('older_comment')
    expect(rowsFor(rows, newest.runId)).toEqual([])
  })

  it('a newer manual_partial comment hides the older replay comment', async () => {
    const commenterId = `commenter-${randomUUID()}`
    const older = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(50) })
    const newer = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(30), completedNodeTypes: ['action_reply_comment'] })
    const undecided = await preview()
    expect(undecided.filter(row => row.subject_id === commenterId && row.decision === 'replay')).toEqual([])
    expect(decisionOf(undecided, newer.runId)).toBe('manual_partial')
    expect(decisionOf(undecided, older.runId)).toBe('older_comment')
    // Still hidden once the manual row is marked done and drops out itself.
    await decide(newer.runId, 'handled_manually')
    const handled = await preview()
    expect(handled.filter(row => row.subject_id === commenterId && row.decision === 'replay')).toEqual([])
    expect(rowsFor(handled, newer.runId)).toEqual([])
    expect(decisionOf(handled, older.runId)).toBe('older_comment')
  })

  it('a newer replay comment hides an older manual_partial comment', async () => {
    const commenterId = `commenter-${randomUUID()}`
    // The older run posted its public reply, but no DM went out.
    const older = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(50), completedNodeTypes: ['action_reply_comment'] })
    const newer = await seedFailedCommentRun({ commenterId, createdAt: hoursAgo(30) })
    const rows = (await preview()).filter(row => row.subject_id === commenterId)
    expect(rows.filter(row => row.decision !== 'older_comment')).toEqual([expect.objectContaining({ run_id: newer.runId, decision: 'replay' })])
    expect(decisionOf(rows, older.runId)).toBe('older_comment')
  })

  it('reports too_late after 6 days 22 hours and drops runs older than 7 days', async () => {
    const late = await seedFailedCommentRun({ createdAt: hoursAgo(6 * 24 + 23) })
    const expired = await seedFailedCommentRun({ createdAt: hoursAgo(7 * 24 + 1) })
    const rows = await preview()
    expect(decisionOf(rows, late.runId)).toBe('too_late')
    expect(rowsFor(rows, expired.runId)).toEqual([])
  })

  it('reports comment_unavailable when the delivery is not failed', async () => {
    const run = await seedFailedCommentRun({ deliveryStatus: 'sent' })
    expect(decisionOf(await preview(), run.runId)).toBe('comment_unavailable')
  })

  it('reports automation_paused for inactive automations', async () => {
    const paused = randomUUID()
    await insertAutomation(paused, workspace, account, false)
    const run = await seedFailedCommentRun({ automationId: paused })
    expect(decisionOf(await preview(), run.runId)).toBe('automation_paused')
  })

  it('never lists replay runs or originals that were already replayed', async () => {
    const original = await seedFailedCommentRun()
    expect(decisionOf(await preview(), original.runId)).toBe('replay')
    // A replay that itself failed on the connection error, before the reconnect.
    const replay = await seedFailedCommentRun()
    await db.query("update automation_runs set trigger_context=trigger_context||jsonb_build_object('replay_of',$1::text) where id=$2", [original.runId, replay.runId])
    const rows = await preview()
    expect(rowsFor(rows, replay.runId)).toEqual([])
    expect(rowsFor(rows, original.runId)).toEqual([])
  })

  it('leaves out runs with a queued, excluded or handled decision and keeps dismissed manual rows as acknowledged', async () => {
    const hidden: string[] = []
    for (const decision of ['queued', 'excluded', 'handled_manually']) {
      const run = await seedFailedCommentRun()
      await decide(run.runId, decision)
      hidden.push(run.runId)
    }
    const partial = await seedFailedCommentRun({ completedNodeTypes: ['action_reply_comment'] })
    const replay = await seedFailedCommentRun()
    await decide(partial.runId, 'dismissed')
    await decide(replay.runId, 'dismissed')
    const rows = await preview()
    for (const runId of hidden) expect(rowsFor(rows, runId)).toEqual([])
    expect(rowsFor(rows, partial.runId)).toEqual([expect.objectContaining({ decision: 'manual_partial', acknowledged: true })])
    expect(rowsFor(rows, replay.runId)).toEqual([])
  })

  it("never returns another workspace's runs", async () => {
    const otherWorkspace = randomUUID(), otherAccount = randomUUID(), otherAutomation = randomUUID()
    await db.query('insert into workspaces(id) values($1)', [otherWorkspace])
    await insertHealthyAccount(otherAccount, otherWorkspace)
    await insertAutomation(otherAutomation, otherWorkspace, otherAccount)
    const foreign = await seedFailedCommentRun({ automationId: otherAutomation })
    expect(decisionOf(await preview(otherWorkspace), foreign.runId)).toBe('replay')
    expect(rowsFor(await preview(), foreign.runId)).toEqual([])
  })

  it('keeps the recovery functions service-only', async () => {
    for (const fn of ['preview_outage_recovery(uuid)', 'is_instagram_connection_failure(text,jsonb)', 'outage_recovery_person_served(uuid,uuid,text,uuid)']) {
      const { rows: [privileges] } = await db.query(`select has_function_privilege('authenticated',$1::text,'execute') as authenticated,
        has_function_privilege('anon',$1::text,'execute') as anon, has_function_privilege('service_role',$1::text,'execute') as service_role`, [fn])
      expect({ fn, ...privileges }).toEqual({ fn, authenticated: false, anon: false, service_role: true })
    }
  })
})
