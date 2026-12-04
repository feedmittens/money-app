import { useState, useEffect, useCallback, useRef, Fragment } from 'react';
import type { Account, Attachment, Category, Transaction } from '../types';
import { isLiability } from '../types';
import type { TransactionPage } from '../api';
import SortTh from './SortTh';
import CategoryPicker from './CategoryPicker';
import ColumnPicker from './ColumnPicker';
import { useColumnPrefs } from '../hooks/useColumnPrefs';
import type { ColumnDef } from '../hooks/useColumnPrefs';
import { getTransactions, createTransaction, updateTransaction, deleteTransaction, getCategories,
         getPayees, getAttachments, addAttachment, deleteAttachment, createBill,
         getTransactionSplits } from '../api';

interface SplitFormRow {
  category_id: string;
  amount: string;
  memo: string;
}

const fmt = (n: number | string) =>
  Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });

const today = () => new Date().toISOString().slice(0, 10);

interface FormState {
  date: string;
  payee: string;
  category_id: string;
  payment: string;
  deposit: string;
  memo: string;
  tax_relevant: boolean;
  fsa_eligible: boolean;
  is_transfer: boolean;
  transfer_account_id: string;
  is_split: boolean;
  splits: SplitFormRow[];
}

const EMPTY_FORM: FormState = {
  date: today(),
  payee: '',
  category_id: '',
  payment: '',
  deposit: '',
  memo: '',
  tax_relevant: false,
  fsa_eligible: false,
  is_transfer: false,
  transfer_account_id: '',
  is_split: false,
  splits: [],
};

// The PUT /transactions/:id route does a full-record overwrite (date, payee,
// category_id, amount, memo, cleared, tax_relevant) — it does not merge
// partial updates server-side. Any inline edit that sends only the changed
// field would null out the rest (date/amount are NOT NULL columns, so this
// would actually throw a DB error rather than silently corrupt data, but
// either way it's wrong). Always build the full payload from the current row.
function txnPatchPayload(t: Transaction, changes: Partial<Record<string, unknown>>) {
  return {
    date:         String(t.date).slice(0, 10),
    payee:        t.payee,
    category_id:  t.category_id,
    amount:       t.amount,
    memo:         t.memo,
    cleared:      t.cleared,
    tax_relevant: t.tax_relevant,
    fsa_eligible: t.fsa_eligible,
    ...changes,
  };
}

const REGISTER_COLUMNS: ColumnDef[] = [
  { key: 'cleared', label: 'Cleared',   locked: true },
  { key: 'date',    label: 'Date',      locked: true },
  { key: 'payee',   label: 'Payee',     locked: true },
  { key: 'category',label: 'Category',  locked: true },
  { key: 'memo',    label: 'Memo',      default: true },
  { key: 'payment', label: 'Payment',   locked: true },
  { key: 'deposit', label: 'Deposit',   locked: true },
  { key: 'balance', label: 'Balance',   default: true },
  { key: 'actions', label: 'Actions',   locked: true },
];

interface Props {
  accountId: number;
  accounts: Account[];
  onBalanceChange: () => void;
  highlightTxnId?: number;
}

const PAGE_SIZE = 200;

