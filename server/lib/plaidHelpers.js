// Pure helpers for turning Plaid data into Tally's model. No DB or network
// access here, so everything in this file is unit-tested in tests/plaidHelpers.test.js.

// Tally account types that hold money owed rather than money held.
const LIABILITY_TYPES = ['credit', 'loan'];
const isLiability = type => LIABILITY_TYPES.includes(type);

// Map a Plaid account ({ type, subtype }) to a Tally account type.
// Plaid types: depository, credit, loan, investment, brokerage, other.
function tallyTypeFor(pa) {
  if (pa.type === 'credit') return 'credit';
  if (pa.type === 'loan') return 'loan';
  if (pa.type === 'investment' || pa.type === 'brokerage') return 'investment';
  if (pa.subtype === 'savings' || pa.subtype === 'money market' || pa.subtype === 'cd') return 'savings';
  return 'checking';
}

// Plaid reports balances.current as a positive number for both money held
// (depository, investment) and money owed (credit, loan). Tally stores a
// liability as a negative balance, so flip the sign for credit and loan.
function signedBalance(pa) {
  const current = pa.balances?.current;
  if (current === null || current === undefined) return null;
  const n = Number(current);
  return isLiability(tallyTypeFor(pa)) ? -n : n;
}

// initial_balance is "whatever makes initial_balance + SUM(transactions) equal
// the bank's balance today". Recomputing it after every sync keeps balances
// right no matter how much history Plaid backfills after the account was linked.
function reconciledInitialBalance(signedCurrent, txnSum) {
  return Math.round((Number(signedCurrent) - Number(txnSum || 0)) * 100) / 100;
}

