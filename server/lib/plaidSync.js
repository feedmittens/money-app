// Core Plaid sync logic, extracted so it can run both from the authenticated
// HTTP route (routes/plaid.js) and from a standalone cron script
// (scripts/auto-sync-plaid.js) without duplicating the transactionsSync loop.
const pool = require('../pg');
const { PlaidApi, PlaidEnvironments, Configuration } = require('plaid');
const { getHistoryCategory } = require('./autocategorize');
const {
  isLiability, tallyTypeFor, reconciledInitialBalance,
  categoryForPfc, isTransferLike, pairTransfers,
} = require('./plaidHelpers');

function getClient() {
  const { PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV } = process.env;
  if (!PLAID_CLIENT_ID || !PLAID_SECRET) {
    throw Object.assign(new Error('Plaid credentials not configured — set PLAID_CLIENT_ID and PLAID_SECRET in .env'), { status: 503 });
  }
  const env = PLAID_ENV === 'production' ? PlaidEnvironments.production
            : PLAID_ENV === 'development' ? PlaidEnvironments.development
            : PlaidEnvironments.sandbox;
  return new PlaidApi(new Configuration({
    basePath: env,
    baseOptions: { headers: { 'PLAID-CLIENT-ID': PLAID_CLIENT_ID, 'PLAID-SECRET': PLAID_SECRET } },
  }));
}

// Syncs every Plaid connection for one user. Returns { added, institutions }.
async function syncUser(userId) {
  const client = getClient();

  const items = (await pool.query(
    'SELECT id, access_token, cursor, institution_name FROM plaid_items WHERE user_id = $1',
    [userId]
  )).rows;

  if (!items.length) return { added: 0, institutions: [] };

  let totalAdded = 0;
  const institutions = [];
  const categories = (await pool.query(
    'SELECT id, name, type FROM categories WHERE user_id = $1', [userId]
  )).rows;

  for (const item of items) {
    let cursor  = item.cursor ?? undefined;
    let hasMore = true;
    let added   = 0;
    const acctMap = Object.fromEntries(
      (await pool.query(
        'SELECT plaid_account_id, account_id FROM plaid_accounts WHERE plaid_item_id = $1',
        [item.id]
      )).rows.map(r => [r.plaid_account_id, r.account_id])
    );

    while (hasMore) {
      const syncResp = await client.transactionsSync({ access_token: item.access_token, cursor });
      const { added: txAdded, modified: txModified, removed: txRemoved, next_cursor, has_more } = syncResp.data;

      for (const tx of txAdded) {
        const accountId = acctMap[tx.account_id];
        if (!accountId) continue;
        // Plaid: positive amount = money out (debit). Tally: negative = expense.
        const amount  = -(tx.amount);
        const payee   = tx.merchant_name || tx.name;
        const pfc     = tx.personal_finance_category || null;
        // Transfers between the user's own accounts get no spending category;
        // pairTransfersForUser links the two legs after the sync.
        const catId   = isTransferLike(pfc?.detailed, payee, tx.name)
          ? null
          : (await getHistoryCategory(userId, payee)) ?? categoryForPfc(pfc, categories);
        // On a re-sync of rows we already have, fill in the Plaid category and a
        // missing Tally category, but never overwrite a category the user chose.
        const r = await pool.query(
          `INSERT INTO transactions (user_id, account_id, date, payee, amount, memo, plaid_transaction_id, category_id, plaid_category)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (plaid_transaction_id) WHERE plaid_transaction_id IS NOT NULL
           DO UPDATE SET plaid_category = COALESCE(transactions.plaid_category, EXCLUDED.plaid_category),
                         category_id    = COALESCE(transactions.category_id, EXCLUDED.category_id)
           RETURNING (xmax = 0) AS inserted`,
          [userId, accountId, tx.date, payee, amount, tx.name, tx.transaction_id, catId, pfc?.detailed ?? null]
        );
        if (r.rows[0]?.inserted) added++;
      }

      for (const tx of txModified) {
        const accountId = acctMap[tx.account_id];
        if (!accountId) continue;
        const amount = -(tx.amount);
        await pool.query(
          `UPDATE transactions SET date=$1, payee=$2, amount=$3, memo=$4,
                  plaid_category = COALESCE($7, plaid_category)
           WHERE plaid_transaction_id=$5 AND user_id=$6`,
          [tx.date, tx.merchant_name || tx.name, amount, tx.name, tx.transaction_id, userId,
           tx.personal_finance_category?.detailed ?? null]
        );
      }

      for (const tx of txRemoved) {
        // Unlink a transfer peer first so it doesn't point at a deleted row.
        await pool.query(
          `UPDATE transactions SET transfer_account_id=NULL, transfer_peer_id=NULL
           WHERE user_id=$2 AND transfer_peer_id IN
             (SELECT id FROM transactions WHERE plaid_transaction_id=$1 AND user_id=$2)`,
          [tx.transaction_id, userId]
        );
        await pool.query(
          'DELETE FROM transactions WHERE plaid_transaction_id=$1 AND user_id=$2',
          [tx.transaction_id, userId]
        );
      }

      cursor  = next_cursor;
      hasMore = has_more;
    }

    await pool.query(
      'UPDATE plaid_items SET cursor=$1, last_synced=NOW() WHERE id=$2',
      [cursor, item.id]
    );

    // Balances come from the bank, not from adding up history. A failure here
    // shouldn't throw away the transactions we just synced.
    let balanceError = null;
    try {
      await reconcileItemBalances(client, item, userId);
    } catch (err) {
      balanceError = err.response?.data?.error_code || err.message;
      console.error(`Plaid balance refresh failed for item ${item.id}:`, balanceError);
    }

    totalAdded += added;
    institutions.push({ name: item.institution_name, added, ...(balanceError ? { balanceError } : {}) });
  }

  const transfersLinked = await pairTransfersForUser(userId);

  return { added: totalAdded, institutions, transfersLinked };
}