export default function AccountRegister({ accountId, accounts, onBalanceChange, highlightTxnId }: Props) {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [total, setTotal]               = useState(0);
  const [page, setPage]                 = useState(1);
  const [categories, setCategories]     = useState<Category[]>([]);
  const [payees, setPayees]             = useState<string[]>([]);
  const [editId, setEditId]             = useState<number | null>(null);
  const [inlineCatEdit, setInlineCatEdit] = useState<number | null>(null);
  const [recurringTxn,  setRecurringTxn]   = useState<Transaction | null>(null);
  const [recurringFreq, setRecurringFreq]  = useState<'monthly' | 'quarterly' | 'weekly' | 'biweekly' | 'annual' | 'semimonthly' | 'custom'>('monthly');
  const [recurringDay2, setRecurringDay2]  = useState('15');
  const [recurringDays, setRecurringDays]  = useState('');
  const [form, setForm]                 = useState<FormState>(EMPTY_FORM);
  const [filterMonth, setFilterMonth]      = useState('');
  const [filterSearch, setFilterSearch]    = useState('');
  const [filterFsa, setFilterFsa]          = useState(false);
  const [filterHasAttach, setFilterHasAttach] = useState(false);
  const [expandedAttachRow, setExpandedAttachRow] = useState<{ id: number; list: Omit<Attachment,'data'>[] } | null>(null);
  const [loading, setLoading]              = useState(true);
  const [sortCol, setSortCol]           = useState('date');
  const [sortDir, setSortDir]           = useState<'asc' | 'desc'>('desc');
  const [attachments, setAttachments]   = useState<Omit<Attachment,'data'>[]>([]);
  const [attachErr, setAttachErr]       = useState('');
  const [inlineFieldEdit, setInlineFieldEdit] = useState<{ id: number; field: string } | null>(null);
  const { isVisible, toggle, reset } = useColumnPrefs('register', REGISTER_COLUMNS);
  const [quickAttachId, setQuickAttachId] = useState<number | null>(null);
  const payeeRef       = useRef<HTMLInputElement>(null);
  const fileRef        = useRef<HTMLInputElement>(null);
  const quickAttachRef = useRef<HTMLInputElement>(null);

  const account = accounts.find(a => a.id === accountId);
  const isCredit = isLiability(account?.type);
  const otherAccounts = accounts.filter(a => a.id !== accountId);
  const totalPages = Math.ceil(total / PAGE_SIZE);

  function handleSort(col: string) {
    if (col === sortCol) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
  }

  const sortedTransactions = [...transactions].sort((a, b) => {
    type TKey = keyof Transaction;
    const av = a[sortCol as TKey] as string | number ?? '';
    const bv = b[sortCol as TKey] as string | number ?? '';
    const ac = typeof av === 'string' ? av.toLowerCase() : av;
    const bc = typeof bv === 'string' ? bv.toLowerCase() : bv;
    return sortDir === 'asc' ? (ac < bc ? -1 : ac > bc ? 1 : 0) : (ac > bc ? -1 : ac < bc ? 1 : 0);
  });

  const load = useCallback(async (p = page) => {
    setLoading(true);
    const [result, cats, knownPayees]: [TransactionPage, Category[], string[]] = await Promise.all([
      getTransactions(accountId, {
        month: filterMonth || undefined,
        search: filterSearch || undefined,
        fsaOnly: filterFsa || undefined,
        hasAttachments: filterHasAttach || undefined,
      }, p, PAGE_SIZE),
      getCategories(),
      getPayees(),
    ]);
    setTransactions(result.transactions);
    setTotal(result.total);
    setCategories(cats);
    setPayees(knownPayees);
    setLoading(false);
  }, [accountId, filterMonth, filterSearch, filterFsa, filterHasAttach, page]);

  const [flashId, setFlashId] = useState<number | null>(null);

  useEffect(() => { load(); }, [load]);

  // After load, scroll to + flash the highlighted transaction if set
  useEffect(() => {
    if (loading || !highlightTxnId) return;
    const el = document.getElementById(`txn-${highlightTxnId}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlashId(highlightTxnId);
    const t = setTimeout(() => setFlashId(null), 2000);
    return () => clearTimeout(t);
  }, [loading, highlightTxnId]);

  // Reset form and page when switching accounts
  useEffect(() => {
    setEditId(null);
    setForm({ ...EMPTY_FORM, date: today() });
    setPage(1);
  }, [accountId]);

  // Reset page when any filter changes
  useEffect(() => { setPage(1); }, [filterMonth, filterSearch, filterFsa, filterHasAttach]);

  async function startEdit(t: Transaction) {
    if (t.transfer_peer_id) return; // transfers edited via delete + re-enter
    setEditId(t.id);

    let is_split = !!t.has_splits;
    let splits: SplitFormRow[] = [];
    if (t.has_splits) {
      const raw = await getTransactionSplits(t.id);
      splits = raw.map(s => ({
        category_id: s.category_id ? String(s.category_id) : '',
        amount: String(Math.abs(s.amount)),
        memo: s.memo,
      }));
    }

    setForm({
      date: String(t.date).slice(0, 10),
      payee: t.payee,
      category_id: t.category_id ? String(t.category_id) : '',
      payment: t.amount < 0 ? String(Math.abs(t.amount)) : '',
      deposit: t.amount > 0 ? String(t.amount) : '',
      memo: t.memo,
      tax_relevant: t.tax_relevant === 1,
      fsa_eligible: t.fsa_eligible ?? false,
      is_transfer: false,
      transfer_account_id: '',
      is_split,
      splits,
    });
    const att = await getAttachments(t.id);
    setAttachments(att);
    setAttachErr('');
    setTimeout(() => payeeRef.current?.focus(), 50);
  }

  function cancelEdit() {
    setEditId(null);
    setForm({ ...EMPTY_FORM, date: today() });
    setAttachments([]);
    setAttachErr('');
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const payment = parseFloat(form.payment) || 0;
    const deposit = parseFloat(form.deposit) || 0;
    const amount  = deposit > 0 ? deposit : -payment;
    const sign    = amount < 0 ? -1 : 1;

    if (form.is_split) {
      const splitSum = form.splits.reduce((s, r) => s + (parseFloat(r.amount) || 0), 0);
      const totalAmt = Math.abs(amount);
      if (Math.abs(splitSum - totalAmt) > 0.005) {
        alert(`Split lines total ${fmt(splitSum)} but transaction amount is ${fmt(totalAmt)}. Please adjust the split lines.`);
        return;
      }
    }

    if (form.is_transfer) {
      const targetId = parseInt(form.transfer_account_id);
      const targetAcct = accounts.find(a => a.id === targetId);
      const payee = amount < 0
        ? `Transfer to ${targetAcct?.name ?? 'account'}`
        : `Transfer from ${targetAcct?.name ?? 'account'}`;
      await createTransaction({
        account_id: accountId, date: form.date, payee, amount,
        memo: form.memo, cleared: 0, transfer_account_id: targetId,
      });
    } else if (form.is_split) {
      const splits = form.splits.map(s => ({
        category_id: s.category_id ? parseInt(s.category_id) : null,
        amount: (parseFloat(s.amount) || 0) * sign,
        memo: s.memo,
      }));
      if (editId) {
        await updateTransaction(editId, {
          date: form.date, payee: form.payee, amount, memo: form.memo,
          tax_relevant: form.tax_relevant ? 1 : 0, fsa_eligible: form.fsa_eligible, splits,
        });
      } else {
        await createTransaction({
          account_id: accountId, date: form.date, payee: form.payee, amount,
          memo: form.memo, tax_relevant: form.tax_relevant ? 1 : 0, fsa_eligible: form.fsa_eligible, splits,
        });
      }
    } else if (editId) {
      await updateTransaction(editId, {
        date: form.date, payee: form.payee,
        category_id: form.category_id ? parseInt(form.category_id) : null,
        amount, memo: form.memo, tax_relevant: form.tax_relevant ? 1 : 0, fsa_eligible: form.fsa_eligible,
        splits: [],
      });
    } else {
      await createTransaction({
        account_id: accountId, date: form.date, payee: form.payee,
        category_id: form.category_id ? parseInt(form.category_id) : null,
        amount, memo: form.memo, tax_relevant: form.tax_relevant ? 1 : 0, fsa_eligible: form.fsa_eligible,
      });
    }

    cancelEdit();
    await load(page);
    onBalanceChange();
  }

  async function handleDelete(id: number) {
    const txn = transactions.find(t => t.id === id);
    const msg = txn?.transfer_peer_id
      ? 'Delete this transfer? Both sides of the transfer will be removed.'
      : 'Delete this transaction?';
    if (!confirm(msg)) return;
    await deleteTransaction(id);
    if (editId === id) cancelEdit();
    await load(page);
    onBalanceChange();
  }

  async function handleAttachFile(e: React.ChangeEvent<HTMLInputElement>) {
    if (!editId || !e.target.files?.[0]) return;
    setAttachErr('');
    try {
      await addAttachment(editId, e.target.files[0]);
      const updated = await getAttachments(editId);
      setAttachments(updated);
    } catch (err: unknown) {
      setAttachErr((err as Error).message);
    }
    e.target.value = '';
  }

  async function handleDeleteAttachment(id: number) {
    if (!editId) return;
    await deleteAttachment(editId, id);
    setAttachments(await getAttachments(editId));
  }

  async function toggleAttachExpand(txnId: number) {
    if (expandedAttachRow?.id === txnId) { setExpandedAttachRow(null); return; }
    const list = await getAttachments(txnId);
    setExpandedAttachRow({ id: txnId, list });
  }

  async function handleQuickAttachFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !quickAttachId) return;
    try {
      await addAttachment(quickAttachId, file);
      await load(page); // refresh rows so paperclip indicator appears
    } catch (err: unknown) {
      alert((err as Error).message);
    }
    e.target.value = '';
    setQuickAttachId(null);
  }

  function downloadAttachment(txnId: number, id: number, filename: string) {
    const a = document.createElement('a');
    a.href = `/api/transactions/${txnId}/attachments/${id}/download`;
    a.download = filename;
    a.click();
  }

  async function handleMakeRecurring(e: React.FormEvent) {
    e.preventDefault();
    if (!recurringTxn) return;
    const dueDay = parseInt(String(recurringTxn.date).slice(8, 10), 10);
    await createBill({
      name:        recurringTxn.payee,
      amount:      recurringTxn.amount,
      due_day:     dueDay,
      due_day_2:   recurringFreq === 'semimonthly' ? (parseInt(recurringDay2) || 15) : null,
      custom_days: recurringFreq === 'custom' ? (recurringDays.trim() || null) : null,
      frequency:   recurringFreq,
      category_id: recurringTxn.category_id,
      account_id:  accountId,
    });
    setRecurringTxn(null);
  }

  async function toggleCleared(t: Transaction) {
    const cleared = t.cleared === 1 ? 0 : 1;
    await updateTransaction(t.id, txnPatchPayload(t, { cleared }));
    setTransactions(prev => prev.map(x => x.id === t.id ? { ...x, cleared } : x));
  }

  async function patchTxnField(t: Transaction, field: 'payee' | 'date' | 'memo', value: string) {
    await updateTransaction(t.id, txnPatchPayload(t, { [field]: value }));
    setInlineFieldEdit(null);
    await load(page);
  }

  async function goToPage(p: number) {
    setPage(p);
    await load(p);
  }

  async function exportCsv() {
    const all = await getTransactions(accountId, {
      month: filterMonth || undefined,
      search: filterSearch || undefined,
      fsaOnly: filterFsa || undefined,
      hasAttachments: filterHasAttach || undefined,
    }, 1, 999999);
    const esc = (v: string | number | null) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const acctName = (account?.name ?? 'account').replace(/\s+/g, '-');
    const suffix = filterMonth || 'all';
    const filename = `tally-${acctName}-${suffix}.csv`;
    const lines = [
      ['Date', 'Payee', 'Category', 'Memo', 'Payment', 'Deposit', 'Balance', 'Cleared', 'Tax Relevant'].map(esc).join(','),
      ...all.transactions.map(t => [
        String(t.date).slice(0, 10),
        t.payee,
        t.category_name ?? '',
        t.memo ?? '',
        t.amount < 0 ? String(Math.abs(t.amount)) : '',
        t.amount > 0 ? String(t.amount) : '',
        String(t.running_balance),
        t.cleared ? 'Y' : 'N',
        t.tax_relevant ? 'Y' : 'N',
      ].map(esc).join(',')),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: filename });
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const expenseCategories = categories.filter(c => c.type === 'expense');
  const incomeCategories  = categories.filter(c => c.type === 'income');

  const months: { value: string; label: string }[] = [];
  for (let i = 0; i < 24; i++) {
    const d = new Date();
    d.setMonth(d.getMonth() - i);
    const val = d.toISOString().slice(0, 7);
    months.push({ value: val, label: d.toLocaleString('default', { month: 'long', year: 'numeric' }) });
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>

      {/* Header */}
      <div className="page-header">
        <div>
          <div className="page-title">{account?.name}</div>
          <div className="page-subtitle" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {isCredit ? 'Amount owed:' : 'Balance:'}{' '}
            <strong style={{ color: isCredit || (account?.balance ?? 0) < 0 ? 'var(--danger)' : 'var(--success)' }}>
              {isCredit ? fmt(Math.abs(account?.balance ?? 0)) : fmt(account?.balance ?? 0)}
            </strong>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <select
            value={filterMonth}
            onChange={e => setFilterMonth(e.target.value)}
            style={{ fontSize: 13 }}
            title="Filter transactions by month"
          >
            <option value="">All time</option>
            {months.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
          {!loading && transactions.length > 0 && (
            <>
              <ColumnPicker columns={REGISTER_COLUMNS} isVisible={isVisible} toggle={toggle} reset={reset} />
              <button
                className="btn btn-secondary btn-sm"
                onClick={exportCsv}
                title="Export all transactions for this account to CSV"
              >Export CSV</button>
            </>
          )}
        </div>
      </div>

      {/* Filter bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0 10px', flexWrap: 'wrap' }}>
        <input
          type="search"
          placeholder="Search payee / memo…"
          value={filterSearch}
          onChange={e => setFilterSearch(e.target.value)}
          style={{ fontSize: 13, padding: '5px 10px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', width: 210 }}
        />
        <button
          className={`btn btn-sm ${filterFsa ? 'btn-primary' : 'btn-secondary'}`}
          onClick={() => setFilterFsa(f => !f)}
          title="Show only FSA-eligible transactions"
        >✦ FSA only</button>
        <button
          className={`btn btn-sm ${filterHasAttach ? 'btn-primary' : 'btn-secondary'}`}
          onClick={() => setFilterHasAttach(f => !f)}
          title="Show only transactions with receipts attached"
        >📎 Has receipt</button>
        {(filterSearch || filterFsa || filterHasAttach) && (
          <button className="btn btn-ghost btn-sm" onClick={() => { setFilterSearch(''); setFilterFsa(false); setFilterHasAttach(false); }}>
            Clear filters
          </button>
        )}
      </div>

      {/* Transaction form */}
      <div className="card" style={{
        borderBottomLeftRadius: 0,
        borderBottomRightRadius: 0,
        borderBottom: '2px solid var(--primary)',
        padding: '12px 16px',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--primary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {editId ? 'Editing transaction' : 'New Transaction'}
          </div>
          {!editId && (
            <div style={{ display: 'flex', gap: 6, fontSize: 12 }}>
              <button
                type="button"
                className={`btn btn-sm ${!form.is_transfer && !form.is_split ? 'btn-primary' : 'btn-secondary'}`}
                style={{ padding: '2px 10px' }}
                onClick={() => setForm(f => ({ ...f, is_transfer: false, is_split: false, transfer_account_id: '', splits: [] }))}
              >Transaction</button>
              <button
                type="button"
                className={`btn btn-sm ${form.is_split ? 'btn-primary' : 'btn-secondary'}`}
                style={{ padding: '2px 10px' }}
                onClick={() => setForm(f => {
                  const initAmount = parseFloat(f.payment) || parseFloat(f.deposit) || 0;
                  const initSplit: SplitFormRow = { category_id: f.category_id, amount: String(initAmount || ''), memo: '' };
                  return { ...f, is_transfer: false, is_split: true, category_id: '', splits: [initSplit, { category_id: '', amount: '', memo: '' }] };
                })}
              >⊕ Split</button>
              <button
                type="button"
                className={`btn btn-sm ${form.is_transfer ? 'btn-primary' : 'btn-secondary'}`}
                style={{ padding: '2px 10px' }}
                onClick={() => setForm(f => ({ ...f, is_transfer: true, is_split: false, category_id: '', splits: [], tax_relevant: false }))}
              >⇄ Transfer</button>
            </div>
          )}
        </div>

        <form onSubmit={handleSubmit}>
          <div className="form-row" style={{ marginBottom: 10, flexWrap: 'wrap' }}>
            <div className="form-group" style={{ maxWidth: 140 }}>
              <label>Date</label>
              <input type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} required />
            </div>

            {form.is_transfer ? (
              <div className="form-group" style={{ minWidth: 180 }}>
                <label>Transfer to/from account</label>
                <select
                  value={form.transfer_account_id}
                  onChange={e => setForm(f => ({ ...f, transfer_account_id: e.target.value }))}
                  required
                >
                  <option value="">— Select account —</option>
                  {otherAccounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
            ) : (
              <div className="form-group" style={{ minWidth: 160 }}>
                <label>Payee</label>
                <input
                  ref={payeeRef}
                  type="text"
                  list="payee-suggestions"
                  placeholder="Who was paid?"
                  value={form.payee}
                  onChange={e => setForm(f => ({ ...f, payee: e.target.value }))}
                  required
                />
                <datalist id="payee-suggestions">
                  {payees.map(p => <option key={p} value={p} />)}
                </datalist>
              </div>
            )}

            {!form.is_transfer && !form.is_split && (
              <div className="form-group" style={{ minWidth: 160 }}>
                <label>Category</label>
                <CategoryPicker
                  value={form.category_id}
                  categories={categories}
                  onChange={id => setForm(f => ({ ...f, category_id: id }))}
                />
              </div>
            )}

            <div className="form-group" style={{ maxWidth: 110 }}>
              <label>{isCredit ? 'Charge ($)' : 'Payment ($)'}</label>
              <input
                type="number" step="0.01" min="0" placeholder="0.00"
                value={form.payment}
                onChange={e => setForm(f => ({ ...f, payment: e.target.value, deposit: e.target.value ? '' : f.deposit }))}
              />
            </div>
            <div className="form-group" style={{ maxWidth: 110 }}>
              <label>{isCredit ? 'Payment ($)' : 'Deposit ($)'}</label>
              <input
                type="number" step="0.01" min="0" placeholder="0.00"
                value={form.deposit}
                onChange={e => setForm(f => ({ ...f, deposit: e.target.value, payment: e.target.value ? '' : f.payment }))}
              />
            </div>
            <div className="form-group" style={{ minWidth: 140 }}>
              <label>Memo</label>
              <input
                type="text"
                placeholder="Optional note"
                value={form.memo}
                onChange={e => setForm(f => ({ ...f, memo: e.target.value }))}
              />
            </div>
          </div>

          {/* Split rows */}
          {form.is_split && (() => {
            const totalAmt = parseFloat(form.payment) || parseFloat(form.deposit) || 0;
            const splitSum = form.splits.reduce((s, r) => s + (parseFloat(r.amount) || 0), 0);
            const remaining = Math.round((totalAmt - splitSum) * 100) / 100;
            const catSelect = (val: string, onChange: (v: string) => void) => (
              <CategoryPicker
                value={val}
                categories={categories}
                onChange={onChange}
                style={{ minWidth: 140, flex: 1 }}
                inputStyle={{ fontSize: 12, padding: '3px 6px' }}
              />
            );
            return (
              <div style={{ marginBottom: 10, border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
                <div style={{ background: 'var(--bg)', padding: '6px 10px', fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Split Lines
                </div>
                {form.splits.map((s, i) => (
                  <div key={i} style={{ display: 'flex', gap: 6, padding: '6px 10px', alignItems: 'center', borderTop: '1px solid var(--border)' }}>
                    {catSelect(s.category_id, v => setForm(f => { const splits = [...f.splits]; splits[i] = { ...splits[i], category_id: v }; return { ...f, splits }; }))}
                    <input
                      type="number" step="0.01" min="0" placeholder="0.00"
                      value={s.amount}
                      onChange={e => setForm(f => { const splits = [...f.splits]; splits[i] = { ...splits[i], amount: e.target.value }; return { ...f, splits }; })}
                      style={{ width: 90, fontSize: 12, padding: '4px 6px' }}
                    />
                    <input
                      type="text" placeholder="Memo"
                      value={s.memo}
                      onChange={e => setForm(f => { const splits = [...f.splits]; splits[i] = { ...splits[i], memo: e.target.value }; return { ...f, splits }; })}
                      style={{ flex: 1, fontSize: 12, padding: '4px 6px', minWidth: 80 }}
                    />
                    {form.splits.length > 1 && (
                      <button type="button" className="btn btn-ghost btn-sm" title="Remove this split line"
                        style={{ color: 'var(--danger)', fontSize: 11, flexShrink: 0 }}
                        onClick={() => setForm(f => ({ ...f, splits: f.splits.filter((_, j) => j !== i) }))}>✕</button>
                    )}
                  </div>
                ))}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderTop: '1px solid var(--border)', background: 'var(--bg)' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ fontSize: 11 }}
                    onClick={() => setForm(f => ({
                      ...f,
                      splits: [...f.splits, { category_id: '', amount: remaining > 0 ? String(remaining) : '', memo: '' }],
                    }))}
                  >+ Add line</button>
                  <span style={{ fontSize: 12, fontWeight: 600, color: remaining === 0 ? 'var(--success)' : 'var(--danger)' }}>
                    {remaining === 0
                      ? `✓ ${fmt(totalAmt)} fully allocated`
                      : remaining > 0
                        ? `${fmt(remaining)} unallocated`
                        : `${fmt(Math.abs(remaining))} over-allocated`}
                  </span>
                </div>
              </div>
            );
          })()}

          {!form.is_transfer && (
            <div className="form-row" style={{ marginBottom: 10, alignItems: 'center', gap: 20 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', userSelect: 'none' }}>
                <input
                  type="checkbox"
                  checked={form.tax_relevant}
                  onChange={e => setForm(f => ({ ...f, tax_relevant: e.target.checked }))}
                />
                <span>Tax relevant</span>
                {form.tax_relevant && <span style={{ fontSize: 11, color: 'var(--primary)', fontWeight: 600 }}>★ TAX</span>}
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', userSelect: 'none' }}>
                <input
                  type="checkbox"
                  checked={form.fsa_eligible}
                  onChange={e => setForm(f => ({ ...f, fsa_eligible: e.target.checked }))}
                />
                <span>FSA eligible</span>
                {form.fsa_eligible && <span style={{ fontSize: 11, color: '#10b981', fontWeight: 600 }}>✦ FSA</span>}
              </label>
            </div>
          )}

          {/* Attachments — only when editing an existing non-transfer transaction */}
          {editId && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--text-muted)' }}>
                Attachments {attachments.length > 0 && `(${attachments.length})`}
              </div>
              {attachments.map(a => (
                <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => downloadAttachment(editId!, a.id, a.filename)}
                    style={{ fontSize: 12, padding: '2px 8px' }}
                  >
                    📎 {a.filename}
                  </button>
                  <span style={{ color: 'var(--text-muted)' }}>
                    {(a.size / 1024).toFixed(0)} KB
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger)', fontSize: 11 }}
                    onClick={() => handleDeleteAttachment(a.id)}
                    title="Remove attachment"
                  >✕</button>
                </div>
              ))}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => fileRef.current?.click()}
                  style={{ fontSize: 12 }}
                >
                  + Attach file
                </button>
                <input ref={fileRef} type="file" style={{ display: 'none' }} onChange={handleAttachFile} />
                <input ref={quickAttachRef} type="file" style={{ display: 'none' }} onChange={handleQuickAttachFile} />
                {attachErr && <span style={{ fontSize: 11, color: 'var(--danger)' }}>{attachErr}</span>}
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Max 10 MB · stored in your .db file</span>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn-primary">
              {editId ? 'Save Changes' : form.is_transfer ? 'Record Transfer' : 'Add Transaction'}
            </button>
            {editId && (
              <button type="button" className="btn btn-secondary" onClick={cancelEdit}>Cancel</button>
            )}
          </div>
        </form>
      </div>

      {/* Transaction list */}
      <div className="card" style={{ flex: 1, overflowY: 'auto', marginBottom: 0, borderTopLeftRadius: 0, borderTopRightRadius: 0 }}>
        {loading ? (
          <div className="empty-state">Loading…</div>
        ) : transactions.length === 0 ? (
          <div className="empty-state">
            <div style={{ fontSize: 32 }}>📒</div>
            <p>No transactions yet. Use the form above to add one.</p>
          </div>
        ) : (
          <>
            <div className="register-table-wrapper">
            <table className="register-table">
              <thead>
                <tr>
                  <th style={{ width: 28 }} title="Cleared">C</th>
                  <SortTh label="Date"    col="date"   sortCol={sortCol} sortDir={sortDir} onSort={handleSort} style={{ width: 100 }} />
                  <SortTh label="Payee / Transfer" col="payee" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  <th>Category</th>
                  {isVisible('memo') && <th>Memo</th>}
                  <SortTh label={isCredit ? 'Charge' : 'Payment'} col="amount" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} className="text-right" style={{ width: 90 }} />
                  <th className="text-right" style={{ width: 90 }}>{isCredit ? 'Payment' : 'Deposit'}</th>
                  {isVisible('balance') && <th className="text-right" style={{ width: 100 }}>Balance</th>}
                  <th style={{ width: 60 }}></th>
                </tr>
              </thead>
              <tbody>
                {sortedTransactions.map(t => {
                  const isTransfer = !!t.transfer_peer_id || !!t.transfer_account_id;
                  const transferAcct = t.transfer_account_id
                    ? accounts.find(a => a.id === t.transfer_account_id)
                    : null;
                  const editingField = (f: string) => inlineFieldEdit?.id === t.id && inlineFieldEdit.field === f;
                  const startFieldEdit = (e: React.MouseEvent, f: string) => { e.stopPropagation(); setInlineFieldEdit({ id: t.id, field: f }); };
                  return (
                    <Fragment key={t.id}>
                    <tr
                      id={`txn-${t.id}`}
                      className={editId === t.id ? 'selected' : ''}
                      onClick={() => !isTransfer && startEdit(t)}
                      style={{
                        cursor: isTransfer ? 'default' : 'pointer',
                        ...(flashId === t.id ? { animation: 'txn-flash 2s ease-out' } : {}),
                      }}
                      title={isTransfer ? 'Transfer — delete to re-enter' : 'Click to edit'}
                    >
                      <td>
                        <span
                          className={`cleared-badge ${t.cleared ? 'cleared' : ''}`}
                          onClick={e => { e.stopPropagation(); toggleCleared(t); }}
                          title={t.cleared ? 'Cleared — click to unclear' : 'Uncleared — click to clear'}
                        />
                      </td>
                      <td className="text-muted" onClick={e => !isTransfer && startFieldEdit(e, 'date')}>
                        {editingField('date') ? (
                          <input
                            autoFocus type="date" defaultValue={String(t.date).slice(0, 10)}
                            onClick={e => e.stopPropagation()}
                            onBlur={e => patchTxnField(t, 'date', e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setInlineFieldEdit(null); }}
                            style={{ fontSize: 12, padding: '3px 4px', width: 110 }}
                          />
                        ) : String(t.date).slice(0, 10)}
                      </td>
                      <td style={{ fontWeight: 500 }} onClick={e => !isTransfer && startFieldEdit(e, 'payee')}>
                        {isTransfer ? (
                          <span style={{ color: 'var(--primary)', fontStyle: 'italic' }}>
                            ⇄ {transferAcct ? transferAcct.name : t.payee}
                          </span>
                        ) : editingField('payee') ? (
                          <input
                            autoFocus defaultValue={t.payee}
                            onClick={e => e.stopPropagation()}
                            onBlur={e => patchTxnField(t, 'payee', e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setInlineFieldEdit(null); }}
                            style={{ fontSize: 13, padding: '3px 6px', width: '100%' }}
                          />
                        ) : (
                          <>
                            {t.payee}
                            {t.tax_relevant === 1 && (
                              <span style={{ marginLeft: 5, fontSize: 10, color: 'var(--primary)', fontWeight: 700 }} title="Tax relevant">★</span>
                            )}
                            {t.fsa_eligible && (
                              <span style={{ marginLeft: 4, fontSize: 10, color: '#10b981', fontWeight: 700 }} title="FSA eligible">✦</span>
                            )}
                            {t.has_attachments && (
                              <span
                                onClick={e => { e.stopPropagation(); toggleAttachExpand(t.id); }}
                                style={{ marginLeft: 4, fontSize: 10, color: expandedAttachRow?.id === t.id ? 'var(--primary)' : 'var(--text-muted)', cursor: 'pointer' }}
                                title="View attachments"
                              >📎</span>
                            )}
                          </>
                        )}
                      </td>
                      <td onClick={e => e.stopPropagation()}>
                        {!isTransfer && (
                          t.has_splits ? (
                            <span className="category-chip" style={{ background: '#8b5cf622', color: '#8b5cf6' }}>Split</span>
                          ) : inlineCatEdit === t.id ? (
                            <CategoryPicker
                              value={t.category_id ? String(t.category_id) : ''}
                              categories={categories}
                              autoFocus
                              style={{ minWidth: 160 }}
                              onChange={async id => {
                                await updateTransaction(t.id, txnPatchPayload(t, { category_id: id ? parseInt(id) : null }));
                                setInlineCatEdit(null);
                                load();
                              }}
                              onClose={() => setInlineCatEdit(null)}
                            />
                          ) : (
                            <span
                              className="category-chip"
                              style={{
                                background: t.category_name ? (t.category_color ?? '#888') + '22' : 'var(--border)',
                                color: t.category_name ? (t.category_color ?? '#888') : 'var(--text-muted)',
                                cursor: 'pointer',
                                minWidth: 60,
                                display: 'inline-block',
                              }}
                              title="Click to change category"
                              onClick={() => setInlineCatEdit(t.id)}
                            >
                              {t.category_name ?? '+ category'}
                            </span>
                          )
                        )}
                      </td>
                      {isVisible('memo') && (
                        <td className="text-muted" style={{ fontSize: 12 }} onClick={e => !isTransfer && startFieldEdit(e, 'memo')}>
                          {editingField('memo') ? (
                            <input
                              autoFocus defaultValue={t.memo}
                              onClick={e => e.stopPropagation()}
                              onBlur={e => patchTxnField(t, 'memo', e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setInlineFieldEdit(null); }}
                              style={{ fontSize: 12, padding: '3px 6px', width: '100%' }}
                            />
                          ) : (t.memo || <span style={{ opacity: 0.4 }}>+ memo</span>)}
                        </td>
                      )}
                      <td className="amount-col">
                        {t.amount < 0 && <span className="amount-negative">{fmt(Math.abs(t.amount))}</span>}
                      </td>
                      <td className="amount-col">
                        {t.amount > 0 && <span className="amount-positive">{fmt(t.amount)}</span>}
                      </td>
                      {isVisible('balance') && (
                        <td className="amount-col" style={{ fontWeight: 600, color: t.running_balance < 0 ? 'var(--danger)' : undefined }}>
                          {fmt(t.running_balance)}
                        </td>
                      )}
                      <td>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {!isTransfer && (
                            <>
                              <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); startEdit(t); }} title="Edit">✏️</button>
                              <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); setQuickAttachId(t.id); quickAttachRef.current?.click(); }} title="Attach receipt">📎</button>
                              <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); setRecurringTxn(t); setRecurringFreq('monthly'); }} title="Make recurring">🔁</button>
                            </>
                          )}
                          <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); handleDelete(t.id); }} title="Delete">🗑</button>
                        </div>
                      </td>
                    </tr>
                    {expandedAttachRow?.id === t.id && (
                      <tr onClick={e => e.stopPropagation()}>
                        <td colSpan={10} style={{ padding: '8px 16px 12px', background: 'var(--primary-bg, rgba(99,102,241,0.05))', borderBottom: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 6 }}>
                            Attachments ({expandedAttachRow.list.length})
                          </div>
                          {expandedAttachRow.list.length === 0 ? (
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No attachments.</span>
                          ) : (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                              {expandedAttachRow.list.map(a => (
                                <button
                                  key={a.id}
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => downloadAttachment(t.id, a.id, a.filename)}
                                  style={{ fontSize: 12 }}
                                >
                                  📎 {a.filename} <span style={{ color: 'var(--text-muted)', marginLeft: 4 }}>({(a.size / 1024).toFixed(0)} KB)</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            </div>

            {/* Pagination */}
            {totalPages > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '10px 16px', borderTop: '1px solid var(--border)', fontSize: 13 }}>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={page <= 1}
                  onClick={() => goToPage(page - 1)}
                >← Prev</button>
                <span style={{ color: 'var(--text-muted)' }}>
                  Page {page} of {totalPages} ({total.toLocaleString()} transactions)
                </span>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={page >= totalPages}
                  onClick={() => goToPage(page + 1)}
                >Next →</button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Make Recurring modal */}
      {recurringTxn && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
        }} onClick={() => setRecurringTxn(null)}>
          <div style={{
            background: 'var(--surface)', borderRadius: 'var(--radius)',
            border: '1px solid var(--border)', padding: '24px 28px', width: 340,
            boxShadow: '0 8px 32px rgba(0,0,0,0.16)',
          }} onClick={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Make Recurring</div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 16 }}>
              Creates a recurring bill from this transaction.
            </div>
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 2 }}>Payee</div>
              <div style={{ fontWeight: 600 }}>{recurringTxn.payee}</div>
            </div>
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 2 }}>Amount</div>
              <div style={{ fontWeight: 600, color: recurringTxn.amount < 0 ? 'var(--danger)' : 'var(--success)' }}>
                {fmt(recurringTxn.amount)}
              </div>
            </div>
            <form onSubmit={handleMakeRecurring}>
              <div className="form-group" style={{ marginBottom: 12 }}>
                <label>Frequency</label>
                <select value={recurringFreq} onChange={e => setRecurringFreq(e.target.value as typeof recurringFreq)}>
                  <option value="monthly">Monthly</option>
                  <option value="semimonthly">Semi-monthly</option>
                  <option value="quarterly">Quarterly</option>
                  <option value="weekly">Weekly</option>
                  <option value="biweekly">Bi-weekly</option>
                  <option value="annual">Annual</option>
                  <option value="custom">Custom days…</option>
                </select>
              </div>
              {recurringFreq === 'semimonthly' && (
                <div className="form-group" style={{ marginBottom: 12 }}>
                  <label>2nd due day</label>
                  <input type="number" min="1" max="28" value={recurringDay2}
                    onChange={e => setRecurringDay2(e.target.value)} />
                </div>
              )}
              {recurringFreq === 'custom' && (
                <div className="form-group" style={{ marginBottom: 12 }}>
                  <label>Days of month</label>
                  <input type="text" placeholder="e.g. 1, 8, 15, 22" value={recurringDays}
                    onChange={e => setRecurringDays(e.target.value)} required />
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>Comma-separated days 1–28</div>
                </div>
              )}
              <div style={{ marginBottom: 20 }} />
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="submit" className="btn btn-primary">Create Bill</button>
                <button type="button" className="btn btn-secondary" onClick={() => setRecurringTxn(null)}>Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
