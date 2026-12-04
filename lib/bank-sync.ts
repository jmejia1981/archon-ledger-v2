import 'server-only'

/**
 * Storing feed data without duplicating a bank account the person already has.
 *
 * Plaid mints a fresh account_id for every Item. Link the same Chase login a
 * second time and the same real account arrives with a different external_id, so
 * the unique index on external_id cannot see the collision — it identifies an
 * account *within a connection*, not an account at a bank.
 *
 * That is not hypothetical. Four connections to one login produced the same
 * current account three times over, tripling Available Cash and putting 534
 * duplicate transactions and $200,829 of phantom spend into the review queue.
 *
 * So identity is taken from what the bank itself reports and what does not change
 * between connections: institution, last four digits, and type.
 */

/** The identity of a real account, independent of which connection delivered it. */
const identity = (institution: string | null, mask: string | null, type: string) =>
  `${(institution || '').toLowerCase()}|${mask || ''}|${type}`

export interface AccountRow {
  name: string
  institution: string | null
  mask: string | null
  account_type: string
  account_subtype: string | null
  current_balance: number
  available_balance: number | null
  currency: string
  balance_as_of: string
  source: string
  external_id: string
  plaid_item_id: string
  updated_at: string
  is_active?: boolean
}

/**
 * Writes accounts, reusing the row for an account already held.
 *
 * A reused row takes on the new connection's external_id and plaid_item_id, so
 * the newest link becomes the one that feeds it — and its transactions, and every
 * reconciliation decision made against them, stay attached.
 *
 * Matching by mask requires a mask. Where the feed does not supply one there is
 * nothing stable to match on, so the row is treated as new rather than guessed
 * at: a wrong merge silently fuses two real accounts, which is far worse than a
 * duplicate the person can see and remove.
 */
export async function storeAccounts(admin: any, rows: AccountRow[]) {
  if (rows.length === 0) return { inserted: 0, reused: 0, ids: new Map<string, string>() }

  const { data: existing, error } = await admin
    .from('bank_accounts')
    .select('id, institution, mask, account_type, external_id')
  if (error) throw error

  const byExternal = new Map<string, any>()
  const byIdentity = new Map<string, any>()
  for (const a of existing || []) {
    if (a.external_id) byExternal.set(a.external_id, a)
    if (a.mask) byIdentity.set(identity(a.institution, a.mask, a.account_type), a)
  }

  const ids = new Map<string, string>()
  let inserted = 0
  let reused = 0

  for (const row of rows) {
    const match =
      byExternal.get(row.external_id) ||
      (row.mask ? byIdentity.get(identity(row.institution, row.mask, row.account_type)) : undefined)

    if (match) {
      const { error: upErr } = await admin.from('bank_accounts').update(row).eq('id', match.id)
      if (upErr) throw upErr
      ids.set(row.external_id, match.id)
      reused += 1
    } else {
      const { data: created, error: insErr } = await admin
        .from('bank_accounts')
        .insert(row)
        .select('id')
        .single()
      if (insErr) throw insErr
      ids.set(row.external_id, created.id)
      byIdentity.set(identity(row.institution, row.mask, row.account_type), created)
      inserted += 1
    }
  }

  return { inserted, reused, ids }
}

export interface TxnRow {
  account_id: string
  date: string
  amount: number
  description: string | null
  category: string | null
  pending: boolean
  source: string
  external_id: string
}

/** What makes two feed lines the same real event, when their ids cannot be compared. */
const txnKey = (t: { account_id: string; date: string; amount: number; description: string | null }) =>
  `${t.account_id}|${t.date}|${Number(t.amount).toFixed(2)}|${(t.description || '').toLowerCase()}`

/**
 * Inserts only transactions not already held.
 *
 * Transaction ids are per-Item too, so re-linking re-delivers history the person
 * already has under ids that look new. External_id alone cannot tell the
 * difference, and a unique index on the content would be wrong in the other
 * direction: two $25 fares from the same driver on the same day are two real
 * payments, not a duplicate.
 *
 * So multiplicity is what is compared. If the feed sends three identical charges
 * and two are already stored, exactly one is inserted. Genuine repeats survive;
 * re-imported history does not.
 */
export async function insertNewTransactions(admin: any, rows: TxnRow[]) {
  if (rows.length === 0) return { inserted: 0, skipped: 0 }

  const accountIds = [...new Set(rows.map((r) => r.account_id))]
  const dates = rows.map((r) => r.date).sort()

  // Only the window the batch covers is read back, not the whole history.
  const { data: existing, error } = await admin
    .from('bank_transactions')
    .select('account_id, date, amount, description, external_id')
    .in('account_id', accountIds)
    .gte('date', dates[0])
    .lte('date', dates[dates.length - 1])
  if (error) throw error

  const have = new Map<string, number>()
  const seenExternal = new Set<string>()
  for (const e of existing || []) {
    have.set(txnKey(e), (have.get(txnKey(e)) || 0) + 1)
    if (e.external_id) seenExternal.add(e.external_id)
  }

  const toInsert: TxnRow[] = []
  let skipped = 0
  for (const row of rows) {
    // Same id means the same line from the same connection: an update, not a new
    // event. Left to the upsert below.
    if (seenExternal.has(row.external_id)) {
      toInsert.push(row)
      continue
    }
    const key = txnKey(row)
    const remaining = have.get(key) || 0
    if (remaining > 0) {
      have.set(key, remaining - 1)
      skipped += 1
      continue
    }
    toInsert.push(row)
  }

  if (toInsert.length > 0) {
    const { error: insErr } = await admin
      .from('bank_transactions')
      .upsert(toInsert, { onConflict: 'external_id' })
    if (insErr) throw insErr
  }

  return { inserted: toInsert.length, skipped }
}