// Pull current balances from Plaid and set each linked account's
// initial_balance so that initial_balance + SUM(transactions) = the bank's
// balance. Also fixes the account type when Plaid says it's a loan or credit
// line but Tally has it as checking/savings (older links mapped loans to checking).
async function reconcileItemBalances(client, item, userId) {
  const resp = await client.accountsGet({ access_token: item.access_token });
  for (const pa of resp.data.accounts) {
    const link = (await pool.query(
      `SELECT pa.account_id, a.type
       FROM plaid_accounts pa JOIN accounts a ON a.id = pa.account_id
       WHERE pa.plaid_account_id = $1 AND pa.plaid_item_id = $2 AND a.user_id = $3`,
      [pa.account_id, item.id, userId]
    )).rows[0];
    if (!link) continue;

    const plaidType = tallyTypeFor(pa);
    const newType = isLiability(plaidType) && !isLiability(link.type) ? plaidType : link.type;
    // Sign follows the account's Tally type: a liability holds a negative balance.
    const current = pa.balances?.current;
    await pool.query(
      `UPDATE plaid_accounts SET plaid_type=$1, plaid_subtype=$2, current_balance=$3, balance_updated_at=NOW()
       WHERE plaid_account_id=$4`,
      [pa.type, pa.subtype, current ?? null, pa.account_id]
    );
    if (current === null || current === undefined) {
      if (newType !== link.type) {
        await pool.query('UPDATE accounts SET type=$1 WHERE id=$2 AND user_id=$3', [newType, link.account_id, userId]);
      }
      continue;
    }
    const signed = isLiability(newType) ? -Number(current) : Number(current);
    const sum = (await pool.query(
      'SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE account_id=$1 AND user_id=$2',
      [link.account_id, userId]
    )).rows[0].total;
    await pool.query(
      'UPDATE accounts SET type=$1, initial_balance=$2 WHERE id=$3 AND user_id=$4',
      [newType, reconciledInitialBalance(signed, sum), link.account_id, userId]
    );
  }
}

// Link the two legs of transfers between the user's own Plaid-synced accounts
// (checking → credit card payment, savings → checking, HELOC advance → checking)
// so reports don't count them as both spending and income. Categories are left
// alone: a leg the user categorized (e.g. a mortgage payment as "Mortgage") still
// counts as spending; uncategorized transfer legs drop out of the reports.
async function pairTransfersForUser(userId) {
  const rows = (await pool.query(
    `SELECT id, account_id, date::text AS date, amount, payee, memo, plaid_category
     FROM transactions
     WHERE user_id = $1 AND plaid_transaction_id IS NOT NULL
       AND transfer_peer_id IS NULL AND transfer_account_id IS NULL`,
    [userId]
  )).rows.map(r => ({ ...r, transferLike: isTransferLike(r.plaid_category, r.payee, r.memo) }));

  const pairs = pairTransfers(rows);
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  for (const [outId, inId] of pairs) {
    await pool.query(
      `UPDATE transactions SET transfer_account_id=$1, transfer_peer_id=$2 WHERE id=$3 AND user_id=$4`,
      [byId[inId].account_id, inId, outId, userId]
    );
    await pool.query(
      `UPDATE transactions SET transfer_account_id=$1, transfer_peer_id=$2 WHERE id=$3 AND user_id=$4`,
      [byId[outId].account_id, outId, inId, userId]
    );
  }
  return pairs.length;
}

module.exports = { syncUser, getClient, reconcileItemBalances, pairTransfersForUser };
