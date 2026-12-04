import { NextResponse } from 'next/server'

import { plaidClient, requireUser, plaidErrorMessage } from '@/lib/plaid'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'

/**
 * What removing a connection would destroy.
 *
 * Asked for before the delete so the warning states real numbers rather than a
 * generic "this cannot be undone". Reconciliation decisions are the part worth
 * counting: balances and transactions come back on the next sync, but the
 * judgement of what each payment *was* does not.
 */
export async function GET(request: Request) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 })

  const itemId = new URL(request.url).searchParams.get('item')
  if (!itemId) return NextResponse.json({ error: 'Missing item.' }, { status: 400 })

  const admin = createAdminClient()
  const { data: accounts, error } = await admin
    .from('bank_accounts')
    .select('id, name, mask')
    .eq('plaid_item_id', itemId)
  if (error) {
    console.error('plaid/connection GET:', error.message)
    return NextResponse.json({ error: 'Could not read that connection.' }, { status: 500 })
  }

  const ids = (accounts || []).map((a: any) => a.id)
  let transactions = 0
  let decided = 0
  let booked = 0
  if (ids.length > 0) {
    const [all, withDecision, withExpense] = await Promise.all([
      admin.from('bank_transactions').select('id', { count: 'exact', head: true }).in('account_id', ids),
      admin.from('bank_transactions').select('id', { count: 'exact', head: true }).in('account_id', ids).not('matched_kind', 'is', null),
      admin.from('bank_transactions').select('id', { count: 'exact', head: true }).in('account_id', ids).like('matched_note', 'Expense created%'),
    ])
    transactions = all.count ?? 0
    decided = withDecision.count ?? 0
    booked = withExpense.count ?? 0
  }

  return NextResponse.json({
    accounts: (accounts || []).map((a: any) => ({ id: a.id, name: a.name, mask: a.mask })),
    transactions,
    decided,
    // Expenses already written stay in the books; only the link back to the bank
    // line is lost. Said plainly because the opposite assumption would be alarming.
    booked,
  })
}

/**
 * Removes a bank connection, at Plaid and here.
 *
 * Plaid is told first. An Item left behind there keeps the access token alive and
 * keeps counting against the plan's connected-account limit, so skipping that
 * step would quietly leak a live credential for an account the person believes
 * they disconnected.
 *
 * Expenses already created from these transactions are deliberately NOT deleted.
 * They are costs the person reviewed and booked; removing a bank connection is a
 * statement about a data feed, not a decision to un-spend money. The link back to
 * the bank line goes, the expense stays.
 */
export async function DELETE(request: Request) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 })

  let itemId: string | undefined
  let confirm = false
  try {
    const body = await request.json()
    itemId = body?.item
    confirm = body?.confirm === true
  } catch {
    return NextResponse.json({ error: 'Expected JSON with an item.' }, { status: 400 })
  }
  if (!itemId) return NextResponse.json({ error: 'Missing item.' }, { status: 400 })
  if (!confirm) {
    return NextResponse.json({ error: 'This removes the connection and its history. Confirm first.' }, { status: 400 })
  }

  const admin = createAdminClient()

  const { data: item, error: itemErr } = await admin
    .from('plaid_items')
    .select('id, access_token, institution_name')
    .eq('id', itemId)
    .single()
  if (itemErr || !item) {
    return NextResponse.json({ error: 'That connection no longer exists.' }, { status: 404 })
  }

  // Tell Plaid first. If this fails the local rows are left alone, so the
  // connection can be retried rather than becoming an orphan there with no row
  // here to find it by.
  try {
    await plaidClient().itemRemove({ access_token: item.access_token })
  } catch (err: any) {
    const msg = plaidErrorMessage(err)
    // An Item already gone at Plaid is not a failure — that is the desired state.
    if (!/ITEM_NOT_FOUND|INVALID_ACCESS_TOKEN/i.test(msg)) {
      console.error('plaid/connection DELETE: item remove failed:', msg)
      return NextResponse.json({ error: `Plaid refused to release the connection: ${msg}` }, { status: 502 })
    }
  }

  const { data: accounts } = await admin
    .from('bank_accounts')
    .select('id')
    .eq('plaid_item_id', item.id)
  const ids = (accounts || []).map((a: any) => a.id)

  let removedTransactions = 0
  if (ids.length > 0) {
    const { count } = await admin
      .from('bank_transactions')
      .select('id', { count: 'exact', head: true })
      .in('account_id', ids)
    removedTransactions = count ?? 0

    const { error: txErr } = await admin.from('bank_transactions').delete().in('account_id', ids)
    if (txErr) {
      console.error('plaid/connection DELETE: transactions:', txErr.message)
      return NextResponse.json({ error: 'Connection released at Plaid but its history could not be cleared.' }, { status: 500 })
    }
    const { error: accErr } = await admin.from('bank_accounts').delete().in('id', ids)
    if (accErr) {
      console.error('plaid/connection DELETE: accounts:', accErr.message)
      return NextResponse.json({ error: 'Connection released but its accounts could not be removed.' }, { status: 500 })
    }
  }

  const { error: delErr } = await admin.from('plaid_items').delete().eq('id', item.id)
  if (delErr) {
    console.error('plaid/connection DELETE: item row:', delErr.message)
    return NextResponse.json({ error: 'Accounts removed but the connection record remains.' }, { status: 500 })
  }

  return NextResponse.json({
    removed: true,
    institution: item.institution_name,
    accounts: ids.length,
    transactions: removedTransactions,
  })
}
