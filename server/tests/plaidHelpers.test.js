const {
  isLiability, tallyTypeFor, signedBalance, reconciledInitialBalance,
  categoryForPfc, isTransferLike, normalizePayee, pairTransfers,
} = require('../lib/plaidHelpers');

describe('tallyTypeFor', () => {
  test('maps Plaid loans to loan, not checking', () => {
    expect(tallyTypeFor({ type: 'loan', subtype: 'mortgage' })).toBe('loan');
    expect(tallyTypeFor({ type: 'loan', subtype: 'home equity' })).toBe('loan');
  });
  test('maps the other Plaid types', () => {
    expect(tallyTypeFor({ type: 'credit', subtype: 'credit card' })).toBe('credit');
    expect(tallyTypeFor({ type: 'depository', subtype: 'checking' })).toBe('checking');
    expect(tallyTypeFor({ type: 'depository', subtype: 'savings' })).toBe('savings');
    expect(tallyTypeFor({ type: 'depository', subtype: 'money market' })).toBe('savings');
    expect(tallyTypeFor({ type: 'investment', subtype: '401k' })).toBe('investment');
  });
  test('isLiability covers credit and loan only', () => {
    expect(isLiability('credit')).toBe(true);
    expect(isLiability('loan')).toBe(true);
    expect(isLiability('checking')).toBe(false);
    expect(isLiability('investment')).toBe(false);
  });
});

describe('signedBalance', () => {
  test('money owed is negative', () => {
    expect(signedBalance({ type: 'loan', balances: { current: 690000 } })).toBe(-690000);
    expect(signedBalance({ type: 'credit', balances: { current: 975.07 } })).toBe(-975.07);
  });
  test('money held is positive', () => {
    expect(signedBalance({ type: 'depository', subtype: 'checking', balances: { current: 412.5 } })).toBe(412.5);
  });
  test('missing balance is null', () => {
    expect(signedBalance({ type: 'depository', balances: { current: null } })).toBeNull();
  });
});

describe('reconciledInitialBalance', () => {
  test('backfilled history no longer double counts', () => {
    // Bank says $400 today; Plaid backfilled +$10,300 of history after the link.
    const init = reconciledInitialBalance(400, 10300);
    expect(init + 10300).toBeCloseTo(400, 2);
  });
  test('works for liabilities', () => {
    const init = reconciledInitialBalance(-1000, -250);
    expect(init + -250).toBeCloseTo(-1000, 2);
  });
});

describe('categoryForPfc', () => {
  const cats = [
    { id: 1, name: 'Groceries' }, { id: 2, name: 'Dining Out' },
    { id: 3, name: 'Gasoline' }, { id: 4, name: 'Utilities' },
  ];
  test('uses the detailed mapping first', () => {
    expect(categoryForPfc({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' }, cats)).toBe(1);
    expect(categoryForPfc({ primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_GAS' }, cats)).toBe(3);
  });
  test('falls back to the primary mapping', () => {
    expect(categoryForPfc({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_UNKNOWN_THING' }, cats)).toBe(2);
  });
  test('is case-insensitive on the user category name', () => {
    expect(categoryForPfc({ primary: 'RENT_AND_UTILITIES', detailed: 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY' },
      [{ id: 9, name: 'utilities' }])).toBe(9);
  });
  test('never categorizes transfers', () => {
    expect(categoryForPfc({ primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_ACCOUNT_TRANSFER' }, cats)).toBeNull();
    expect(categoryForPfc({ primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' }, cats)).toBeNull();
  });
  test('income only maps to income categories', () => {
    const typed = [{ id: 5, name: 'Gross Pay', type: 'expense' }, { id: 6, name: 'Salary', type: 'income' }];
    expect(categoryForPfc({ primary: 'INCOME', detailed: 'INCOME_WAGES' }, typed)).toBe(6);
    expect(categoryForPfc({ primary: 'INCOME', detailed: 'INCOME_WAGES' }, [typed[0]])).toBeNull();
  });
  test('returns null when the user has no matching category', () => {
    expect(categoryForPfc({ primary: 'TRAVEL', detailed: 'TRAVEL_FLIGHTS' }, cats)).toBeNull();
    expect(categoryForPfc(null, cats)).toBeNull();
  });
});

describe('isTransferLike', () => {
  test('recognises Plaid transfer categories', () => {
    expect(isTransferLike('TRANSFER_IN_ACCOUNT_TRANSFER')).toBe(true);
    expect(isTransferLike('LOAN_PAYMENTS_CREDIT_CARD_PAYMENT')).toBe(true);
    expect(isTransferLike('FOOD_AND_DRINK_GROCERIES', 'Market Basket')).toBe(false);
  });
  test('recognises bank transfer wording when no Plaid category is stored', () => {
    expect(isTransferLike(null, 'Online Banking transfer to CHK 1234 Confirmation# 99')).toBe(true);
    expect(isTransferLike(null, 'PAYMENT FROM CHK 1234 CONF#abc')).toBe(true);
    expect(isTransferLike(null, 'Online Banking payment to CRD 5678 Confirmation# 1')).toBe(true);
    expect(isTransferLike(null, 'ONLINE ADVANCE:CHK 1234')).toBe(true);
    expect(isTransferLike(null, 'Eversource')).toBe(false);
  });
});

describe('normalizePayee', () => {
  test('strips confirmation numbers and punctuation', () => {
    expect(normalizePayee('MASS INST DES:PAYROLL ID:XXXXX12Y3 INDN:V'))
      .toBe(normalizePayee('MASS INST DES:PAYROLL ID:XXXXX98Y3 INDN:V'));
    expect(normalizePayee('Check 1510')).toBe('check');
  });
});

describe('pairTransfers', () => {
  const row = (id, account_id, date, amount, transferLike = true) => ({ id, account_id, date, amount, transferLike });

  test('pairs opposite amounts in different accounts', () => {
    const pairs = pairTransfers([
      row(1, 10, '2026-11-02', -1500), row(2, 20, '2026-11-03', 1500),
    ]);
    expect(pairs).toEqual([[1, 2]]);
  });
  test('ignores same account, different amounts, and far-apart dates', () => {
    expect(pairTransfers([row(1, 10, '2026-11-02', -50), row(2, 10, '2026-11-02', 50)])).toEqual([]);
    expect(pairTransfers([row(1, 10, '2026-11-02', -50), row(2, 20, '2026-11-02', 49.99)])).toEqual([]);
    expect(pairTransfers([row(1, 10, '2026-11-02', -50), row(2, 20, '2026-11-20', 50)])).toEqual([]);
  });
  test('needs at least one leg to look like a transfer', () => {
    expect(pairTransfers([row(1, 10, '2026-11-02', -20, false), row(2, 20, '2026-11-02', 20, false)])).toEqual([]);
    expect(pairTransfers([row(1, 10, '2026-11-02', -20, true), row(2, 20, '2026-11-02', 20, false)])).toEqual([[1, 2]]);
  });
  test('each leg pairs once, closest date wins', () => {
    const pairs = pairTransfers([
      row(1, 10, '2026-11-01', -100),
      row(2, 20, '2026-11-04', 100),
      row(3, 30, '2026-11-01', 100),
    ]);
    expect(pairs).toEqual([[1, 3]]);
  });
});