// ── Plaid personal_finance_category → Tally category ──────────────────────────
// Plaid tags every transaction with a category (primary + detailed). Tally
// categories are user-defined, so each Plaid category maps to a list of likely
// names; the first one the user actually has wins. Nothing is ever created.
const PFC_DETAILED = {
  FOOD_AND_DRINK_GROCERIES:                 ['Groceries', 'Food'],
  FOOD_AND_DRINK_RESTAURANT:                ['Dining Out', 'Restaurants', 'Food'],
  FOOD_AND_DRINK_FAST_FOOD:                 ['Take Out', 'Fast Food', 'Dining Out'],
  FOOD_AND_DRINK_COFFEE:                    ['Coffee Take Out', 'Coffee', 'Dining Out'],
  FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR:      ['Booze', 'Alcohol', 'Bar'],
  FOOD_AND_DRINK_OTHER_FOOD_AND_DRINK:      ['Dining Out', 'Food'],
  FOOD_AND_DRINK_VENDING_MACHINES:          ['Take Out', 'Food'],
  TRANSPORTATION_GAS:                       ['Gasoline', 'Gas'],
  TRANSPORTATION_PARKING:                   ['Parking', 'Automobile'],
  TRANSPORTATION_PUBLIC_TRANSIT:            ['Public Transportation'],
  TRANSPORTATION_TAXIS_AND_RIDE_SHARES:     ['Taxi', 'Public Transportation'],
  TRANSPORTATION_TOLLS:                     ['Tolls', 'Automobile'],
  RENT_AND_UTILITIES_GAS_AND_ELECTRICITY:   ['Utilities', 'Electric', 'Electricity'],
  RENT_AND_UTILITIES_WATER:                 ['Water', 'Utilities'],
  RENT_AND_UTILITIES_SEWAGE_AND_WASTE_MANAGEMENT: ['Trash', 'Utilities'],
  RENT_AND_UTILITIES_INTERNET_AND_CABLE:    ['Cable', 'Internet', 'Utilities'],
  RENT_AND_UTILITIES_TELEPHONE:             ['Phone', 'Telephone', 'Cell Phone', 'Utilities'],
  RENT_AND_UTILITIES_RENT:                  ['Rent'],
  GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES: ['Clothing'],
  GENERAL_MERCHANDISE_ELECTRONICS:          ['Electronics'],
  GENERAL_MERCHANDISE_BOOKSTORES_AND_NEWSSTANDS: ['Books'],
  GENERAL_MERCHANDISE_PET_SUPPLIES:         ['Pets', 'Cats'],
  GENERAL_MERCHANDISE_OFFICE_SUPPLIES:      ['Supplies', 'Home Office'],
  GENERAL_MERCHANDISE_GIFTS_AND_NOVELTIES:  ['Gifts'],
  GENERAL_MERCHANDISE_TOBACCO_AND_VAPE:     ['Cigarettes', 'Tobacco'],
  HOME_IMPROVEMENT_HARDWARE:                ['Home Improvement'],
  HOME_IMPROVEMENT_REPAIR_AND_MAINTENANCE:  ['Home Improvement', 'House'],
  HOME_IMPROVEMENT_FURNITURE:               ['Furnishings'],
  MEDICAL_PHARMACIES_AND_SUPPLEMENTS:       ['Pharmacy', 'Prescriptions', 'Healthcare'],
  MEDICAL_PRIMARY_CARE:                     ['Copay', 'Healthcare', 'Medical'],
  MEDICAL_DENTAL_CARE:                      ['Dentist', 'Healthcare'],
  MEDICAL_EYE_CARE:                         ['Eye Care', 'Healthcare'],
  PERSONAL_CARE_HAIR_AND_BEAUTY:            ['Hair Cut', 'Personal Care'],
  PERSONAL_CARE_LAUNDRY_AND_DRY_CLEANING:   ['Dry Cleaning', 'Cleaners'],
  PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS:   ['Gym', 'Health Club', 'Personal Care'],
  ENTERTAINMENT_TV_AND_MOVIES:              ['Streaming', 'Entertainment'],
  ENTERTAINMENT_MUSIC_AND_AUDIO:            ['Music', 'Entertainment'],
  ENTERTAINMENT_CASINOS_AND_GAMBLING:       ['Gambling Losses'],
  BANK_FEES_ATM_FEES:                       ['ATM Fee', 'Bank Fees'],
  BANK_FEES_INTEREST_CHARGE:                ['Interest', 'Finance Charge', 'Bank Fees'],
  BANK_FEES_OVERDRAFT_FEES:                 ['Bank Fees'],
  BANK_FEES_OTHER_BANK_FEES:                ['Bank Fees'],
  LOAN_PAYMENTS_MORTGAGE_PAYMENT:           ['Mortgage', 'Loan'],
  LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT:       ['Student Loan', 'Loan'],
  LOAN_PAYMENTS_CAR_PAYMENT:                ['Car Payment', 'Auto Loan', 'Loan'],
  LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT:      ['Loan'],
  INCOME_WAGES:                             ['Salary', 'Paycheck', 'Wages', 'Net Pay', 'Gross Pay'],
  INCOME_INTEREST_EARNED:                   ['Interest Income', 'Interest'],
  INCOME_DIVIDENDS:                         ['Dividends', 'Dividend Income'],
  GENERAL_SERVICES_CHILDCARE:               ['Childcare', 'Day Care'],
  GENERAL_SERVICES_INSURANCE:               ['Insurance'],
  GENERAL_SERVICES_AUTOMOTIVE:              ['Automobile', 'Car Maintenance'],
  GENERAL_SERVICES_EDUCATION:               ['Education'],
  GOVERNMENT_AND_NON_PROFIT_DONATIONS:      ['Charitable Donations'],
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT:    ['Property Tax', 'Taxes', 'Excise'],
  TRAVEL_FLIGHTS:                           ['Travel', 'Vacation'],
  TRAVEL_LODGING:                           ['Travel', 'Vacation', 'Hotel'],
  TRAVEL_RENTAL_CARS:                       ['Travel', 'Vacation'],
};
const PFC_PRIMARY = {
  FOOD_AND_DRINK:      ['Dining Out', 'Food'],
  ENTERTAINMENT:       ['Entertainment'],
  GENERAL_MERCHANDISE: ['Shopping', 'Household', 'Miscellaneous'],
  HOME_IMPROVEMENT:    ['Home Improvement'],
  MEDICAL:             ['Healthcare', 'Medical', 'Copay'],
  PERSONAL_CARE:       ['Personal Care'],
  RENT_AND_UTILITIES:  ['Utilities'],
  TRANSPORTATION:      ['Automobile', 'Transportation'],
  TRAVEL:              ['Travel', 'Vacation'],
  BANK_FEES:           ['Bank Fees', 'Fees'],
  GENERAL_SERVICES:    ['Services-Memberships', 'Services'],
  INCOME:              ['Other Income', 'Income'],
};

