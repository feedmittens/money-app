#!/usr/bin/env node
// One-time repair after upgrading to the balance/transfer/category fixes.
//
// Re-pulls every Plaid connection's full history (the cursor is reset), which:
//   • stores Plaid's category on rows synced before that column existed,
//   • fills in a category on rows that still have none (never overwrites one you set),
//   • links transfers between your own accounts,
//   • recomputes every linked account's balance from the bank's current balance
//     and fixes loans that were saved as checking.
// Then runs the payee-history categorizer over whatever is still uncategorized.
//
// Safe to run more than once. Usage (on the server, from /opt/money-app/server):
//   node scripts/plaid-resync.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const pool = require('../pg');
const { syncUser } = require('../lib/plaidSync');
const { batchHistoryCategorize } = require('../lib/autocategorize');

(async () => {
  const users = (await pool.query('SELECT DISTINCT user_id FROM plaid_items')).rows.map(r => r.user_id);
  for (const userId of users) {
    await pool.query('UPDATE plaid_items SET cursor = NULL WHERE user_id = $1', [userId]);
    const result = await syncUser(userId);
    const categorized = await batchHistoryCategorize(userId);
    console.log(`user ${userId}: new=${result.added} transfersLinked=${result.transfersLinked} categorizedFromHistory=${categorized}`,
      JSON.stringify(result.institutions));
  }
  await pool.end();
})().catch(err => {
  console.error('plaid-resync failed:', err.response?.data || err.message);
  process.exit(1);
});