// Plaid categories that mean money moving between the user's own accounts.
// These get paired up as transfers instead of being given a spending category.
const TRANSFER_PFC = /^(TRANSFER_IN|TRANSFER_OUT|LOAN_PAYMENTS_CREDIT_CARD_PAYMENT)/;
// Payee/memo text that means the same thing, for rows synced before the Plaid
// category was stored.
const TRANSFER_TEXT = /transfer (to|from)|payment from (chk|sav|loc)|payment to crd|online advance|payment applied to|recurring from chk|a2a xfer/i;

function isTransferLike(pfcDetailed, payee, memo) {
  if (pfcDetailed && TRANSFER_PFC.test(pfcDetailed)) return true;
  return TRANSFER_TEXT.test(`${payee || ''} ${memo || ''}`);
}

// categories: [{ id, name, type? }] for this user. Returns a category id or null.
// When a category has a type, money in only maps to 'income' categories and
// money out only to 'expense' ones.
function categoryForPfc(pfc, categories) {
  if (!pfc || !pfc.detailed) return null;
  if (TRANSFER_PFC.test(pfc.detailed)) return null;
  const wanted = pfc.detailed.startsWith('INCOME') ? 'income' : 'expense';
  const byName = new Map(categories
    .filter(c => !c.type || c.type === wanted)
    .map(c => [c.name.toLowerCase(), c.id]));
  const candidates = [...(PFC_DETAILED[pfc.detailed] || []), ...(PFC_PRIMARY[pfc.primary] || [])];
  for (const name of candidates) {
    const id = byName.get(name.toLowerCase());
    if (id) return id;
  }
  return null;
}

// Payees from banks often carry confirmation numbers and dates that differ on
// every row ("Online Banking payment to CRD 1234 Confirmation# 9876"). Strip
// digits and punctuation so history lookups can match them.
function normalizePayee(p) {
  return String(p || '').toLowerCase().replace(/[0-9#*]+/g, ' ').replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Pair transfer legs. rows: [{ id, account_id, date (YYYY-MM-DD), amount, transferLike }]
// Two rows pair when they're in different accounts, the amounts cancel out,
// they're within maxDays of each other, and at least one looks like a transfer.
// Each row pairs at most once; the closest dates win. Returns [[outId, inId], ...].
function pairTransfers(rows, maxDays = 4) {
  const day = d => Math.round(new Date(`${String(d).slice(0, 10)}T00:00:00Z`).getTime() / 86400000);
  const outs = rows.filter(r => Number(r.amount) < 0);
  const ins  = rows.filter(r => Number(r.amount) > 0);
  const candidates = [];
  for (const o of outs) {
    for (const i of ins) {
      if (o.account_id === i.account_id) continue;
      if (Math.round(Number(o.amount) * 100) !== -Math.round(Number(i.amount) * 100)) continue;
      const gap = Math.abs(day(o.date) - day(i.date));
      if (gap > maxDays) continue;
      if (!o.transferLike && !i.transferLike) continue;
      candidates.push({ o: o.id, i: i.id, gap });
    }
  }
  candidates.sort((a, b) => a.gap - b.gap || a.o - b.o || a.i - b.i);
  const used = new Set();
  const pairs = [];
  for (const c of candidates) {
    if (used.has(c.o) || used.has(c.i)) continue;
    used.add(c.o); used.add(c.i);
    pairs.push([c.o, c.i]);
  }
  return pairs;
}

module.exports = {
  LIABILITY_TYPES, isLiability, tallyTypeFor, signedBalance, reconciledInitialBalance,
  categoryForPfc, isTransferLike, normalizePayee, pairTransfers,
};
