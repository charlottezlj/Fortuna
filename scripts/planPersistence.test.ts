import test, { beforeEach, after } from 'node:test';
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { parsePlannedPurchases } from '../src/lib/allocationPlan.ts';

// The app uses bundler-style extensionless imports and JSON modules. Teach the
// native Node test runner just enough of Vite's resolution rules for this unit.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return {
        format: 'module',
        source: `export default ${readFileSync(new URL(url), 'utf8')}`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { db, initializeSettings, updateSettings, exportToExcel, importFromExcel } = await import('../src/db.ts');
const { createPlanItem, createInitialPlanItems, updatePlanItem, getPlanStatus, getGenericTargetActionGap, createPlanTarget, updatePlanTarget, setPlanTargetTotal } = await import('../src/services/planService.ts');

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await db.settings.update('main', { primaryCurrency: 'CNY' });
});
after(() => db.close());

test('hidden assets and liabilities allow metadata, balance and holding edits while preserving visibility and total inclusion', async () => {
  const { createAccount, updateAccount, addRecord, updateRecord, getRecords, addBalanceTransaction, getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { setAccountPortfolioMode, addHoldingTxn } = await import('../src/services/holdingService.ts');
  const { formatLocalDate } = await import('../src/lib/localDate.ts');
  const today = formatLocalDate();
  const previousDay = new Date(); previousDay.setDate(previousDay.getDate() - 1);
  const yesterday = formatLocalDate(previousDay);
  const assetId = await createAccount({ name: 'Hidden deposit', category: '银行存款', type: 'asset', currency: 'CNY', hidden: true, includeInTotals: true });
  const liabilityId = await createAccount({ name: 'Hidden loan', category: '消费贷', type: 'liability', currency: 'CNY', hidden: true, includeInTotals: false });
  await updateAccount(assetId, { name: 'Edited deposit', institution: 'Edited institution', currency: 'CNY' });
  await updateAccount(liabilityId, { name: 'Edited loan', institution: 'Edited lender' });
  const balanceId = await addRecord(assetId, yesterday, 1000);
  await updateRecord(balanceId, { amount: 1200 });
  await addRecord(liabilityId, yesterday, 500);
  await addBalanceTransaction(liabilityId, { date: today, kind: 'sell', amount: 100 });
  assert.equal((await getRecords(assetId))[0].amount, 1200);
  assert.equal((await getRecords(liabilityId))[0].amount, 400);
  await setAccountPortfolioMode(assetId, true);
  const holding = await db.holdings.where('accountId').equals(assetId).first();
  assert.ok(holding);
  await addHoldingTxn(assetId, holding.id, { date: today, kind: 'buy', shares: 200, price: 1 });
  assert.equal((await getRecords(assetId))[0].amount, 1400);
  const hiddenAsset = await db.accounts.get(assetId);
  const hiddenLiability = await db.accounts.get(liabilityId);
  assert.equal(hiddenAsset?.hidden, true);
  assert.equal(hiddenAsset?.includeInTotals, true);
  assert.equal(hiddenLiability?.hidden, true);
  assert.equal(hiddenLiability?.includeInTotals, false);
  const overview = await getAccountsWithLatest();
  assert.equal(overview.accounts.filter(account => !account.hidden).length, 0);
  assert.equal(overview.totalAssets, 1400);
  assert.equal(overview.totalLiabilities, 0);
});

function quoteRow(code: string, price = '1.234') {
  const fields = Array(50).fill('');
  fields[2] = code; fields[3] = price; fields[30] = '20261013161454';
  const prefix = /^[56]/.test(code) ? 'sh' : /^[489]/.test(code) ? 'bj' : 'sz';
  return `v_${prefix}${code}="${fields.join('~')}";`;
}

test('batched quote requests deduplicate codes and retain successes when another batch fails', async () => {
  const { fetchDividendMarketQuotes } = await import('../src/services/dividendQuoteService.ts');
  const codes = Array.from({ length: 101 }, (_, i) => String(500000 + i));
  const originalFetch = globalThis.fetch;
  const requests: string[][] = [];
  try {
    globalThis.fetch = async input => {
      const batch = String(input).split('=')[1].split(',').map(symbol => symbol.slice(2));
      requests.push(batch);
      if (batch.includes('500100')) throw new Error('second batch unavailable');
      return new Response(batch.map(code => quoteRow(code)).join('\n'));
    };
    const result = await fetchDividendMarketQuotes([...codes, codes[0], codes[1]]);
    assert.deepEqual(requests.map(batch => batch.length), [100, 1]);
    assert.equal(result.quotes.size, 100);
    assert.deepEqual(result.failed, ['500100']);
  } finally { globalThis.fetch = originalFetch; }
});

test('automatic dividend refresh batches stocks and listed funds, keeps references and excludes off-exchange NAVs', async () => {
  const { refreshDividendMarketQuotes } = await import('../src/services/dividendQuoteService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { saveDividendFund } = await import('../src/services/dividendFundService.ts');
  const stock = { code: '601398', name: 'Fixture stock', group: 'core' as const, weightBps: 5000, shareMode: 'manual' as const, manualShares: 1234, manualDpsMicros: 500000, lotSize: 100, note: 'retain' };
  await db.dividendStocks.add(stock);
  const reference = { priceMicros: 900000, highMicros: 1400000, indexYieldBps: 501, asOf: '2026-10-12', source: 'manual fixture' };
  await updateSettings({ dividendFundPlan: { ...defaultDividendFundPlan(), budgetMinor: 32000000, funds: ['512890', '159581', '161716', '005561'].map((code, i) => ({ id: code, code, name: `Fixture ${code}`, indexKind: 'other', weightBps: i === 0 ? 6000 : 0, reference })) } });
  const originalFetch = globalThis.fetch;
  let requested = '';
  try {
    globalThis.fetch = async (input, init) => {
      requested = String(input);
      assert.equal(init?.cache, 'no-store');
      return new Response(['601398', '512890', '159581', '161716'].map(code => quoteRow(code)).join('\n'));
    };
    const result = await refreshDividendMarketQuotes();
    assert.equal(result.done, 4); assert.equal(result.failed, 0);
    assert.equal(requested, '/qt-api/q=sh601398,sh512890,sz159581,sz161716');
    const savedStock = await db.dividendStocks.get('601398');
    assert.equal(savedStock?.quote?.priceMinor, 123);
    assert.equal(savedStock?.manualDpsMicros, stock.manualDpsMicros);
    assert.equal(savedStock?.manualShares, stock.manualShares);
    const plan = (await initializeSettings()).dividendFundPlan!;
    assert.equal(plan.budgetMinor, 32000000);
    for (const code of ['512890', '159581', '161716']) {
      assert.equal(plan.funds.find(fund => fund.code === code)?.quote?.priceMicros, 1234000);
      assert.deepEqual(plan.funds.find(fund => fund.code === code)?.reference, reference);
    }
    assert.equal(plan.funds.find(fund => fund.code === '005561')?.quote, undefined);
    assert.equal(plan.funds.find(fund => fund.code === '005561')?.quoteFailedAt, undefined);
    const editorBefore = plan.funds[0];
    globalThis.fetch = async () => new Response(['601398', '512890', '159581', '161716'].map(code => quoteRow(code, '1.235')).join('\n'));
    await refreshDividendMarketQuotes();
    await saveDividendFund({ ...editorBefore, note: 'edited while prices update' });
    assert.equal((await initializeSettings()).dividendFundPlan?.funds.find(fund => fund.id === '512890')?.quote?.priceMicros, 1235000);
    await saveDividendFund({ ...editorBefore, code: '563020' });
    assert.equal((await initializeSettings()).dividendFundPlan?.funds.find(fund => fund.id === '512890')?.quote, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('partial and offline quote failures retain dated caches and recover independently', async () => {
  const { refreshDividendMarketQuotes } = await import('../src/services/dividendQuoteService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const oldQuote = { priceMicros: 1000000, date: '2026-10-12 15:00', fetchedAt: 1 };
  await updateSettings({ dividendFundPlan: { ...defaultDividendFundPlan(), funds: ['512890', '159581'].map(code => ({ id: code, code, name: code, indexKind: 'other', weightBps: 0, quote: oldQuote })) } });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(quoteRow('512890'));
    assert.equal((await refreshDividendMarketQuotes()).failed, 1);
    let plan = (await initializeSettings()).dividendFundPlan!;
    assert.equal(plan.funds[0].quote?.priceMicros, 1234000);
    assert.deepEqual(plan.funds[1].quote, oldQuote);
    assert.ok(plan.funds[1].quoteFailedAt);
    globalThis.fetch = async () => new Response('', { status: 503 });
    assert.equal((await refreshDividendMarketQuotes()).failed, 2);
    plan = (await initializeSettings()).dividendFundPlan!;
    assert.equal(plan.funds[0].quote?.priceMicros, 1234000);
    assert.deepEqual(plan.funds[1].quote, oldQuote);
    globalThis.fetch = async () => new Response(quoteRow('512890') + quoteRow('159581'));
    assert.equal((await refreshDividendMarketQuotes()).failed, 0);
    assert.ok((await initializeSettings()).dividendFundPlan?.funds.every(fund => fund.quoteFailedAt === undefined));
  } finally { globalThis.fetch = originalFetch; }
});

test('quote responses merge with concurrent fund edits without restoring deleted funds/stocks or changing ledger data', async () => {
  const { refreshDividendMarketQuotes } = await import('../src/services/dividendQuoteService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { saveDividendFund, deleteDividendFund } = await import('../src/services/dividendFundService.ts');
  const { loadDividendWorkbench, saveDividendStock } = await import('../src/services/dividendService.ts');
  await seedAccount();
  await seedDividendStocks();
  const stock = (await loadDividendWorkbench()).stocks[0];
  await updateSettings({ dividendFundPlan: { ...defaultDividendFundPlan(), funds: ['512890', '159581', '161716'].map(code => ({ id: code, code, name: code, indexKind: 'other', weightBps: 0 })) } });
  const originalFetch = globalThis.fetch;
  let complete!: (response: Response) => void;
  let started!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  try {
    globalThis.fetch = async () => { started(); return new Promise<Response>(resolve => { complete = resolve; }); };
    const refresh = refreshDividendMarketQuotes();
    await requestStarted;
    await saveDividendFund({ id: '512890', code: '512890', name: 'edited name', indexKind: 'other', weightBps: 5000, note: 'keep concurrent note' });
    await saveDividendFund({ id: '159581', code: '563020', name: 'changed symbol', indexKind: 'other', weightBps: 0 });
    await deleteDividendFund('161716');
    await db.dividendStocks.delete('600036');
    complete(new Response(quoteRow('601398', '8.49') + quoteRow('512890') + quoteRow('159581') + quoteRow('161716')));
    await refresh;
    const plan = (await initializeSettings()).dividendFundPlan!;
    assert.equal(plan.funds.length, 2);
    assert.equal(plan.funds.find(fund => fund.id === '512890')?.note, 'keep concurrent note');
    assert.equal(plan.funds.find(fund => fund.id === '512890')?.weightBps, 5000);
    assert.equal(plan.funds.find(fund => fund.id === '159581')?.quote, undefined);
    assert.equal(await db.dividendStocks.get('600036'), undefined);
    await saveDividendStock({ ...stock, note: 'stale editor saved' });
    assert.equal((await db.dividendStocks.get('601398'))?.quote?.priceMinor, 849);
    assert.equal(await db.records.count(), 1);
    assert.equal((await db.records.get('qa-record'))?.amount, 240000);
  } finally { globalThis.fetch = originalFetch; }
});

test('automatic quote precision and manual references survive both JSON and Excel restore', async () => {
  const { exportData, importData } = await import('../src/db.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const plan = { ...defaultDividendFundPlan(), funds: [{ id: 'f', code: '512890', name: 'Fixture ETF', indexKind: 'other' as const, weightBps: 0,
    quote: { priceMicros: 1234001, date: '2026-10-13 16:14', fetchedAt: 100 }, quoteFailedAt: 101,
    reference: { highMicros: 1400000, indexYieldBps: 501, asOf: '2026-10-12', source: 'manual reference' } }] };
  await updateSettings({ dividendFundPlan: plan });
  const json = await exportData(), excel = await exportToExcel();
  for (const restore of [() => importData(json), () => importFromExcel(excel)]) {
    await updateSettings({ dividendFundPlan: defaultDividendFundPlan() });
    assert.equal(await restore(), true);
    assert.deepEqual((await initializeSettings()).dividendFundPlan, plan);
  }
});

async function seedAccount() {
  await db.accounts.add({ id: 'qa-account', name: 'Synthetic cash', category: '现金', type: 'asset', currency: 'CNY', createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'qa-record', accountId: 'qa-account', date: '2026-09-22', amount: 240000, createdAt: 1 });
  await setPlanTargetTotal(1000000);
}

test('plan amount, actual progress and purchase notes survive updates and Excel restore', async () => {
  await seedAccount();
  const notes = 'Unowned ETF 001\nDeposit; compare terms';
  const id = await createPlanItem({ name: 'Cash plan', categories: ['现金'], targetPercent: 36, plannedPurchases: notes });
  const targetId = await createPlanTarget({ planItemId: id, label: 'Legacy reserve', targetPercent: 20, refKeys: ['a:qa-account'], allocations: [{ refKey: 'a:qa-account', amountMinor: 10000000 }] });
  await updatePlanItem(id, { targetPercent: 350000.01 / 1000000 * 100 });
  const before = await getPlanStatus();
  assert.ok(Math.abs(before.items[0].targetValue - 350000.01) < 0.000001);
  assert.equal(before.items[0].currentValue, 240000);
  assert.equal(before.items[0].currentPercent, 100);
  assert.equal(before.items[0].plannedPurchases, notes);
  assert.equal(before.items[0].targets[0].currentValue, 100000);
  const backup = await exportToExcel();
  await updatePlanItem(id, { plannedPurchases: 'changed' });
  assert.equal(await importFromExcel(backup), true);
  assert.equal((await db.planItems.get(id))?.plannedPurchases, notes);
  assert.deepEqual((await db.planTargets.get(targetId))?.refKeys, ['a:qa-account']);
  assert.deepEqual((await db.planTargets.get(targetId))?.allocations, [{ refKey: 'a:qa-account', amountMinor: 10000000 }]);
  await updatePlanTarget(targetId, { refKeys: [], allocations: [] });
  const after = await getPlanStatus();
  assert.equal(after.items[0].currentValue, 240000);
  assert.equal(after.items[0].targets[0].currentValue, 0);
});

test('old plans without purchase notes remain readable and gain notes without losing links', async () => {
  await seedAccount();
  const id = await createPlanItem({ name: 'Old plan', categories: ['现金'], targetPercent: 50 });
  const before = await getPlanStatus();
  assert.equal(before.items[0].plannedPurchases, undefined);
  await updatePlanItem(id, { plannedPurchases: 'Future deposit' });
  const after = await getPlanStatus();
  assert.equal(after.items[0].currentValue, 240000);
  assert.deepEqual(after.items[0].categories, ['现金']);
  assert.equal(after.items[0].plannedPurchases, 'Future deposit');
});

test('stock-plan sentences keep punctuation through editing and backup restore, with only new lines separating plans', async () => {
  const oldText = '平安银行，等待股息率达标；先观察，不急着买。';
  const id = await createPlanItem({ name: '股票计划', categories: ['股票/ETF'], targetPercent: 20, plannedPurchases: oldText });
  const existing = (await getPlanStatus()).items.find(item => item.id === id)!;
  assert.equal(existing.plannedPurchases, oldText, 'reading an existing plan never rewrites its notes');
  assert.deepEqual(parsePlannedPurchases(existing.plannedPurchases), [oldText]);
  const updatedText = `${oldText}\n招商银行、沪深300 ETF，分别观察。\nVOO, buy monthly; review fees.`;
  await updatePlanItem(id, { plannedPurchases: updatedText });
  const backup = await exportToExcel();
  await updatePlanItem(id, { plannedPurchases: 'temporary change' });
  assert.equal(await importFromExcel(backup), true);
  const restored = (await getPlanStatus()).items.find(item => item.id === id)!;
  assert.equal(restored.plannedPurchases, updatedText);
  assert.deepEqual(parsePlannedPurchases(restored.plannedPurchases), [oldText, '招商银行、沪深300 ETF，分别观察。', 'VOO, buy monthly; review fees.']);
  assert.equal(restored.targetPercent, 20);
  assert.deepEqual(restored.categories, ['股票/ETF']);
});

test('initial plan keeps fractional allocations and rejects a duplicate retry', async () => {
  const entries = ['现金', '银行存款', '其他资产'].map(name => ({ name, categories: [name], targetPercent: 100 / 3 }));
  await createInitialPlanItems(entries);
  const status = await getPlanStatus();
  assert.ok(Math.abs(status.targetPercentSum - 100) < 0.000001);
  await assert.rejects(createInitialPlanItems(entries), /PLAN_ALREADY_EXISTS/);
  assert.equal(await db.planItems.count(), 3);
});

test('plan ratio edits preserve the exact entry even below children or above sibling and parent totals', async () => {
  await seedAccount();
  const note = '保留原有备注；未来加仓 ETF。';
  const parent = await createPlanItem({ name: 'Editable category', categories: ['acct:qa-account'], targetPercent: 40, plannedPurchases: note });
  const sibling = await createPlanItem({ name: 'Unchanged sibling', categories: ['银行存款'], targetPercent: 60 });
  const target = await createPlanTarget({ planItemId: parent, label: 'Linked child', targetPercent: 40,
    refKeys: ['a:qa-account'], allocations: [{ refKey: 'a:qa-account', amountMinor: 5000000 }] });
  const untouchedChild = await createPlanTarget({ planItemId: parent, label: 'Unchanged child', targetPercent: 10, refKeys: [] });
  const originalSibling = await db.planItems.get(sibling);
  const originalTarget = await db.planTargets.get(target);
  const originalUntouchedChild = await db.planTargets.get(untouchedChild);
  const originalLedger = await Promise.all([db.accounts.toArray(), db.records.toArray(), db.holdings.toArray(), db.holdingTxns.toArray(), db.products.toArray()]);

  await updatePlanItem(parent, { targetPercent: 30.123456789 });
  let status = await getPlanStatus();
  let savedParent = status.items.find(item => item.id === parent)!;
  assert.equal(savedParent.targetPercent, 30.123456789, 'child allocations do not impose a lower bound');
  assert.equal(savedParent.targetPercentSum, 50, 'children are not silently scaled down');
  assert.equal(savedParent.plannedPurchases, note);
  assert.deepEqual(await db.planItems.get(sibling), originalSibling);
  assert.deepEqual(await db.planTargets.get(target), originalTarget);

  await updatePlanItem(parent, { targetPercent: 120.125 });
  await updatePlanTarget(target, { targetPercent: 150.25 });
  status = await getPlanStatus();
  savedParent = status.items.find(item => item.id === parent)!;
  assert.equal(savedParent.targetPercent, 120.125, 'an over-100 entry retains its exact value');
  assert.equal(status.targetPercentSum, 180.125, 'over-budget totals remain observable');
  assert.equal(savedParent.targetPercentSum, 160.25, 'a child may exceed its parent without changing peers');
  assert.deepEqual(await db.planItems.get(sibling), originalSibling);
  assert.deepEqual(await db.planTargets.get(untouchedChild), originalUntouchedChild);
  assert.deepEqual(await db.planTargets.get(target), { ...originalTarget, targetPercent: 150.25 });
  assert.deepEqual(await Promise.all([db.accounts.toArray(), db.records.toArray(), db.holdings.toArray(), db.holdingTxns.toArray(), db.products.toArray()]), originalLedger);
});

test('zero plan ratios retain their categories, notes, resource links and sibling allocations', async () => {
  await seedAccount();
  const parent = await createPlanItem({ name: 'Zero category', categories: ['现金'], targetPercent: 40, plannedPurchases: 'Original note' });
  const sibling = await createPlanItem({ name: 'Sibling', categories: ['银行存款'], targetPercent: 60 });
  const target = await createPlanTarget({ planItemId: parent, label: 'Linked child', targetPercent: 40,
    refKeys: ['a:qa-account'], allocations: [{ refKey: 'a:qa-account', amountMinor: 10000 }] });
  const originalParent = await db.planItems.get(parent);
  const originalTarget = await db.planTargets.get(target);
  const originalSibling = await db.planItems.get(sibling);
  await updatePlanItem(parent, { targetPercent: 0 });
  assert.deepEqual(await db.planItems.get(parent), { ...originalParent, targetPercent: 0 });
  assert.deepEqual(await db.planTargets.get(target), originalTarget, 'zero parent does not clear or resize children');
  await updatePlanTarget(target, { targetPercent: 0 });
  assert.deepEqual(await db.planTargets.get(target), { ...originalTarget, targetPercent: 0 });
  assert.deepEqual(await db.planItems.get(sibling), originalSibling);
  const status = await getPlanStatus();
  assert.equal(status.items.find(item => item.id === parent)?.targets.length, 1);
});

test('initial plan rolls back all categories if one write fails', async () => {
  const failSecond = (_key: unknown, item: { name: string }) => {
    if (item.name === 'fail') throw new Error('simulated write failure');
  };
  db.planItems.hook('creating', failSecond);
  try {
    await assert.rejects(createInitialPlanItems([
      { name: 'first', categories: ['现金'], targetPercent: 50 },
      { name: 'fail', categories: ['银行存款'], targetPercent: 50 },
    ]), /simulated write failure/);
    assert.equal(await db.planItems.count(), 0);
  } finally {
    db.planItems.hook('creating').unsubscribe(failSecond);
  }
});


test('deleted plan links are cleaned persistently while excluded-account labels remain accurate', async () => {
  await seedAccount();
  await db.accounts.update('qa-account', { includeInTotals: false });
  const id = await createPlanItem({ name: 'Cleanup', targetPercent: 15, categories: ['acct:gone', 'acct:qa-account', 'hold:gone'], plannedPurchases: 'keep this' });
  const status = await getPlanStatus();
  assert.deepEqual(status.items[0].categories, ['acct:qa-account']);
  assert.equal(status.scopeNames?.['acct:qa-account']?.inactive, true);
  assert.equal(status.scopeNames?.['acct:qa-account']?.name, 'Synthetic cash');
  assert.deepEqual((await db.planItems.get(id))?.categories, ['acct:qa-account']);
});

test('dividend budget, overrides, grid and cache survive JSON and Excel backup with ledger preserved', async () => {
  const { exportData, importData } = await import('../src/db.ts');
  const { loadDividendWorkbench, saveDividendBudget, saveDividendStock } = await import('../src/services/dividendService.ts');
  await seedAccount();
  await seedDividendStocks();
  const initial = await loadDividendWorkbench();
  assert.equal(initial.stocks.length, 5);
  assert.equal(initial.budgetMinor, 0);
  await saveDividendBudget(32100012);
  await saveDividendStock({ ...initial.stocks[0], shareMode: 'manual', manualShares: 1234, manualDpsMicros: 310300, buyLevels: [{ yieldBps: 550, portionBps: 10000, priceMinor: 512 }], note: 'my note' });
  const json = await exportData();
  const excel = await exportToExcel();
  for (const restore of [() => importData(json), () => importFromExcel(excel)]) {
    await db.dividendStocks.clear();
    await saveDividendBudget(0);
    assert.equal(await restore(), true);
    const actual = await loadDividendWorkbench();
    assert.equal(actual.budgetMinor, 32100012);
    const stock = actual.stocks.find(s => s.code === initial.stocks[0].code)!;
    assert.equal(stock.manualShares, 1234);
    assert.equal(stock.manualDpsMicros, 310300);
    assert.equal(stock.buyLevels?.[0].priceMinor, 512);
    assert.equal(stock.note, 'my note');
    assert.equal(await db.records.count(), 1);
  }
  const bad = JSON.parse(json); bad.dividendStocks[0].weightBps = -1;
  assert.equal(await importData(JSON.stringify(bad)), false);
  assert.equal(await db.records.count(), 1);
});

test('saved dividend budgets survive stale-page preference edits, simultaneous plan edits and database reopen', async () => {
  const { loadDividendWorkbench, saveDividendBudget } = await import('../src/services/dividendService.ts');
  const stalePageSettings = await initializeSettings();
  await loadDividendWorkbench();
  await saveDividendBudget(12345678);
  await updateSettings({ showArchivedAccounts: !stalePageSettings.showArchivedAccounts });
  assert.equal((await loadDividendWorkbench()).budgetMinor, 12345678);
  assert.equal((await initializeSettings()).dividendWorkbenchInitialized, true);
  await Promise.all([
    saveDividendBudget(32100012),
    setPlanTargetTotal(1000000),
    updateSettings({ language: 'en', fontSize: 'large' }),
  ]);
  db.close();
  await db.open();
  const reopened = await loadDividendWorkbench();
  assert.equal(reopened.budgetMinor, 32100012);
  assert.equal(reopened.budgetConfigured, true);
  const settings = await initializeSettings();
  assert.equal(settings.planTargetTotal, 1000000);
  assert.equal(settings.fontSize, 'large');
  await saveDividendBudget(0);
  assert.equal((await loadDividendWorkbench()).budgetConfigured, true);
  await assert.rejects(saveDividendBudget(0.5), /INVALID_BUDGET/);
  await assert.rejects(saveDividendBudget(-1), /INVALID_BUDGET/);
  await db.settings.delete('main');
  await saveDividendBudget(123);
  assert.equal((await loadDividendWorkbench()).budgetMinor, 123);
});

test('fund strategy switches preserve stock plans and concurrent settings/fund edits survive reopening', async () => {
  const { loadDividendWorkbench, saveDividendBudget } = await import('../src/services/dividendService.ts');
  const { saveDividendFundConfig, saveDividendFund, saveDividendStrategy, deleteDividendFund } = await import('../src/services/dividendFundService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const initial = await loadDividendWorkbench();
  assert.equal(initial.strategy, 'stocks');
  assert.equal(initial.fundPlan.funds.length, 0);
  await saveDividendBudget(32100012);
  await saveDividendStrategy('funds');
  await Promise.all([
    saveDividendFundConfig({ ...defaultDividendFundPlan(), budgetMinor: 20000000, mode: 'rebalance' }),
    saveDividendFund({ id: 'fund-a', name: 'Synthetic dividend fund', code: '563020', indexKind: 'low_volatility', weightBps: 6000 }),
    saveDividendFund({ id: 'fund-b', name: 'Name-only fund', indexKind: 'low_volatility_100', weightBps: 4000, note: 'keep my plan' }),
    updateSettings({ language: 'en', fontSize: 'large' }),
  ]);
  await saveDividendStrategy('stocks');
  db.close(); await db.open();
  const reopened = await loadDividendWorkbench();
  assert.equal(reopened.strategy, 'stocks');
  assert.equal(reopened.budgetMinor, 32100012);
  assert.deepEqual(reopened.stocks, initial.stocks);
  assert.equal(reopened.fundPlan.budgetMinor, 20000000);
  assert.equal(reopened.fundPlan.mode, 'rebalance');
  assert.equal(reopened.fundPlan.funds.length, 2);
  assert.equal((await initializeSettings()).language, 'en');
  await assert.rejects(saveDividendFund({ id: 'fund-c', name: 'too much', indexKind: 'other', weightBps: 1 }), /DIVIDEND_FUND_OVERWEIGHT/);
  await assert.rejects(saveDividendFund({ id: 'fund-c', name: 'duplicate', code: '563020', indexKind: 'other', weightBps: 0 }), /DIVIDEND_FUND_DUPLICATE/);
  assert.equal((await loadDividendWorkbench()).fundPlan.funds.length, 2);
  await deleteDividendFund('fund-a');
  assert.equal((await loadDividendWorkbench()).fundPlan.funds[0].weightBps, 4000);
  await saveDividendFundConfig({ ...defaultDividendFundPlan(), budgetMinor: 0 });
  assert.equal((await loadDividendWorkbench()).fundPlan.budgetMinor, 0);
  assert.equal((await loadDividendWorkbench()).fundPlan.funds.length, 1);
});

test('fund plans and strategy choices round-trip through JSON and Excel without touching actual balances', async () => {
  const { exportData, importData } = await import('../src/db.ts');
  const { loadDividendWorkbench } = await import('../src/services/dividendService.ts');
  const { saveDividendFundConfig, saveDividendFund, saveDividendStrategy } = await import('../src/services/dividendFundService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { dateInChina } = await import('../src/lib/dividendWorkbench.ts');
  await seedAccount();
  await saveDividendStrategy('funds');
  await saveDividendFundConfig({ ...defaultDividendFundPlan(), budgetMinor: 32000000, mode: 'swing', entryRule: 'either' });
  await saveDividendFund({ id: 'fund-a', name: 'Synthetic dividend fund', code: '005827', indexKind: 'other', weightBps: 3750, note: 'my long-term plan', reference: { priceMicros: 901234, highMicros: 1100000, indexYieldBps: 501, asOf: dateInChina(), source: 'Synthetic manual reference' } });
  const before = await loadDividendWorkbench();
  const json = await exportData(); const excel = await exportToExcel();
  for (const restore of [() => importData(json), () => importFromExcel(excel)]) {
    await updateSettings({ dividendStrategy: 'stocks', dividendFundPlan: undefined });
    assert.equal(await restore(), true);
    const after = await loadDividendWorkbench();
    assert.deepEqual(after.fundPlan, before.fundPlan);
    assert.equal(after.strategy, 'funds');
    assert.equal((await db.records.get('qa-record'))?.amount, 240000);
    assert.equal(await db.holdings.count(), 0);
  }
  const bad = JSON.parse(json); bad.settings[0].dividendFundPlan.funds[0].weightBps = 10001;
  assert.equal(await importData(JSON.stringify(bad)), false);
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(excel, { type: 'base64' });
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets.Settings);
  rows[0].dividendFundPlan = JSON.stringify(bad.settings[0].dividendFundPlan);
  workbook.Sheets.Settings = XLSX.utils.json_to_sheet(rows);
  assert.equal(await importFromExcel(XLSX.write(workbook, { type: 'base64', bookType: 'xlsx' })), false);
  assert.deepEqual((await loadDividendWorkbench()).fundPlan, before.fundPlan);
  assert.equal((await db.records.get('qa-record'))?.amount, 240000);
});

async function seedLinkedStocks() {
  await db.accounts.add({ id: 'stocks', name: 'Synthetic broker', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, createdAt: 1, sortOrder: 0 });
  for (const [i, code] of ['600519', '688981', '002594'].entries()) {
    await db.holdings.add({ id: code, accountId: 'stocks', name: `Fixture ${code}`, symbol: code, market: 'A股', lastPrice: 10, createdAt: 1, sortOrder: i });
    await db.holdingTxns.add({ id: `buy-${code}`, holdingId: code, accountId: 'stocks', kind: 'buy', shares: 200, price: 10, date: '2020-01-01', createdAt: 1 });
  }
}

// Replacement fixture: the preset dividend list is no longer auto-seeded, so
// tests provide the stocks they actually exercise.
function dividendStock(code: string, name: string, group: 'core' | 'watch' | 'hidden', weightBps: number) {
  return { code, name, group, weightBps, shareMode: 'linked' as const, manualShares: 0, lotSize: 100 };
}
async function seedDividendStocks() {
  await db.dividendStocks.bulkAdd([
    dividendStock('601398', '工商银行', 'core', 1000),
    dividendStock('600036', '招商银行', 'core', 2000),
    dividendStock('600900', '长江电力', 'watch', 2000),
    dividendStock('000423', '东阿阿胶', 'hidden', 1000),
    dividendStock('601088', '中国神华', 'core', 4000),
  ]);
}

test('held-stock import adds only selected, still-held codes and preserves existing edits and ledgers', async () => {
  const { addLinkedDividendStocks, loadDividendWorkbench, saveDividendStock } = await import('../src/services/dividendService.ts');
  await seedLinkedStocks();
  await seedDividendStocks();
  const initial = await loadDividendWorkbench();
  const existing = { ...initial.stocks[0], shareMode: 'manual' as const, manualShares: 345, note: 'retain override' };
  await saveDividendStock(existing);
  await db.holdingTxns.add({ id: 'sell-002594', holdingId: '002594', accountId: 'stocks', kind: 'sell', shares: 200, price: 10, date: '2020-01-02', createdAt: 2 });
  assert.equal(await addLinkedDividendStocks(['600519', '600519', existing.code, '002594', 'missing']), 1);
  const added = await db.dividendStocks.get('600519');
  assert.equal(added?.shareMode, 'linked');
  assert.equal(added?.weightBps, 0);
  assert.equal(added?.lotSize, 100);
  assert.equal(await db.dividendStocks.get('688981'), undefined);
  assert.equal(await db.dividendStocks.get('002594'), undefined);
  assert.deepEqual(await db.dividendStocks.get(existing.code), existing);
  assert.equal(await addLinkedDividendStocks(['600519']), 0);
  assert.equal(await addLinkedDividendStocks(['688981']), 1);
  assert.equal((await db.dividendStocks.get('688981'))?.lotSize, 200);
  assert.equal((await loadDividendWorkbench()).positions.get('600519')?.shares, 200);
  assert.equal(await db.holdings.count(), 3);
  assert.equal(await db.holdingTxns.count(), 4);
});

test('funded held-stock import uses the average positive weight and supports observation-only additions', async () => {
  const { addLinkedDividendStocks, loadDividendWorkbench, saveDividendBudget } = await import('../src/services/dividendService.ts');
  await seedLinkedStocks();
  await seedDividendStocks();
  const { stocks: [first, second] } = await loadDividendWorkbench();
  await db.dividendStocks.clear();
  await db.dividendStocks.bulkAdd([{ ...first, weightBps: 7000 }, { ...second, weightBps: 3000 }]);
  await saveDividendBudget(10000000);
  const holdings = await db.holdings.toArray(), trades = await db.holdingTxns.toArray();
  assert.equal(await addLinkedDividendStocks(['600519']), 1);
  assert.deepEqual(await db.dividendStocks.get(first.code), { ...first, weightBps: 4667 });
  assert.deepEqual(await db.dividendStocks.get(second.code), { ...second, weightBps: 2000 });
  assert.equal((await db.dividendStocks.get('600519'))?.weightBps, 3333);
  assert.equal(await addLinkedDividendStocks(['688981'], false), 1);
  assert.equal((await db.dividendStocks.get('688981'))?.weightBps, 0);
  assert.deepEqual(await db.holdings.toArray(), holdings);
  assert.deepEqual(await db.holdingTxns.toArray(), trades);
});

test('the first linked stocks split an otherwise unassigned funded budget', async () => {
  const { addLinkedDividendStocks, loadDividendWorkbench, saveDividendBudget } = await import('../src/services/dividendService.ts');
  await seedLinkedStocks();
  await loadDividendWorkbench();
  await db.dividendStocks.clear();
  await saveDividendBudget(10000000);
  assert.equal(await addLinkedDividendStocks(['600519', '688981']), 2);
  assert.deepEqual((await db.dividendStocks.toArray()).map(stock => stock.weightBps), [5000, 5000]);
});

test('stock removal and reallocation commit together, persist on re-entry and preserve the ledger', async () => {
  const { deleteDividendStock, loadDividendWorkbench, saveDividendBudget } = await import('../src/services/dividendService.ts');
  await seedLinkedStocks();
  await seedDividendStocks();
  const initial = await loadDividendWorkbench();
  await saveDividendBudget(32000000);
  await deleteDividendStock('601398');
  const reloaded = await loadDividendWorkbench();
  assert.equal(reloaded.stocks.length, initial.stocks.length - 1);
  assert.equal(reloaded.stocks.some(stock => stock.code === '601398'), false);
  assert.equal(reloaded.stocks.reduce((sum, stock) => sum + stock.weightBps, 0), 10000);
  assert.ok(reloaded.stocks.find(stock => stock.code === '600036')!.weightBps > 1000);
  assert.ok(reloaded.stocks.find(stock => stock.group === 'hidden')!.weightBps > 400);
  assert.ok(reloaded.stocks.find(stock => stock.code === '600900')!.weightBps > 0);
  assert.equal(reloaded.budgetMinor, 32000000);
  assert.equal(await db.holdings.count(), 3);
  assert.equal(await db.holdingTxns.count(), 3);
  const failReallocation = () => { throw new Error('simulated reallocation failure'); };
  db.dividendStocks.hook('updating', failReallocation);
  try {
    await assert.rejects(deleteDividendStock('600036'), /simulated reallocation failure/);
    assert.deepEqual((await loadDividendWorkbench()).stocks, reloaded.stocks);
  } finally {
    db.dividendStocks.hook('updating').unsubscribe(failReallocation);
  }
});

test('held-stock batch rolls back completely if one selected stock cannot be written', async () => {
  const { addLinkedDividendStocks, loadDividendWorkbench } = await import('../src/services/dividendService.ts');
  await seedLinkedStocks();
  const initial = await loadDividendWorkbench();
  const failSecond = (_key: unknown, stock: { code: string }) => {
    if (stock.code === '688981') throw new Error('simulated import failure');
  };
  db.dividendStocks.hook('creating', failSecond);
  try {
    await assert.rejects(addLinkedDividendStocks(['600519', '688981']), /simulated import failure/);
    assert.equal(await db.dividendStocks.get('600519'), undefined);
    assert.equal(await db.dividendStocks.count(), initial.stocks.length);
  } finally {
    db.dividendStocks.hook('creating').unsubscribe(failSecond);
  }
});

test('market refresh preserves manual edits, keeps dated cache on failure and clears failure markers on recovery', async () => {
  const { loadDividendWorkbench, refreshDividendStock, saveDividendStock } = await import('../src/services/dividendService.ts');
  await seedDividendStocks();
  const data = await loadDividendWorkbench();
  const stock = data.stocks.find(s => s.code === '601398')!;
  await saveDividendStock({ ...stock, manualDpsMicros: 500000, manualShares: 1234, quote: { priceMinor: 700, date: '2026-09-24 15:00', fetchedAt: 1 } });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.equal(await refreshDividendStock(stock.code), false);
    const failed = await db.dividendStocks.get(stock.code);
    assert.equal(failed?.quote?.priceMinor, 700);
    assert.ok(failed?.quoteFailedAt);
    assert.equal(failed?.dividend, undefined);
    const fields = Array(50).fill(''); fields[2] = stock.code; fields[3] = '8.13'; fields[30] = '20260924161400';
    globalThis.fetch = async input => new Response(String(input).startsWith('/qt-api') ? `v_sh601398="${fields.join('~')}"` : String(input).startsWith('/dividend-schedule-api') ? JSON.stringify({ fhyx: [] }) : JSON.stringify({success: true, result: {pages: 1, data: [{ SECURITY_CODE: stock.code, PRETAX_BONUS_RMB: 1.689, NOTICE_DATE: '2026-05-07', EX_DIVIDEND_DATE: new Date().toISOString().slice(0,10), REPORT_DATE: '2025-12-31 00:00:00', ASSIGN_PROGRESS: '实施分配' }]}}));
    assert.equal(await refreshDividendStock(stock.code), true);
    const recovered = await db.dividendStocks.get(stock.code);
    assert.equal(recovered?.manualDpsMicros, 500000);
    assert.equal(recovered?.manualShares, 1234);
    assert.equal(recovered?.quote?.priceMinor, 813);
    assert.equal(recovered?.quoteFailedAt, undefined);
    assert.equal(recovered?.dividendFailedAt, undefined);
    assert.equal(recovered?.dividend?.payments[0].dpsMicros, 168900);
    assert.ok(recovered?.dividend?.scheduleFetchedAt);
  } finally { globalThis.fetch = originalFetch; }
});

test('plan management modes (ladder, stocks, dividend) and unheld asset plans survive JSON and Excel round-trips and compute global reserve pool', async () => {
  const { exportData, importData } = await import('../src/db.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const { deletePlanItem } = await import('../src/services/planService.ts');
  await seedAccount(); // 240,000 in '现金' account, targetTotal = 1,000,000

  const goldLadder = { ...buildPresetLadderConfig('gold_518850'), currentQuote: 5.30 };
  const goldId = await createPlanItem({
    name: '黄金投资计划',
    targetPercent: 10,
    categories: [], // unheld future asset
    planMode: 'ladder',
    ladderConfig: goldLadder,
    plannedPurchases: '突破 2600 后按表减仓',
  });

  const stocksId = await createPlanItem({
    name: '核心股票',
    targetPercent: 15,
    categories: ['股票/ETF'],
    planMode: 'stocks',
    stockCards: [
      { id: 'sc-1', name: '美的集团', symbol: '000333', weightPercent: 50, targetPositionPercent: 60, currentPrice: 68.4, note: 'OBM growth' },
      { id: 'sc-2', name: '福耀玻璃', symbol: '600660', weightPercent: 50, targetPositionPercent: 40, currentPrice: 52.1, note: 'ASP growth' },
    ],
  });

  const statusBefore = await getPlanStatus();
  assert.equal(statusBefore.liquidReservePoolValue, 240000);
  const goldStatus = statusBefore.items.find(i => i.id === goldId)!;
  assert.equal(goldStatus.dynamicTargetPercent, 15);
  assert.equal(goldStatus.dynamicTargetValue, 15000);
  assert.equal(goldStatus.reserveNeededValue, 85000);

  const stocksStatus = statusBefore.items.find(i => i.id === stocksId)!;
  assert.equal(stocksStatus.dynamicTargetPercent, 50);
  assert.equal(stocksStatus.dynamicTargetValue, 75000);
  assert.equal(stocksStatus.reserveNeededValue, 75000);
  assert.equal(statusBefore.totalReserveNeededValue, 160000);

  const json = await exportData();
  const excel = await exportToExcel();

  for (const restore of [() => importData(json), () => importFromExcel(excel)]) {
    await deletePlanItem(goldId);
    await deletePlanItem(stocksId);
    assert.equal(await db.planItems.count(), 0);
    assert.equal(await restore(), true);
    const restored = await getPlanStatus();
    assert.equal(restored.items.length, 2);
    const rGold = restored.items.find(i => i.id === goldId)!;
    assert.equal(rGold.planMode, 'ladder');
    assert.equal(rGold.ladderConfig?.currentQuote, 5.30);
    assert.equal(rGold.dynamicTargetValue, 15000);
    const rStocks = restored.items.find(i => i.id === stocksId)!;
    assert.equal(rStocks.planMode, 'stocks');
    assert.equal(rStocks.stockCards?.length, 2);
    assert.equal(rStocks.stockCards?.[0].name, '美的集团');
  }
});

test('dividend subcategory roles and read-only board survive JSON and Excel round-trips and infer legacy role labels', async () => {
  const { exportData, importData } = await import('../src/db.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const { deletePlanItem } = await import('../src/services/planService.ts');
  const { saveDividendBudget } = await import('../src/services/dividendService.ts');
  const { loadDividendPlanBoard } = await import('../src/services/dividendPlanBoardService.ts');
  await seedAccount();
  await seedDividendStocks();
  await saveDividendBudget(18000000);

  const divId = await createPlanItem({
    name: '红利价值板块',
    targetPercent: 30,
    categories: ['股票/ETF'],
    planMode: 'dividend',
    ladderConfig: buildPresetLadderConfig('dividend_yield'),
  });

  // One target with explicit role, one legacy target without role that should infer 'dividend_stock'
  const fundTargetId = await createPlanTarget({
    planItemId: divId,
    label: '红利基金',
    role: 'dividend_fund',
    targetPercent: 12,
    refKeys: [],
  });
  const stockTargetId = await createPlanTarget({
    planItemId: divId,
    label: '红利股',
    targetPercent: 18,
    refKeys: [],
  });

  const statusBefore = await getPlanStatus();
  const divItem = statusBefore.items.find(i => i.id === divId)!;
  assert.equal(divItem.targets.find(t => t.id === fundTargetId)?.role, 'dividend_fund');
  assert.equal(divItem.targets.find(t => t.id === stockTargetId)?.role, 'dividend_stock');
  assert.equal(divItem.targets.find(t => t.id === fundTargetId)?.targetAmount, 120000);
  assert.equal(divItem.targets.find(t => t.id === stockTargetId)?.targetAmount, 180000);

  const board = await loadDividendPlanBoard();
  assert.equal(board.budgetConfigured, true);
  assert.equal(board.budgetMinor, 18000000);
  assert.equal(board.stocks.length, 5);

  const json = await exportData();
  const excel = await exportToExcel();

  for (const restore of [() => importData(json), () => importFromExcel(excel)]) {
    await deletePlanItem(divId);
    assert.equal(await db.planTargets.count(), 0);
    assert.equal(await restore(), true);
    const restored = await getPlanStatus();
    const rDiv = restored.items.find(i => i.id === divId)!;
    assert.equal(rDiv.targets.find(t => t.id === fundTargetId)?.role, 'dividend_fund');
    assert.equal(rDiv.targets.find(t => t.id === stockTargetId)?.role, 'dividend_stock');
  }
});

async function configureSingleFund(indexYieldBps?: number) {
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  await updateSettings({ dividendFundPlan: { ...defaultDividendFundPlan(), funds: [{
    id: 'single', name: 'Single', indexKind: 'other', weightBps: 10000,
    reference: { asOf: '2026-01-01', indexYieldBps, priceMicros: 1000000 },
  }] } });
}

test('empty sleeves and unused quota never inflate the active fund position', async () => {
  await setPlanTargetTotal(1_000_000);
  const rows = [{ id: 'high', triggerValue: 5, positionPercent: 100 }, { id: 'mid', triggerValue: 4, positionPercent: 50 }, { id: 'low', triggerValue: 3, positionPercent: 0 }];
  const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: 20, planMode: 'dividend',
    ladderConfig: { kind: 'yield', currentQuote: 3, rows } });
  await createPlanTarget({ planItemId, label: '红利基金', targetPercent: 12, refKeys: [] });
  await createPlanTarget({ planItemId, role: 'dividend_stock', label: 'Equities', targetPercent: 8, refKeys: [] });
  await updatePlanItem(planItemId, { ladderConfig: { kind: 'yield', currentQuote: 5, rows } });
  assert.equal((await getPlanStatus()).items[0].dynamicTargetValue, 0);
  for (const [yieldBps, expected, ratio] of [[300, 0, 0], [400, 60000, 30], [500, 120000, 60]]) {
    await configureSingleFund(yieldBps);
    const result = await getPlanStatus();
    const item = result.items[0];
    assert.equal(item.dynamicTargetValue, expected);
    assert.equal(item.dynamicTargetPercent, ratio);
    assert.equal(item.dynamicGapValue, expected);
    assert.equal(item.reserveNeededValue, 200000 - expected);
    assert.equal(result.totalReserveNeededValue, 200000 - expected);
  }
});

for (const [base, percent, fund, tier, quota, budget, target, reserve, cash] of [
  [1001, 12.5, 5, 50, 125.13, 50.05, 25.03, 100.10, 100.09],
  [1001, 10.5, 5, 50, 105.11, 50.05, 25.03, 80.08, 80.07],
  [1000, 10.5, 5, 10.7, 105, 50, 5.35, 99.65, 99.65],
  [1001, 20, 10.5, 0, 200.20, 105.11, 0, 200.20, 200.20],
]) {
  test(`dividend quotas, budgets and tiers reconcile at half cents (${base} × ${percent}%, tier ${tier}%)`, async () => {
    const { createAccount, addRecord } = await import('../src/services/assetService.ts');
    const account = await createAccount({ name: 'Cash', category: '现金', type: 'asset', currency: 'CNY' });
    await addRecord(account, '2026-01-01', cash);
    await setPlanTargetTotal(base);
    await configureSingleFund(400);
    const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: percent, planMode: 'dividend',
      ladderConfig: { kind: 'yield', currentQuote: 4, rows: [{ id: 'mid', triggerValue: 4, positionPercent: tier }] } });
    await createPlanTarget({ planItemId, role: 'dividend_fund', label: 'Fund', targetPercent: fund, refKeys: [] });
    const status = await getPlanStatus();
    const item = status.items[0];
    assert.equal(item.dynamicTargetValue, target);
    assert.equal(item.dynamicGapValue, target);
    assert.equal(status.totalReserveNeededValue, reserve);
    assert.equal(status.liquidReservePoolValue, cash);
    assert.equal(item.targetValue, quota);
    assert.equal(item.targets[0].targetAmount, budget);
  });
}

test('unpriced ladders keep generic target budgets without actionable gaps', async () => {
  await setPlanTargetTotal(1001);
  const planItemId = await createPlanItem({ name: 'Ladder', categories: [], targetPercent: 20, planMode: 'ladder',
    ladderConfig: { kind: 'price', rows: [{ id: 'mid', triggerValue: 4, positionPercent: 50 }] } });
  await createPlanTarget({ planItemId, label: 'Generic', targetPercent: 10, refKeys: [] });
  const item = (await getPlanStatus()).items[0];
  assert.equal(item.quoteMissing, true);
  assert.equal(item.targets[0].targetAmount, 100.1);
  const target = item.targets[0];
  assert.equal(getGenericTargetActionGap(item, target), null);
  assert.equal(getGenericTargetActionGap(item, { ...target, gapValue: -50 }), null);
  assert.equal(getGenericTargetActionGap({ ...item, quoteMissing: false }, target), 100.1);
});

test('live assets and equivalent fixed budgets agree at half-cent dividend boundaries', async () => {
  const { createAccount, addRecord } = await import('../src/services/assetService.ts');
  for (const [category, amount] of [['现金', 100.04], ['其他', 900.41]] as const) {
    const account = await createAccount({ name: category, category, type: 'asset', currency: 'CNY' });
    await addRecord(account, '2026-01-01', amount);
  }
  const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: 20, planMode: 'dividend',
    ladderConfig: { kind: 'yield', currentQuote: 3, rows: [{ id: 'high', triggerValue: 5, positionPercent: 100 }, { id: 'low', triggerValue: 3, positionPercent: 0 }] } });
  await configureSingleFund(500);
  await createPlanTarget({ planItemId, role: 'dividend_fund', label: 'Fund', targetPercent: 10, refKeys: [] });
  const live = await getPlanStatus();
  await setPlanTargetTotal(1000.45);
  const fixed = await getPlanStatus();
  assert.equal(live.base, fixed.base);
  for (const status of [live, fixed]) {
    assert.equal(status.items[0].dynamicTargetValue, 100.05);
    assert.equal(status.totalReserveNeededValue, 100.04);
    assert.equal(status.liquidReservePoolValue, status.totalReserveNeededValue);
  }
});

for (const planMode of ['ladder', 'dividend'] as const) {
  test(`${planMode} never substitutes a holding price for an absent yield`, async () => {
    await seedLinkedStocks();
    await setPlanTargetTotal(5000);
    const ladderConfig = { kind: 'yield' as const, symbol: '600519',
      rows: [{ id: 'high', triggerValue: 5, positionPercent: 100 }, { id: 'low', triggerValue: 3, positionPercent: 0 }] };
    const planItemId = await createPlanItem({ name: 'Yield', planMode, categories: [], targetPercent: 100, ladderConfig });
    await createPlanTarget({ planItemId, label: 'Generic', targetPercent: 50, refKeys: [] });
    const item = (await getPlanStatus()).items[0];
    assert.equal(item.quoteMissing, true);
    assert.equal(item.resolvedLadder, null);
    assert.equal(getGenericTargetActionGap(item, item.targets[0]), null);
    await updatePlanItem(planItemId, { ladderConfig: { ...ladderConfig, currentQuote: 3 } });
    assert.equal((await getPlanStatus()).items[0].resolvedLadder?.quote, 3);
    if (planMode === 'ladder') {
      await updatePlanItem(planItemId, { ladderConfig: { ...ladderConfig, kind: 'price' } });
      assert.equal((await getPlanStatus()).items[0].resolvedLadder?.quote, 10);
    }
  });
}

test('dividend total follows the two highlighted 30% rows, not the fund budget or the parent yield', async () => {
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  await setPlanTargetTotal(3_300_000);
  const ladder = buildPresetLadderConfig('dividend_yield');
  const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: 10.5,
    planMode: 'dividend', ladderConfig: { ...ladder, currentQuote: 3 } });
  await createPlanTarget({ planItemId, label: '红利基金', targetPercent: 7.5, refKeys: [] });
  await createPlanTarget({ planItemId, role: 'dividend_stock', label: 'Stocks', targetPercent: 3, refKeys: [] });
  const funds = [468, 469].map((indexYieldBps, i) => ({
    id: String(i), name: 'Fund ' + i, indexKind: 'other' as const, weightBps: 5000,
    reference: { asOf: '2026-01-01', indexYieldBps, priceMicros: i ? 1248600 : 1073900 },
  }));
  const plan = { ...defaultDividendFundPlan(), mode: 'rebalance' as const, funds };
  await updateSettings({ dividendFundPlan: plan });
  const status = await getPlanStatus();
  const item = status.items[0];
  assert.equal(item.targetValue, 346500);
  assert.equal(item.targets.find(target => target.role === 'dividend_fund')?.targetAmount, 247500);
  assert.equal(item.dynamicTargetValue, 51975);
  assert.equal(item.dynamicTargetPercent, 15);
  assert.equal(item.dynamicGapValue, 51975);
  assert.equal(item.reserveNeededValue, 294525);
  assert.equal(status.totalReserveNeededValue, 294525);
  assert.equal(item.quoteMissing, false);
  await updatePlanItem(planItemId, { ladderConfig: { ...ladder, currentQuote: undefined } });
  assert.equal((await getPlanStatus()).items[0].dynamicTargetValue, 51975);
  await updateSettings({ dividendFundPlan: { ...plan, funds: [
    funds[0], { ...funds[1], reference: { ...funds[1].reference, indexYieldBps: 500 } },
  ] } });
  assert.equal((await getPlanStatus()).items[0].dynamicTargetValue, 60637.5);
});

test('a stock and fund at different tiers share one total without counting earlier buy rows', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));
  await setPlanTargetTotal(1_000_000);
  await configureSingleFund(450);
  const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: 20, planMode: 'dividend' });
  await createPlanTarget({ planItemId, role: 'dividend_fund', label: 'Fund', targetPercent: 12, refKeys: [] });
  await createPlanTarget({ planItemId, role: 'dividend_stock', label: 'Stocks', targetPercent: 8, refKeys: [] });
  await db.dividendStocks.bulkAdd([
    { ...dividendStock('000001', 'Stock', 'core', 5000), quote: { priceMinor: 940, date: '2026-10-30 15:00' } },
    dividendStock('600000', 'Hidden', 'hidden', 5000),
    dividendStock('600001', 'Watch', 'watch', 0),
  ]);
  const item = (await getPlanStatus()).items[0];
  assert.equal(item.dividendGrids?.board?.stocks.find(row => row.stock.code === '000001')?.facts.touchedBuyLevel, 2);
  assert.equal(item.targets.find(t => t.role === 'dividend_stock')?.gridSubtotal?.targetMinor, 2000000);
  assert.equal(item.dynamicTargetValue, 36000 + 20000);
  assert.equal(item.dynamicTargetPercent, 28);
  assert.equal(item.reserveNeededValue, 144000);
  assert.equal(item.quoteMissing, false);

  await db.dividendStocks.update('000001', { quote: undefined });
  const pendingStock = (await getPlanStatus()).items[0];
  assert.equal(pendingStock.dynamicTargetValue, 36000);
  assert.equal(pendingStock.quoteMissing, true);
  assert.equal(pendingStock.dynamicGapValue, 0);
  assert.equal(pendingStock.reserveNeededValue, 0);
});

test('a missing fund yield cannot fall back to the parent quote or imply a zero position', async () => {
  await setPlanTargetTotal(10000);
  const planItemId = await createPlanItem({ name: 'Dividend', categories: [], targetPercent: 20, planMode: 'dividend',
    ladderConfig: { kind: 'yield', currentQuote: 6, rows: [{ id: 'a', triggerValue: 5, positionPercent: 100 }] } });
  await createPlanTarget({ planItemId, role: 'dividend_fund', label: 'Fund', targetPercent: 20, refKeys: [] });
  await configureSingleFund();
  const item = (await getPlanStatus()).items[0];
  assert.equal(item.dividendGrids?.funds[0].resolved, null);
  assert.equal(item.targets[0].gridSubtotal?.pending, true);
  assert.equal(item.quoteMissing, true);
  assert.equal(item.dynamicTargetPercent, undefined);
  assert.equal(item.dynamicGapValue, 0);
});

test('unlinked dividend funds and linked stocks auto-attribute to sleeves without mutating stored links or double counting explicit claims', async () => {
  const { exportData } = await import('../src/db.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  await setPlanTargetTotal(3_300_000);

  // Shared broker account with a dividend ETF (SH512890 = 10,000), a linked dividend stock (600036 = 15,000),
  // a manual-share dividend stock (601398 = 8,000, must stay with broad equity), and a broad ETF (510300 = 50,000).
  await db.accounts.bulkAdd([
    { id: 'broker', name: '证券账户', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 },
    { id: 'otc-acct', name: '红利低波联接C', category: '场外基金', type: 'asset', currency: 'CNY', productData: { code: '007467' }, createdAt: 2, sortOrder: 1 },
  ]);
  await db.records.bulkAdd([
    { id: 'rec-broker', accountId: 'broker', date: '2026-10-30', amount: 83000, createdAt: 1 },
    { id: 'rec-otc', accountId: 'otc-acct', date: '2026-10-30', amount: 6000, createdAt: 2 },
  ]);
  await db.holdings.bulkAdd([
    { id: 'h-512890', accountId: 'broker', name: '红利低波ETF', symbol: 'SH512890', market: 'A股', lastPrice: 1.0, sortOrder: 0, createdAt: 1 },
    { id: 'h-600036', accountId: 'broker', name: '招商银行', symbol: '600036.SH', market: 'A股', lastPrice: 30, sortOrder: 1, createdAt: 2 },
    { id: 'h-601398', accountId: 'broker', name: '工商银行', symbol: '601398', market: 'A股', lastPrice: 8, sortOrder: 2, createdAt: 3 },
    { id: 'h-510300', accountId: 'broker', name: '沪深300ETF', symbol: '510300', market: 'A股', lastPrice: 5, sortOrder: 3, createdAt: 4 },
  ]);
  await db.holdingTxns.bulkAdd([
    { id: 'tx-512890', accountId: 'broker', holdingId: 'h-512890', date: '2026-10-01', kind: 'buy', shares: 10000, price: 1.0, createdAt: 1 },
    { id: 'tx-600036', accountId: 'broker', holdingId: 'h-600036', date: '2026-10-01', kind: 'buy', shares: 500, price: 30, createdAt: 2 },
    { id: 'tx-601398', accountId: 'broker', holdingId: 'h-601398', date: '2026-10-01', kind: 'buy', shares: 1000, price: 8, createdAt: 3 },
    { id: 'tx-510300', accountId: 'broker', holdingId: 'h-510300', date: '2026-10-01', kind: 'buy', shares: 10000, price: 5, createdAt: 4 },
  ]);

  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      mode: 'rebalance',
      funds: [
        { id: 'f1', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 468, priceMicros: 1000000 } },
        { id: 'f2', name: '红利低波联接C', code: '007467', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 469, priceMicros: 1200000 } },
      ],
    },
  });
  await db.dividendStocks.bulkAdd([
    dividendStock('600036', '招商银行', 'core', 5000),
    { ...dividendStock('601398', '工商银行', 'core', 5000), shareMode: 'manual', manualShares: 0 },
  ]);

  const divId = await createPlanItem({
    name: '红利',
    categories: [],
    targetPercent: 10.5,
    planMode: 'dividend',
    ladderConfig: buildPresetLadderConfig('dividend_yield'),
  });
  const fundTargetId = await createPlanTarget({ planItemId: divId, label: '红利基金', targetPercent: 7.5, refKeys: [] });
  const stockTargetId = await createPlanTarget({ planItemId: divId, label: '红利股', targetPercent: 3, refKeys: [] });
  const broadId = await createPlanItem({ name: '宽基股票', categories: ['股票/ETF'], targetPercent: 20 });

  const status1 = await getPlanStatus();
  const div1 = status1.items.find(i => i.id === divId)!;
  const broad1 = status1.items.find(i => i.id === broadId)!;
  const fundTg1 = div1.targets.find(t => t.id === fundTargetId)!;
  const stockTg1 = div1.targets.find(t => t.id === stockTargetId)!;

  assert.equal(fundTg1.currentValue, 16000, '10,000 ETF + 6,000 non-portfolio OTC fund');
  assert.equal(div1.dividendGrids?.funds.find(g => g.fund.code === '512890')?.fundActual, 10000);
  assert.equal(div1.dividendGrids?.funds.find(g => g.fund.code === '007467')?.fundActual, 6000);
  assert.equal(stockTg1.currentValue, 15000, 'linked 600036 auto-attributed while manual 601398 is excluded');
  assert.equal(div1.currentValue, 31000);
  assert.equal(broad1.currentValue, 58000, '50,000 broad ETF + 8,000 manual-mode stock stay with broad equity');
  assert.equal(status1.unplanned.length, 0);
  assert.deepEqual((await db.planItems.get(divId))?.categories, []);
  assert.deepEqual((await db.planTargets.get(fundTargetId))?.refKeys, []);
  assert.deepEqual((await db.planTargets.get(stockTargetId))?.refKeys, []);
  assert.deepEqual(JSON.parse(await exportData()).planTargets.find((t: { id: string }) => t.id === fundTargetId).refKeys, []);

  // Explicit partial claim on h-512890 from another item takes 4,000 first; remaining 6,000 stays with dividend fund sleeve.
  const satelliteId = await createPlanItem({
    name: '卫星仓',
    categories: ['hold:h-512890'],
    allocations: [{ refKey: 'h:h-512890', amountMinor: 400000 }],
    targetPercent: 5,
  });
  const status2 = await getPlanStatus();
  const div2 = status2.items.find(i => i.id === divId)!;
  const sat2 = status2.items.find(i => i.id === satelliteId)!;
  assert.equal(sat2.currentValue, 4000);
  assert.equal(div2.targets.find(t => t.id === fundTargetId)?.currentValue, 12000);
  assert.equal(div2.dividendGrids?.funds.find(g => g.fund.code === '512890')?.fundActual, 6000);
  assert.equal(div2.currentValue, 27000);

  // Explicit full remainder claim on h-512890 overrides auto-recognition completely with zero double counting.
  await updatePlanItem(satelliteId, { allocations: [] });
  const status3 = await getPlanStatus();
  const div3 = status3.items.find(i => i.id === divId)!;
  assert.equal(status3.items.find(i => i.id === satelliteId)?.currentValue, 10000);
  assert.equal(div3.targets.find(t => t.id === fundTargetId)?.currentValue, 6000);
  assert.equal(div3.dividendGrids?.funds.find(g => g.fund.code === '512890')?.fundActual, 0);
  assert.equal(div3.currentValue, 21000);
});

test('explicit subcategory links, bond numeric codes, unpriced holdings, ladder symbol isolation, and divergent stock quotes stay consistent end-to-end', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const { deletePlanItem } = await import('../src/services/planService.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  await setPlanTargetTotal(3_300_000);
  await db.accounts.bulkAdd([
    { id: 'broker', name: '证券账户', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 },
    { id: 'bond-acct', name: '债券账户', category: '债券', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 2, sortOrder: 1 },
    { id: 'otc-acct', name: '红利联接C', category: '场外基金', type: 'asset', currency: 'CNY', productData: { code: '007467' }, createdAt: 3, sortOrder: 2 },
  ]);
  await db.records.bulkAdd([
    { id: 'r-broker', accountId: 'broker', date: '2026-10-30', amount: 170025, createdAt: 1 },
    { id: 'r-bond', accountId: 'bond-acct', date: '2026-10-30', amount: 5000, createdAt: 2 },
    { id: 'r-otc', accountId: 'otc-acct', date: '2026-10-30', amount: 6000, createdAt: 3 },
  ]);
  await db.holdings.bulkAdd([
    { id: 'h-512890', accountId: 'broker', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1.0, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 },
    { id: 'h-000001', accountId: 'broker', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.0, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 },
    { id: 'h-000001-of', accountId: 'broker', name: '华夏成长', symbol: '000001.OF', market: 'A股', lastPrice: 1.0, priceDate: '2026-10-30', sortOrder: 2, createdAt: 3 },
    { id: 'h-bond-007467', accountId: 'bond-acct', name: '同名编号债券', symbol: '007467', mode: 'balance', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 0, createdAt: 4 },
  ]);
  await db.holdingTxns.bulkAdd([
    { id: 'tx-512890', accountId: 'broker', holdingId: 'h-512890', date: '2026-10-01', kind: 'buy', shares: 10000, price: 1.0, createdAt: 1 },
    { id: 'tx-000001', accountId: 'broker', holdingId: 'h-000001', date: '2026-10-01', kind: 'buy', shares: 20000, price: 8.0, createdAt: 2 },
    { id: 'tx-000001-of', accountId: 'broker', holdingId: 'h-000001-of', date: '2026-10-01', kind: 'buy', shares: 25, price: 1.0, createdAt: 3 },
    { id: 'tx-bond', accountId: 'bond-acct', holdingId: 'h-bond-007467', date: '2026-10-01', kind: 'buy', shares: 0, price: 0, balanceSnapshot: 5000, createdAt: 4 },
  ]);

  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      mode: 'rebalance',
      funds: [
        { id: 'f1', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 468, priceMicros: 1000000 } },
        { id: 'f2', name: '红利联接C', code: '007467', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 469, priceMicros: 1200000 } },
      ],
    },
  });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });

  const divId = await createPlanItem({
    name: '红利',
    categories: [],
    targetPercent: 10.5,
    planMode: 'dividend',
    ladderConfig: buildPresetLadderConfig('dividend_yield'),
  });
  const fundTargetId = await createPlanTarget({ planItemId: divId, label: '红利基金', targetPercent: 7.5, refKeys: [] });
  const stockTargetId = await createPlanTarget({ planItemId: divId, label: '红利股', targetPercent: 3, refKeys: [] });
  const broadId = await createPlanItem({ name: '宽基股票', categories: ['股票/ETF'], targetPercent: 20 });
  const bondPlanId = await createPlanItem({ name: '债券计划', categories: ['债券'], targetPercent: 10 });
  const ladderId = await createPlanItem({
    name: '普通阶梯',
    categories: [],
    targetPercent: 10,
    planMode: 'ladder',
    ladderConfig: {
      kind: 'price',
      symbol: '000001',
      rows: [
        { id: 'low', triggerValue: 5, positionPercent: 100 },
        { id: 'high', triggerValue: 10, positionPercent: 0 },
      ],
    },
  });

  // 1) Bond 007467 stays in bond plan; ordinary 000001 price ladder keeps 000001's price (8.0), unaffected by 000001.OF (1.0).
  // 2) Stock 000001 at quote 11.50 triggers Sell Tier 1 (sell 5,000 of 20,000 shares); even with ledger price 8.0 (actual 160,000),
  //    stock target is 120,000 (-40,000 reduce), NEVER an increase.
  const st1 = await getPlanStatus();
  assert.equal(st1.items.find(i => i.id === bondPlanId)?.currentValue, 5000);
  const divSt1 = st1.items.find(i => i.id === divId)!;
  assert.equal(divSt1.dividendGrids?.funds.find(g => g.fund.code === '007467')?.fundActual, 6000);
  assert.equal(st1.items.find(i => i.id === ladderId)?.resolvedLadder?.quote, 8);
  const stockRow1 = divSt1.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(stockRow1);
  assert.equal(stockRow1.facts.status, 'sell');
  assert.equal(stockRow1.facts.shares, 5000);
  const stockTg1 = divSt1.targets.find(t => t.id === stockTargetId);
  assert.ok(stockTg1);
  assert.equal(stockTg1.currentValue, 160000);
  assert.equal(stockTg1.gridSubtotal?.targetMinor, 12000000);

  // Waiting quote (10.50) produces zero stock gap despite holding.lastPrice = 8.0.
  await db.dividendStocks.update('000001', { quote: { priceMinor: 1050, date: '2026-10-30 15:00' } });
  const stWaiting = await getPlanStatus();
  const stockTgWait = stWaiting.items.find(i => i.id === divId)?.targets.find(t => t.id === stockTargetId);
  assert.ok(stockTgWait);
  assert.equal(stockTgWait.gridSubtotal?.targetMinor, 16000000);

  // 3) Explicit target refKey under broad-equity item preserves its allocation before auto-dividend.
  const broadSubTargetId = await createPlanTarget({
    planItemId: broadId,
    label: '宽基子仓',
    targetPercent: 5,
    refKeys: ['h:h-512890'],
  });
  const stExplicitTarget = await getPlanStatus();
  assert.equal(stExplicitTarget.items.find(i => i.id === broadId)?.targets.find(t => t.id === broadSubTargetId)?.currentValue, 10000);
  assert.equal(stExplicitTarget.items.find(i => i.id === divId)?.targets.find(t => t.id === fundTargetId)?.currentValue, 6000);

  // 4) Assigning all 20,000 shares of 000001 to another item removes those shares from the dividend stock board & target.
  await db.dividendStocks.update('000001', { quote: { priceMinor: 1250, date: '2026-10-30 15:00' } });
  const claimStockItemId = await createPlanItem({
    name: '独立持股',
    categories: ['hold:h-000001'],
    targetPercent: 10,
  });
  const stClaimedStock = await getPlanStatus();
  const divClaimed = stClaimedStock.items.find(i => i.id === divId)!;
  assert.equal(divClaimed.targets.find(t => t.id === stockTargetId)?.currentValue, 0);
  assert.equal(divClaimed.targets.find(t => t.id === stockTargetId)?.gridSubtotal?.targetMinor, 0);
  await deletePlanItem(claimStockItemId);
  await updatePlanTarget(broadSubTargetId, { refKeys: [] });

  // 5) Unpriced unit holding (lastPrice = 0 on 10,000 ETF shares) marks allocation valuation incomplete and suppresses snapshot gaps/actions.
  await db.holdings.update('h-512890', { lastPrice: 0 });
  const [stUnpriced, acctOverview, allRecords, allHoldings, allTxns, allRates, allDivStocks, settings] = await Promise.all([
    getPlanStatus(),
    getAccountsWithLatest(),
    db.records.toArray(),
    db.holdings.toArray(),
    db.holdingTxns.toArray(),
    db.exchangeRates.toArray(),
    db.dividendStocks.toArray(),
    initializeSettings(),
  ]);
  assert.equal(stUnpriced.unavailableValuationCount, 1);
  const snap = buildPortableSnapshot({
    accounts: acctOverview.accounts,
    records: allRecords,
    holdings: allHoldings,
    transactions: allTxns,
    exchangeRates: allRates,
    planStatus: stUnpriced,
    dividendStocks: allDivStocks,
    settings,
  });
  assert.equal(snap.allocationPlan.valuationComplete, false);
  const snapDiv = snap.allocationPlan.items.find(i => i.id === divId)!;
  assert.equal(snapDiv.currentValue, null);
  assert.equal(snapDiv.gapValue, null);
  assert.equal(snapDiv.currentGapValue, null);
  assert.equal(snapDiv.action, null);
  // Missing ETF valuation must also suppress plan UI gaps while preserving known grid targets.
  const uiDivUnpriced = stUnpriced.items.find(i => i.id === divId)!;
  assert.equal(uiDivUnpriced.actualMissing, true);
  assert.equal(uiDivUnpriced.dynamicGapValue, 0);
  assert.equal(uiDivUnpriced.dividendGrids?.funds.find(g => g.fund.code === '512890')?.actualMissing, true);
  assert.equal(uiDivUnpriced.targets.find(t => t.id === fundTargetId)?.actualMissing, true);
});

test('manual stock sales, OTC stock-code collisions, non-CNY primary budgets, sibling partial claims, and unpriced partial stock claims stay consistent', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // A) Manual 20,000-share stock with no plan holdings: sell (11.50) and waiting (10.50) must never export increase actions.
  await setPlanTargetTotal(1_000_000);
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    shareMode: 'manual',
    manualShares: 20000,
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });
  const divId = await createPlanItem({ name: '红利', categories: [], targetPercent: 20, planMode: 'dividend' });
  const fundTargetId = await createPlanTarget({ planItemId: divId, label: '红利基金', targetPercent: 10, refKeys: [] });
  const stockTargetId = await createPlanTarget({ planItemId: divId, label: '红利股', targetPercent: 10, refKeys: [] });

  for (const priceMinor of [1150, 1050]) {
    await db.dividendStocks.update('000001', { quote: { priceMinor, date: '2026-10-30 15:00' } });
    const stManual = await getPlanStatus();
    const divManual = stManual.items.find(i => i.id === divId)!;
    assert.equal(divManual.actualMissing, true);
    assert.equal(divManual.dynamicGapValue, 0);
    const snapManual = buildPortableSnapshot({
      accounts: [], records: [], holdings: [], transactions: [], exchangeRates: [],
      planStatus: stManual, settings: await initializeSettings(),
    });
    const snapItem = snapManual.allocationPlan.items.find(i => i.id === divId)!;
    assert.equal(snapItem.action, null);
    assert.equal(snapItem.gapValue, null);
    assert.equal(snapItem.targets.find(t => t.id === stockTargetId)?.action, null);
  }

  // B) Configured OTC fund 000001 must not capture unconfigured 000001.SZ A-share holding;
  //    and a generic sibling claiming 1,000 of a 9,400 ETF leaves 8,400 for the dividend fund sleeve.
  await db.dividendStocks.clear();
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-b', accountId: 'broker', date: '2026-10-30', amount: 19400, createdAt: 1 });
  await db.holdings.bulkAdd([
    { id: 'h-pingan', accountId: 'broker', name: '平安银行', symbol: '000001.SZ', market: 'A股', lastPrice: 10, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 },
    { id: 'h-etf', accountId: 'broker', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 9.4, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 },
  ]);
  await db.holdingTxns.bulkAdd([
    { id: 'tx-p', accountId: 'broker', holdingId: 'h-pingan', date: '2026-10-01', kind: 'buy', shares: 1000, price: 10, createdAt: 1 },
    { id: 'tx-e', accountId: 'broker', holdingId: 'h-etf', date: '2026-10-01', kind: 'buy', shares: 1000, price: 9.4, createdAt: 2 },
  ]);
  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-otc', name: '华夏成长混合', code: '000001', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 450, priceMicros: 1000000 } },
        { id: 'f-etf', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 5000, reference: { asOf: '2026-10-01', indexYieldBps: 450, priceMicros: 9400000 } },
      ],
    },
  });
  const siblingId = await createPlanTarget({
    planItemId: divId,
    label: '自定义子仓',
    targetPercent: 2,
    refKeys: ['h:h-etf'],
    allocations: [{ refKey: 'h:h-etf', amountMinor: 100000 }],
  });
  const broadId = await createPlanItem({ name: '宽基', categories: ['股票/ETF'], targetPercent: 30, ladderConfig: buildPresetLadderConfig('dividend_yield') });

  const stB = await getPlanStatus();
  const divB = stB.items.find(i => i.id === divId)!;
  assert.equal(stB.items.find(i => i.id === broadId)?.currentValue, 10000, '000001.SZ stays in broad equity');
  assert.equal(divB.dividendGrids?.funds.find(g => g.fund.code === '000001')?.fundActual, 0);
  assert.equal(divB.targets.find(t => t.id === siblingId)?.currentValue, 1000);
  assert.equal(divB.targets.find(t => t.id === fundTargetId)?.currentValue, 8400);
  assert.equal(divB.dividendGrids?.funds.find(g => g.fund.code === '512890')?.fundActual, 8400);
  assert.equal(divB.currentValue, 9400);

  // C) USD primary currency (USD/CNY = 7) converts stock sleeve budget to CNY before building grid and back to USD once.
  await db.planTargets.delete(siblingId);
  await updateSettings({ primaryCurrency: 'USD', dividendFundPlan: defaultDividendFundPlan() });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(100_000); // 10% stock sleeve = USD 10,000 = CNY 70,000
  await db.holdings.update('h-pingan', { symbol: '000001', lastPrice: 9.4 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 940, date: '2026-10-30 15:00' },
  });
  await db.planTargets.delete(fundTargetId);

  const stUsd = await getPlanStatus();
  const divUsd = stUsd.items.find(i => i.id === divId)!;
  const usdBoardRow = divUsd.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(usdBoardRow);
  assert.equal(usdBoardRow.facts.status, 'buy');
  assert.equal(usdBoardRow.plan.buyRows[1]?.targetShares, 3500);
  assert.equal(divUsd.dynamicTargetValue, 5000);
  assert.ok(Math.abs(divUsd.dynamicGapValue - 3657.14) < 0.01);

  // D) Unpriced stock (lastPrice = 0) with a separate 1,500 CNY monetary claim marks the stock grid pending instead of 0 shares.
  await updateSettings({ primaryCurrency: 'CNY' });
  await setPlanTargetTotal(700_000); // 10% stock sleeve = CNY 70,000
  await db.holdings.update('h-pingan', { lastPrice: 0 });
  await createPlanItem({
    name: '定额认领',
    categories: ['hold:h-pingan'],
    allocations: [{ refKey: 'h:h-pingan', amountMinor: 150000 }],
    targetPercent: 5,
  });
  const stUnpricedSplit = await getPlanStatus();
  const divSplit = stUnpricedSplit.items.find(i => i.id === divId)!;
  assert.equal(divSplit.quoteMissing, true);
  assert.equal(divSplit.actualMissing, true);
  assert.equal(divSplit.dynamicGapValue, 0);
  const splitRow = divSplit.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(splitRow);
  assert.equal(splitRow.shareAttributionPending, true);
  assert.equal(splitRow.facts.status, 'quote_unverified');
  assert.equal(splitRow.facts.shares, 0);
  const acctDataSplit = await getAccountsWithLatest();
  const snapSplit = buildPortableSnapshot({
    accounts: acctDataSplit.accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: await db.exchangeRates.toArray(),
    planStatus: stUnpricedSplit,
    settings: await initializeSettings(),
  });
  assert.equal(snapSplit.allocationPlan.items.find(i => i.id === divId)?.action, null);
  assert.equal(snapSplit.allocationPlan.items.find(i => i.id === divId)?.gapValue, null);
});

test('covered/below-lot stock tiers, future transactions, duplicate dividend items, and empty FX-free stock sleeves reconcile cleanly', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // 1) Covered buy tier (3,000 stock budget, quote 9.40, 100 held shares -> status='covered', suggestedShares=0) produces 0 gap and on_track.
  await setPlanTargetTotal(30_000); // 10% stock sleeve = 3,000 CNY
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-b', accountId: 'broker', date: '2026-10-30', amount: 940, createdAt: 1 });
  await db.holdings.add({ id: 'h-pa', accountId: 'broker', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 9.4, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-pa-1', accountId: 'broker', holdingId: 'h-pa', date: '2026-10-01', kind: 'buy', shares: 100, price: 9.4, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 940, date: '2026-10-30 15:00' },
  });
  const div1Id = await createPlanItem({ name: '红利一', categories: [], targetPercent: 10, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  const stock1Id = await createPlanTarget({ planItemId: div1Id, label: '红利股', targetPercent: 10, refKeys: [] });

  const stCovered = await getPlanStatus();
  const divCovered = stCovered.items.find(i => i.id === div1Id)!;
  const coveredRow = divCovered.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(coveredRow);
  assert.equal(coveredRow.facts.status, 'covered');
  assert.equal(divCovered.dynamicTargetValue, 940);
  assert.equal(divCovered.dynamicGapValue, 0);
  const snapCovered = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stCovered,
    settings: await initializeSettings(),
  });
  assert.equal(snapCovered.allocationPlan.items[0].currentTargetValue, 940);
  assert.equal(snapCovered.allocationPlan.items[0].gapValue, 0);
  assert.equal(snapCovered.allocationPlan.items[0].action, 'on_track');
  assert.equal(snapCovered.allocationPlan.items[0].targets[0].gapValue, 0);
  assert.equal(snapCovered.allocationPlan.items[0].targets[0].action, 'on_track');

  // 2) Unlinked future-only purchase (2026-11-15 > 2026-10-30) is excluded from dividend attribution;
  //    a future-dated sale on an active dividend holding preserves as-of board shares while flagging actualMissing.
  await db.holdings.add({ id: 'h-future-only', accountId: 'broker', name: '招商银行', symbol: '600036', market: 'A股', lastPrice: 30, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 });
  await db.holdingTxns.add({ id: 'tx-future-buy', accountId: 'broker', holdingId: 'h-future-only', date: '2026-11-15', kind: 'buy', shares: 100, price: 30, createdAt: 3 });
  await db.dividendStocks.add({
    ...dividendStock('600036', '招商银行', 'core', 0),
    quote: { priceMinor: 3000, date: '2026-10-30 15:00' },
  });
  await db.dividendStocks.update('000001', { quote: { priceMinor: 1050, date: '2026-10-30 15:00' } });
  const stFutureBuyOnly = await getPlanStatus();
  const divFutureBuyOnly = stFutureBuyOnly.items.find(i => i.id === div1Id)!;
  assert.equal(divFutureBuyOnly.currentValue, 940, 'unlinked future purchase of 600036 is excluded from dividend attribution');
  assert.equal(divFutureBuyOnly.dynamicTargetValue, 940);
  assert.equal(divFutureBuyOnly.dynamicGapValue, 0);

  await db.holdingTxns.add({ id: 'tx-future-sell', accountId: 'broker', holdingId: 'h-pa', date: '2026-11-15', kind: 'sell', shares: 100, price: 10.5, createdAt: 4 });
  const stFutureSell = await getPlanStatus();
  const divFutureSell = stFutureSell.items.find(i => i.id === div1Id)!;
  assert.equal(divFutureSell.actualMissing, true, 'post-asOf sale on held dividend stock suppresses false gap');
  assert.equal(
    divFutureSell.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001')?.plan.shares,
    100,
    'board keeps as-of 100 shares',
  );
  await db.holdingTxns.delete('tx-future-sell');

  // 3) Multiple dividend items do not duplicate global fund or stock grids.
  await db.holdings.add({ id: 'h-etf', accountId: 'broker', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 2, createdAt: 3 });
  await db.holdingTxns.add({ id: 'tx-etf', accountId: 'broker', holdingId: 'h-etf', date: '2026-10-01', kind: 'buy', shares: 600, price: 1, createdAt: 4 });
  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [{ id: 'f1', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 450, priceMicros: 1000000 } }],
    },
  });
  await setPlanTargetTotal(20_000);
  const fund1Id = await createPlanTarget({ planItemId: div1Id, label: '红利基金', targetPercent: 10, refKeys: [] });
  const div2Id = await createPlanItem({ name: '红利二', categories: [], targetPercent: 20, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: div2Id, label: '红利基金', targetPercent: 10, refKeys: [] });
  await createPlanTarget({ planItemId: div2Id, label: '红利股', targetPercent: 10, refKeys: [] });

  const stDup = await getPlanStatus();
  const d1 = stDup.items.find(i => i.id === div1Id)!;
  const d2 = stDup.items.find(i => i.id === div2Id)!;
  assert.equal(d1.targets.find(t => t.id === fund1Id)?.gridSubtotal?.targetMinor, 60000);
  assert.equal(d1.targets.find(t => t.id === stock1Id)?.gridSubtotal?.targetMinor, 94000);
  assert.equal(d2.dynamicTargetValue, 0);
  assert.equal(d2.dynamicGapValue, 0);
  assert.equal(d2.reserveNeededValue, 4000);

  // 4) Empty stock sleeve under USD primary currency with no cached FX rates resolves to 0 target and full reserve.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD' });
  await setPlanTargetTotal(10_000);
  const emptyUsdDivId = await createPlanItem({ name: 'USD Dividend', categories: [], targetPercent: 20, planMode: 'dividend' });
  await createPlanTarget({ planItemId: emptyUsdDivId, role: 'dividend_stock', label: 'Dividend Stocks', targetPercent: 20, refKeys: [] });
  const stEmptyUsd = await getPlanStatus();
  assert.equal(stEmptyUsd.items[0].quoteMissing, false);
  assert.equal(stEmptyUsd.items[0].dynamicTargetValue, 0);
  assert.equal(stEmptyUsd.totalReserveNeededValue, 2000);
});

test('pre-release boundary regressions: float share splits, OTC/stock 000001 collision, multi-stock FX rounding, CNY workbench sync, held 0-weight fund, and non-dividend future txns', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { createHolding, addHoldingTxn } = await import('../src/services/holdingService.ts');
  const { loadDividendWorkbenchReadOnly } = await import('../src/services/dividendService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const { deletePlanItem, syncDividendSleeveBudgetsFromPlan } = await import('../src/services/planService.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));
  await store.table('ledgers').put({ ...pingAnOfficialLedger('2026-10-30'), code: '600036' });

  // 1) Split 400-share position (500 shares @ 8.03 with explicit 803 claim) matches direct 400-share sale at 11.50.
  await setPlanTargetTotal(20_000);
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-b', accountId: 'broker', date: '2026-10-30', amount: 4015, createdAt: 1 });
  await db.holdings.add({ id: 'h-pa', accountId: 'broker', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.03, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-pa', accountId: 'broker', holdingId: 'h-pa', date: '2026-10-01', kind: 'buy', shares: 500, price: 8.03, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });
  const divId = await createPlanItem({ name: '红利', categories: [], targetPercent: 50, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: divId, role: 'dividend_stock', label: '红利股', targetPercent: 50, refKeys: [] });
  const claimId = await createPlanItem({
    name: '卫星认领',
    categories: ['hold:h-pa'],
    allocations: [{ refKey: 'h:h-pa', amountMinor: 80300 }],
    targetPercent: 10,
  });

  const stSplit = await getPlanStatus();
  const snapSplit = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stSplit,
    settings: await initializeSettings(),
  });
  const splitDivSnap = snapSplit.allocationPlan.items.find(i => i.id === divId)!;
  assert.equal(splitDivSnap.currentTargetValue, 2409);
  assert.equal(splitDivSnap.gapValue, -803);
  assert.equal(splitDivSnap.action, 'reduce');

  await deletePlanItem(claimId);
  await db.holdingTxns.update('tx-pa', { shares: 400 });
  await db.records.update('rec-b', { amount: 3212 });
  const stDirect = await getPlanStatus();
  const snapDirect = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stDirect,
    settings: await initializeSettings(),
  });
  const directDivSnap = snapDirect.allocationPlan.items.find(i => i.id === divId)!;
  assert.equal(directDivSnap.currentTargetValue, splitDivSnap.currentTargetValue);
  assert.equal(directDivSnap.gapValue, splitDivSnap.gapValue);
  assert.equal(directDivSnap.action, splitDivSnap.action);

  // 2) OTC fund 000001 (华夏成长混合) + linked stock 000001: raw-symbol unit holding named 华夏成长混合 routes to fund sleeve, not stock sleeve.
  await db.holdings.delete('h-pa');
  await db.holdingTxns.delete('tx-pa');
  await db.holdings.add({ id: 'h-huaxia', accountId: 'broker', name: '华夏成长混合', symbol: '000001', market: 'A股', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 0, createdAt: 2 });
  await db.holdingTxns.add({ id: 'tx-huaxia', accountId: 'broker', holdingId: 'h-huaxia', date: '2026-10-01', kind: 'buy', shares: 10000, price: 1, createdAt: 2 });
  await db.records.update('rec-b', { amount: 10000 });
  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-hx', name: '华夏成长混合', code: '000001', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 550, priceMicros: 1000000 } },
      ],
    },
  });
  const fundTargetId = await createPlanTarget({ planItemId: divId, role: 'dividend_fund', label: '红利基金', targetPercent: 20, refKeys: [] });
  const stOtc = await getPlanStatus();
  const divOtc = stOtc.items.find(i => i.id === divId)!;
  assert.equal(divOtc.dividendGrids?.funds[0]?.fundActual, 10000);
  assert.equal(divOtc.targets.find(t => t.id === fundTargetId)?.currentValue, 10000);
  assert.equal(divOtc.dividendGrids?.board?.stocks.find(r => r.plan.code === '000001')?.plan.shares, 0);

  // 3) Held zero-weight fund with no yield stays pending (null gap/action, never -10000 reduce).
  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-zero', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 0 },
      ],
    },
  });
  await db.holdings.clear();
  await db.holdingTxns.clear();
  await db.holdings.add({ id: 'h-512890', accountId: 'broker', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 0, createdAt: 3 });
  await db.holdingTxns.add({ id: 'tx-512890', accountId: 'broker', holdingId: 'h-512890', date: '2026-10-01', kind: 'buy', shares: 10000, price: 1, createdAt: 3 });
  await db.records.update('rec-b', { amount: 10000 });
  const stZeroWeight = await getPlanStatus();
  const divZeroWeight = stZeroWeight.items.find(i => i.id === divId)!;
  assert.equal(divZeroWeight.quoteMissing, true);
  const snapZeroWeight = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stZeroWeight,
    settings: await initializeSettings(),
  });
  const snapZeroDiv = snapZeroWeight.allocationPlan.items.find(i => i.id === divId)!;
  const snapZeroFundSleeve = snapZeroDiv.targets.find(t => t.id === fundTargetId)!;
  assert.equal(snapZeroFundSleeve.gridPending, true);
  assert.equal(snapZeroFundSleeve.gapValue, null);
  assert.equal(snapZeroFundSleeve.action, null);
  assert.equal(snapZeroDiv.gapValue, null);
  assert.equal(snapZeroDiv.action, null);

  // 4) Two waiting stocks worth CNY 940 each under USD/CNY = 7 reconcile to USD 268.57 with zero gap and 19731.43 reserve;
  //    and workbench budget sync converts USD 10,000 stock sleeve to CNY 7,000,000 minor units (3,500 target shares).
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(20_000); // USD 20,000 base
  await db.accounts.add({ id: 'broker-cny', name: 'A股证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-fx', accountId: 'broker-cny', date: '2026-10-30', amount: 1880, createdAt: 1 });
  await db.holdings.bulkAdd([
    { id: 'h-s1', accountId: 'broker-cny', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 10.5, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 },
    { id: 'h-s2', accountId: 'broker-cny', name: '招商银行', symbol: '600036', market: 'A股', lastPrice: 10.5, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 },
  ]);
  // 89.5238095... or exact 940 CNY: 94 shares @ 10.00 = 940 CNY each (waiting between buy/sell tiers at quote 10.00).
  await db.holdings.update('h-s1', { lastPrice: 10 });
  await db.holdings.update('h-s2', { lastPrice: 10 });
  await db.holdingTxns.bulkAdd([
    { id: 'tx-s1', accountId: 'broker-cny', holdingId: 'h-s1', date: '2026-10-01', kind: 'buy', shares: 94, price: 10, createdAt: 1 },
    { id: 'tx-s2', accountId: 'broker-cny', holdingId: 'h-s2', date: '2026-10-01', kind: 'buy', shares: 94, price: 10, createdAt: 2 },
  ]);
  await db.dividendStocks.bulkAdd([
    { ...dividendStock('000001', '平安银行', 'core', 10000), quote: { priceMinor: 1000, date: '2026-10-30 15:00' } },
    { ...dividendStock('600036', '招商银行', 'core', 0), quote: { priceMinor: 1000, date: '2026-10-30 15:00' } },
  ]);
  const usdDivId = await createPlanItem({ name: 'USD Dividend', categories: [], targetPercent: 100, planMode: 'dividend' });
  await createPlanTarget({ planItemId: usdDivId, role: 'dividend_stock', label: 'Dividend Stocks', targetPercent: 50, refKeys: [] }); // USD 10,000 sleeve = CNY 70,000

  const stTwoWaiting = await getPlanStatus();
  const usdDiv = stTwoWaiting.items[0];
  assert.equal(usdDiv.dynamicTargetValue, 268.57);
  assert.equal(usdDiv.dynamicGapValue, 0);
  assert.equal(usdDiv.reserveNeededValue, 19731.43);

  const syncedChanged = await syncDividendSleeveBudgetsFromPlan(stTwoWaiting, await initializeSettings());
  assert.equal(syncedChanged, true);
  const syncedSettings = await initializeSettings();
  assert.equal(syncedSettings.dividendBudgetMinor, 7_000_000);
  await db.dividendStocks.update('000001', { quote: { priceMinor: 910, date: '2026-10-30 15:00' } });
  const stSyncedBoard = await getPlanStatus();
  const boardRow = stSyncedBoard.items[0].dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(boardRow);
  const wb = await loadDividendWorkbenchReadOnly();
  assert.equal(wb.budgetMinor, 7_000_000);
  assert.equal(boardRow.plan.budgetMinor, 7_000_000);
  assert.equal(boardRow.plan.buyRows[1]?.targetShares, 3500);

  // Without cached FX rate, persisted CNY budget is preserved rather than overwritten with USD.
  await db.exchangeRates.clear();
  await setPlanTargetTotal(30_000);
  const stNoFx = await getPlanStatus();
  const noFxChanged = await syncDividendSleeveBudgetsFromPlan(stNoFx, await initializeSettings());
  assert.equal(noFxChanged, false);
  assert.equal((await initializeSettings()).dividendBudgetMinor, 7_000_000);

  // 5) Non-dividend category plan with future-dated purchase via addHoldingTxn stays consistent with snapshot holdings and totalAssets.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'CNY' });
  await db.accounts.add({ id: 'etf-acct', name: 'ETF账户', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  const etfId = await createHolding('etf-acct', { name: '沪深300ETF', symbol: '510300', market: 'A股', lastPrice: 5, priceDate: '2026-10-30' });
  await addHoldingTxn('etf-acct', etfId, { date: '2026-11-15', kind: 'buy', shares: 200, price: 5 });
  await createPlanItem({ name: '指数配置', categories: ['股票/ETF'], targetPercent: 100 });

  const stOrdinaryFuture = await getPlanStatus();
  const snapOrdinaryFuture = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stOrdinaryFuture,
    settings: await initializeSettings(),
  });
  assert.equal(snapOrdinaryFuture.totals.assets, 1000);
  assert.equal(snapOrdinaryFuture.accounts[0].holdings[0].marketValue, 1000);
  assert.equal(snapOrdinaryFuture.allocationPlan.valuationComplete, true);
  assert.equal(snapOrdinaryFuture.allocationPlan.items[0].currentValue, 1000);
  assert.equal(snapOrdinaryFuture.allocationPlan.items[0].gapValue, 0);
  assert.equal(snapOrdinaryFuture.allocationPlan.items[0].action, 'on_track');
});

test('round-2 pre-release regressions: unpriced future full sale, FX partial sale single rounding, 101x1.025 half-cent gap, failed fund quote refresh, fund yield snapshot event, and split-item sleeve budget sync', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const {
    refreshDividendFundYields,
    resolveDividendSleeveBudgetsInCny,
    syncDividendSleeveBudgetsFromPlan,
  } = await import('../src/services/planService.ts');
  const { PORTABLE_SNAPSHOT_REQUEST_EVENT } = await import('../src/services/portableSnapshotEvents.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // 1) Unpriced holding (lastPrice = 0) with 1,000 as-of shares and a future full sale retains 1,000 board shares (covered, never buy 1,000).
  await setPlanTargetTotal(100_000);
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-1', accountId: 'broker', date: '2026-10-30', amount: 0, createdAt: 1 });
  await db.holdings.add({ id: 'h-pa', accountId: 'broker', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 0, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.bulkAdd([
    { id: 'tx-buy', accountId: 'broker', holdingId: 'h-pa', date: '2026-10-01', kind: 'buy', shares: 1000, price: 9.4, createdAt: 1 },
    { id: 'tx-future-full-sell', accountId: 'broker', holdingId: 'h-pa', date: '2026-11-15', kind: 'sell', shares: 1000, price: 9.4, createdAt: 2 },
  ]);
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 940, date: '2026-10-30 15:00' },
  });
  const div1 = await createPlanItem({ name: '红利', categories: [], targetPercent: 20, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: div1, role: 'dividend_stock', label: '红利股', targetPercent: 20, refKeys: [] });

  const stUnpricedFutureSale = await getPlanStatus();
  const rowUnpricedFutureSale = stUnpricedFutureSale.items[0].dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(rowUnpricedFutureSale);
  assert.equal(rowUnpricedFutureSale.plan.shares, 1000);
  assert.equal(rowUnpricedFutureSale.facts.status, 'covered');
  assert.equal(stUnpricedFutureSale.items[0].actualMissing, true);
  assert.equal(stUnpricedFutureSale.items[0].dynamicGapValue, 0);
  const snapUnpricedFutureSale = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stUnpricedFutureSale,
    settings: await initializeSettings(),
  });
  assert.equal(snapUnpricedFutureSale.allocationPlan.items[0].gapValue, null);
  assert.equal(snapUnpricedFutureSale.allocationPlan.items[0].action, null);

  // 2) Partial stock sale under USD/CNY = 7 (400 shares @ CNY 8.03, 100-share sale -> 300 shares) rounds once to USD 344.14 and reserve 655.86.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(10_000); // 10% sleeve = USD 1,000
  await db.accounts.add({ id: 'broker-fx', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-fx', accountId: 'broker-fx', date: '2026-10-30', amount: 3212, createdAt: 1 });
  await db.holdings.add({ id: 'h-pa-fx', accountId: 'broker-fx', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.03, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-pa-400', accountId: 'broker-fx', holdingId: 'h-pa-fx', date: '2026-10-01', kind: 'buy', shares: 400, price: 8.03, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });
  const usdDiv = await createPlanItem({ name: 'USD Div', categories: [], targetPercent: 10, planMode: 'dividend' });
  await createPlanTarget({ planItemId: usdDiv, role: 'dividend_stock', label: 'Stocks', targetPercent: 10, refKeys: [] });

  const stPartialSale = await getPlanStatus();
  assert.equal(stPartialSale.items[0].dynamicTargetValue, 344.14);
  assert.equal(stPartialSale.items[0].reserveNeededValue, 655.86);

  await db.holdingTxns.update('tx-pa-400', { shares: 300 });
  await db.records.update('rec-fx', { amount: 2409 });
  await db.dividendStocks.update('000001', { quote: { priceMinor: 1000, date: '2026-10-30 15:00' } });
  const stDirect300 = await getPlanStatus();
  assert.equal(stDirect300.items[0].dynamicTargetValue, 344.14);
  assert.equal(stDirect300.items[0].reserveNeededValue, 655.86);

  // 3) 101 ETF units @ CNY 1.025 (= 103.525 -> 103.53) against a 6,000 grid target produces 5,896.47 gap on both parent and sleeve.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-half', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 600, priceMicros: 1_025_000 } },
      ],
    },
  });
  await setPlanTargetTotal(100_000); // 10% fund sleeve = 10,000 -> 60% tier = 6,000
  await db.accounts.add({ id: 'acct-half', name: 'ETF', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-half', accountId: 'acct-half', date: '2026-10-30', amount: 103.53, createdAt: 1 });
  await db.holdings.add({ id: 'h-half', accountId: 'acct-half', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1.025, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-half', accountId: 'acct-half', holdingId: 'h-half', date: '2026-10-01', kind: 'buy', shares: 101, price: 1.025, createdAt: 1 });
  const halfDivId = await createPlanItem({ name: '红利', categories: [], targetPercent: 10, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  const halfFundId = await createPlanTarget({ planItemId: halfDivId, role: 'dividend_fund', label: '红利基金', targetPercent: 10, refKeys: [] });

  const stHalf = await getPlanStatus();
  assert.equal(stHalf.items[0].dynamicGapValue, 5896.47);
  const snapHalf = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stHalf,
    settings: await initializeSettings(),
  });
  assert.equal(snapHalf.accounts[0].holdings[0].marketValue, 103.525);
  assert.equal(snapHalf.allocationPlan.items[0].gapValue, 5896.47);
  assert.equal(snapHalf.allocationPlan.items[0].targets.find(t => t.id === halfFundId)?.gapValue, 5896.47);

  // 4) Failed ETF quote refresh (prior-day 0.80 quote + quoteFailedAt) suppresses gap/action in v12 snapshot while keeping strategic quota.
  await db.holdings.clear();
  await db.holdingTxns.clear();
  await db.records.update('rec-half', { amount: 0 });
  await updateSettings({
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        {
          id: 'f-failed',
          name: '红利低波ETF',
          code: '512890',
          indexKind: 'other',
          weightBps: 10000,
          reference: { asOf: '2026-10-01', indexYieldBps: 450, priceMicros: 1_000_000 },
          quote: { priceMicros: 800_000, date: '2026-10-29 15:00', fetchedAt: Date.parse('2026-10-29T07:05:00Z') },
          quoteFailedAt: Date.parse('2026-10-30T07:05:00Z'),
        },
      ],
    },
  });
  const stFailedFundQuote = await getPlanStatus();
  assert.equal(stFailedFundQuote.items[0].quoteMissing, true);
  assert.equal(stFailedFundQuote.items[0].dynamicGapValue, 0);
  const snapFailedFundQuote = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stFailedFundQuote,
    settings: await initializeSettings(),
  });
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].targetValue, 10000);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].currentTargetValue, null);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].gapValue, null);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].action, null);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].targets[0].targetAmount, 10000);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].targets[0].gapValue, null);
  assert.equal(snapFailedFundQuote.allocationPlan.items[0].targets[0].action, null);

  // 5) Fund yield market refresh requests a portable snapshot when cache entries update.
  const triggers: string[] = [];
  const winTarget = new EventTarget();
  winTarget.addEventListener(PORTABLE_SNAPSHOT_REQUEST_EVENT, event => {
    triggers.push((event as CustomEvent<{ reason: string }>).detail.reason);
  });
  const globalRecord = globalThis as Record<string, unknown>;
  const prevWindow = globalRecord.window;
  globalRecord.window = winTarget;
  const originalFetch = globalThis.fetch;
  const fundMarketStore = new Dexie('FortunaDividendFundYieldCache');
  fundMarketStore.version(1).stores({ entries: 'key' });
  context.after(async () => { await fundMarketStore.table('entries').clear(); fundMarketStore.close(); });
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      const body = url.includes('FundMNBonusDetail')
        ? { Success: true, Datas: null }
        : { Success: true, Datas: [{ FSRQ: '2026-10-30', DWJZ: '1.2750' }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const res = await refreshDividendFundYields(
      [{ id: 'otc-1', name: '测试红利混合', code: '007467', indexKind: 'other', weightBps: 10000 }],
      { force: true },
    );
    assert.ok(res.updated > 0);
    assert.ok(triggers.includes('dividend-fund-yields-refreshed'));
  } finally {
    globalThis.fetch = originalFetch;
    if (prevWindow === undefined) delete globalRecord.window;
    else globalRecord.window = prevWindow;
  }

  // 6) Separate dividend items owning fund (10%) and stock (30%) sleeves resolve both budgets independently.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: defaultDividendFundPlan(),
  });
  await setPlanTargetTotal(100_000);
  const itemFundOnly = await createPlanItem({ name: '红利基金项', categories: [], targetPercent: 10, planMode: 'dividend' });
  await createPlanTarget({ planItemId: itemFundOnly, role: 'dividend_fund', label: '红利基金', targetPercent: 10, refKeys: [] });
  const itemStockOnly = await createPlanItem({ name: '红利个股项', categories: [], targetPercent: 30, planMode: 'dividend' });
  await createPlanTarget({ planItemId: itemStockOnly, role: 'dividend_stock', label: '红利股', targetPercent: 30, refKeys: [] });

  const stSplitItems = await getPlanStatus();
  const resolvedSplit = resolveDividendSleeveBudgetsInCny(stSplitItems, 'CNY', 1);
  assert.equal(resolvedSplit.fundBudgetMinor, 1_000_000);
  assert.equal(resolvedSplit.stockBudgetMinor, 3_000_000);
  await syncDividendSleeveBudgetsFromPlan(stSplitItems, await initializeSettings());
  const savedAfterSplitSync = await initializeSettings();
  assert.equal(savedAfterSplitSync.dividendBudgetMinor, 3_000_000);
  assert.equal(savedAfterSplitSync.dividendFundPlan?.budgetMinor, 1_000_000);
});

test('round-3 pre-release regressions: stock fee kind vs fund-name hint, 101x1.005-90.00 partial claim cent accuracy, 900->700 FX rational partial sale, and 4065/20000 20.33% parent ratio', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // 1) Stock holding named "平安银行（红利指数）" with securityFeeKind='stock' retains 5,100 shares, 47,940 actual, covered status, and 0 gap.
  await setPlanTargetTotal(100_000);
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec', accountId: 'broker', date: '2026-10-30', amount: 47_940, createdAt: 1 });
  await db.holdings.add({
    id: 'h-pa', accountId: 'broker', name: '平安银行（红利指数）', symbol: '000001',
    market: 'A股', securityFeeKind: 'stock', lastPrice: 9.4, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1,
  });
  await db.holdingTxns.add({ id: 'tx-pa', accountId: 'broker', holdingId: 'h-pa', date: '2026-10-01', kind: 'buy', shares: 5100, price: 9.4, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 940, date: '2026-10-30 15:00' },
  });
  const divId = await createPlanItem({ name: '红利', categories: [], targetPercent: 100, planMode: 'dividend' });
  await createPlanTarget({ planItemId: divId, role: 'dividend_stock', label: '红利股', targetPercent: 100, refKeys: [] });

  const stWithSuffix = await getPlanStatus();
  const rowWithSuffix = stWithSuffix.items[0].dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(rowWithSuffix);
  assert.equal(rowWithSuffix.plan.shares, 5100);
  assert.equal(rowWithSuffix.facts.status, 'covered');
  assert.equal(stWithSuffix.items[0].currentValue, 47_940);
  assert.equal(stWithSuffix.items[0].dynamicGapValue, 0);

  await db.holdings.update('h-pa', { name: '平安银行' });
  const stPlainName = await getPlanStatus();
  assert.equal(stPlainName.items[0].currentValue, stWithSuffix.items[0].currentValue);
  assert.equal(stPlainName.items[0].dynamicTargetValue, stWithSuffix.items[0].dynamicTargetValue);
  assert.equal(stPlainName.items[0].dynamicGapValue, stWithSuffix.items[0].dynamicGapValue);

  // 2) 101 ETF units @ 1.005 (= 101.505) minus explicit 90.00 claim leaves 11.505 (11.51) -> 588.49 gap against 600.00 target.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-etf', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 600, priceMicros: 1_005_000 } },
      ],
    },
  });
  await setPlanTargetTotal(10_000); // 10% fund sleeve = 1,000 -> 60% tier = 600.00
  await db.accounts.add({ id: 'acct-etf', name: 'ETF', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-etf', accountId: 'acct-etf', date: '2026-10-30', amount: 101.51, createdAt: 1 });
  await db.holdings.add({ id: 'h-etf', accountId: 'acct-etf', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1.005, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-etf', accountId: 'acct-etf', holdingId: 'h-etf', date: '2026-10-01', kind: 'buy', shares: 101, price: 1.005, createdAt: 1 });
  const etfDivId = await createPlanItem({ name: '红利', categories: [], targetPercent: 10, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  const etfFundId = await createPlanTarget({ planItemId: etfDivId, role: 'dividend_fund', label: '红利基金', targetPercent: 10, refKeys: [] });
  await createPlanItem({
    name: '定额认领',
    categories: ['hold:h-etf'],
    allocations: [{ refKey: 'h:h-etf', amountMinor: 9000 }],
    targetPercent: 1,
  });

  const stClaim = await getPlanStatus();
  const claimDiv = stClaim.items.find(i => i.id === etfDivId)!;
  assert.equal(claimDiv.dynamicGapValue, 588.49);
  const snapClaim = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stClaim,
    settings: await initializeSettings(),
  });
  const snapClaimDiv = snapClaim.allocationPlan.items.find(i => i.id === etfDivId)!;
  assert.equal(snapClaimDiv.gapValue, 588.49);
  assert.equal(snapClaimDiv.targets.find(t => t.id === etfFundId)?.gapValue, 588.49);

  // 3) Partial stock sale under USD/CNY = 6.72 (900 shares @ CNY 8.07, 200-share sale -> 700 shares = 5649 / 6.72 = 840.625 USD)
  //    rounds half-up to USD 840.63 target, 159.37 reserve, and -240.17 gap, matching a direct 700-share holding.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 6.72, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(10_000); // 10% sleeve = USD 1,000
  await db.accounts.add({ id: 'acct-fx2', name: 'A股', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-fx2', accountId: 'acct-fx2', date: '2026-10-30', amount: 7263, createdAt: 1 });
  await db.holdings.add({ id: 'h-900', accountId: 'acct-fx2', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.07, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-900', accountId: 'acct-fx2', holdingId: 'h-900', date: '2026-10-01', kind: 'buy', shares: 900, price: 8.07, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });
  const fx2DivId = await createPlanItem({ name: 'USD Div', categories: [], targetPercent: 10, planMode: 'dividend' });
  await createPlanTarget({ planItemId: fx2DivId, role: 'dividend_stock', label: 'Stocks', targetPercent: 10, refKeys: [] });

  const st900Sell = await getPlanStatus();
  assert.equal(st900Sell.items[0].dynamicTargetValue, 840.63);
  assert.equal(st900Sell.items[0].reserveNeededValue, 159.37);
  assert.equal(st900Sell.items[0].dynamicGapValue, -240.17);
  const snap900Sell = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: await db.exchangeRates.toArray(),
    planStatus: st900Sell,
    settings: await initializeSettings(),
  });
  assert.equal(snap900Sell.allocationPlan.items[0].currentTargetValue, 840.63);
  assert.equal(snap900Sell.allocationPlan.items[0].reserveNeededValue, 159.37);
  assert.equal(snap900Sell.allocationPlan.items[0].gapValue, -240.17);

  await db.holdingTxns.update('tx-900', { shares: 700 });
  await db.records.update('rec-fx2', { amount: 5649 });
  await db.dividendStocks.update('000001', { quote: { priceMinor: 1000, date: '2026-10-30 15:00' } });
  const st700Direct = await getPlanStatus();
  assert.equal(st700Direct.items[0].dynamicTargetValue, 840.63);
  assert.equal(st700Direct.items[0].reserveNeededValue, 159.37);
  assert.equal(st700Direct.items[0].dynamicGapValue, 0);

  // 4) 100,000 base, 20% parent quota (20,000), 13.55% fund sleeve (13,550) at 30% active tier (4,065) -> 20.33% parent ratio.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-ratio', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 468, priceMicros: 1_000_000 } },
      ],
    },
  });
  await setPlanTargetTotal(100_000);
  const ratioDivId = await createPlanItem({ name: '红利', categories: [], targetPercent: 20, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: ratioDivId, role: 'dividend_fund', label: '红利基金', targetPercent: 13.55, refKeys: [] });

  const stRatio = await getPlanStatus();
  assert.equal(stRatio.items[0].dynamicTargetValue, 4065);
  assert.equal(stRatio.items[0].activePositionPercent, 20.33);
  const snapRatio = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: [],
    holdings: [],
    transactions: [],
    exchangeRates: [],
    planStatus: stRatio,
    settings: await initializeSettings(),
  });
  assert.equal(snapRatio.allocationPlan.items[0].activePositionPercent, 20.33);
});

test('release-diff regressions: generic 0% ladder subcategory trim, ordinary unpriced holding suppression, 804+934/7.04 rational FX sum, 1000.02x7.25 budget sync, missing-FX residual protection, and failed price-ladder quote refresh', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const {
    refreshPlanQuotes,
    syncDividendSleeveBudgetsFromPlan,
  } = await import('../src/services/planService.ts');
  const { PORTABLE_SNAPSHOT_REQUEST_EVENT } = await import('../src/services/portableSnapshotEvents.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  context.after(async () => { await store.table('ledgers').clear(); store.close(); });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));
  await store.table('ledgers').put({ ...pingAnOfficialLedger('2026-10-30'), code: '600036' });

  // 1) Generic subcategory under a 0% active ladder tier (20,000 quota, 1,000 held) reports -1,000 trim in both UI helper and snapshot.
  await setPlanTargetTotal(100_000);
  await db.accounts.add({ id: 'broker', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec', accountId: 'broker', date: '2026-10-30', amount: 1000, createdAt: 1 });
  await db.holdings.add({ id: 'h-etf', accountId: 'broker', name: '黄金ETF', symbol: '518850', market: 'A股', lastPrice: 10, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-etf', accountId: 'broker', holdingId: 'h-etf', date: '2026-10-01', kind: 'buy', shares: 100, price: 10, createdAt: 1 });
  const ladderItemId = await createPlanItem({
    name: '黄金阶梯',
    categories: ['股票/ETF'],
    targetPercent: 20,
    planMode: 'ladder',
    ladderConfig: {
      kind: 'price',
      symbol: '518850',
      currentQuote: 10,
      rows: [
        { id: 'r1', triggerValue: 5, positionPercent: 50 },
        { id: 'r2', triggerValue: 8, positionPercent: 0 },
      ],
    },
  });
  const genericTargetId = await createPlanTarget({
    planItemId: ladderItemId,
    label: '黄金ETF子项',
    targetPercent: 20,
    refKeys: ['h:h-etf'],
  });

  const stZeroTier = await getPlanStatus();
  const zeroItem = stZeroTier.items[0];
  const zeroTarget = zeroItem.targets.find(t => t.id === genericTargetId)!;
  assert.equal(getGenericTargetActionGap(zeroItem, zeroTarget), -1000);
  const snapZeroTier = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stZeroTier,
    settings: await initializeSettings(),
  });
  assert.equal(snapZeroTier.allocationPlan.items[0].targets[0].gapValue, -1000);
  assert.equal(snapZeroTier.allocationPlan.items[0].targets[0].fullQuotaGapValue, 19000);
  assert.equal(snapZeroTier.allocationPlan.items[0].targets[0].action, 'reduce');

  // 2) Unpriced holding (1,000 shares @ lastPrice = 0) on an ordinary ladder suppresses both parent dynamicGapValue and child actionable gap.
  await updatePlanItem(ladderItemId, {
    ladderConfig: {
      kind: 'price',
      symbol: '518850',
      currentQuote: 4,
      rows: [
        { id: 'r1', triggerValue: 5, positionPercent: 50 },
        { id: 'r2', triggerValue: 8, positionPercent: 0 },
      ],
    },
  });
  await db.holdings.update('h-etf', { lastPrice: 0 });
  await db.holdingTxns.update('tx-etf', { shares: 1000 });
  await db.records.update('rec', { amount: 0 });
  const stUnpricedOrdinary = await getPlanStatus();
  assert.equal(stUnpricedOrdinary.unavailableValuationCount, 1);
  assert.equal(stUnpricedOrdinary.items[0].actualMissing, true);
  assert.equal(stUnpricedOrdinary.items[0].dynamicGapValue, 0);
  assert.equal(getGenericTargetActionGap(stUnpricedOrdinary.items[0], stUnpricedOrdinary.items[0].targets[0]), null);

  // 3) Failed automatic price-ladder refresh marks quoteMissing, requests a snapshot, and clears failure when online even if price is unchanged.
  await db.holdings.update('h-etf', { lastPrice: 4 });
  await db.records.update('rec', { amount: 4000 });
  const triggers: string[] = [];
  const winTarget = new EventTarget();
  winTarget.addEventListener(PORTABLE_SNAPSHOT_REQUEST_EVENT, event => {
    triggers.push((event as CustomEvent<{ reason: string }>).detail.reason);
  });
  const globalRecord = globalThis as Record<string, unknown>;
  const prevWindow = globalRecord.window;
  globalRecord.window = winTarget;
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('', { status: 503 });
    const failRes = await refreshPlanQuotes();
    assert.equal(failRes.updated, 0);
    assert.equal(failRes.failed, 1);
    assert.ok(triggers.includes('plan-quotes-refreshed'));
    const stAfterFail = await getPlanStatus();
    assert.equal(stAfterFail.items[0].quoteMissing, true);
    const snapAfterFail = buildPortableSnapshot({
      accounts: (await getAccountsWithLatest()).accounts,
      records: await db.records.toArray(),
      holdings: await db.holdings.toArray(),
      transactions: await db.holdingTxns.toArray(),
      exchangeRates: [],
      planStatus: stAfterFail,
      settings: await initializeSettings(),
    });
    assert.equal(snapAfterFail.allocationPlan.items[0].currentGapValue, null);
    assert.equal(snapAfterFail.allocationPlan.items[0].action, null);

    // Recovering with the exact same price (4.0000) clears quoteFailedAt and restores actionable gap.
    triggers.length = 0;
    const fields = Array.from({ length: 45 }, () => '0');
    fields[1] = '黄金ETF';
    fields[2] = '518850';
    fields[3] = '4.000';
    fields[30] = '20261030150000';
    globalThis.fetch = async () => new Response(`v_sh518850="${fields.join('~')}";`, { status: 200 });
    const okRes = await refreshPlanQuotes();
    assert.equal(okRes.updated, 1);
    assert.equal(okRes.failed, 0);
    assert.ok(triggers.includes('plan-quotes-refreshed'));
    const stRecovered = await getPlanStatus();
    assert.equal(stRecovered.items[0].quoteMissing, false);
    assert.equal(stRecovered.items[0].dynamicGapValue, 6000);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevWindow === undefined) delete globalRecord.window;
    else globalRecord.window = prevWindow;
  }

  // 4) Two waiting stocks worth CNY 804 and CNY 934 under USD/CNY = 7.04 (= USD 246.875) reconcile to USD 246.88 on both sides with 0 gap.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7.04, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(10_000);
  await db.accounts.add({ id: 'fx-acct', name: 'A股', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'fx-rec', accountId: 'fx-acct', date: '2026-10-30', amount: 1738, createdAt: 1 });
  await db.holdings.bulkAdd([
    { id: 'h1', accountId: 'fx-acct', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.04, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 },
    { id: 'h2', accountId: 'fx-acct', name: '招商银行', symbol: '600036', market: 'A股', lastPrice: 9.34, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 },
  ]);
  await db.holdingTxns.bulkAdd([
    { id: 't1', accountId: 'fx-acct', holdingId: 'h1', date: '2026-10-01', kind: 'buy', shares: 100, price: 8.04, createdAt: 1 },
    { id: 't2', accountId: 'fx-acct', holdingId: 'h2', date: '2026-10-01', kind: 'buy', shares: 100, price: 9.34, createdAt: 2 },
  ]);
  await db.dividendStocks.bulkAdd([
    { ...dividendStock('000001', '平安银行', 'core', 5000), quote: { priceMinor: 1000, date: '2026-10-30 15:00' } },
    { ...dividendStock('600036', '招商银行', 'core', 5000), quote: { priceMinor: 1000, date: '2026-10-30 15:00' } },
  ]);
  const waitDivId = await createPlanItem({ name: 'USD Div', categories: [], targetPercent: 10.0002, planMode: 'dividend' });
  await createPlanTarget({ planItemId: waitDivId, role: 'dividend_stock', label: 'Stocks', targetPercent: 10.0002, refKeys: [] });

  const stWait804 = await getPlanStatus();
  assert.equal(stWait804.items[0].dynamicTargetValue, 246.88);
  assert.equal(stWait804.items[0].dynamicGapValue, 0);
  const snapWait804 = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: await db.exchangeRates.toArray(),
    planStatus: stWait804,
    settings: await initializeSettings(),
  });
  assert.equal(snapWait804.allocationPlan.items[0].gapValue, 0);
  assert.equal(snapWait804.allocationPlan.items[0].targets[0].gapValue, 0);

  // 5) USD 1,000.02 stock quota at USD/CNY = 7.25 (= CNY 7,250.145) rounds identically to 725,015 minor units in both board and synced budget;
  //    and without any cached FX rate, a zero residual fund budget never overwrites a saved CNY 55,500 fund budget.
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7.25, date: '2026-10-30', updatedAt: Date.now() });
  await updateSettings({
    dividendFundPlan: { ...defaultDividendFundPlan(), budgetMinor: 55_500 },
  });
  const st725 = await getPlanStatus();
  assert.equal(st725.items[0].dividendGrids?.board?.budgetMinor, 725_015);
  await syncDividendSleeveBudgetsFromPlan(st725, await initializeSettings());
  assert.equal((await initializeSettings()).dividendBudgetMinor, 725_015);

  await updateSettings({
    dividendFundPlan: { ...defaultDividendFundPlan(), budgetMinor: 55_500 },
  });
  await db.exchangeRates.clear();
  const stMissingFx = await getPlanStatus();
  const missingFxChanged = await syncDividendSleeveBudgetsFromPlan(stMissingFx, await initializeSettings());
  assert.equal(missingFxChanged, false);
  assert.equal((await initializeSettings()).dividendFundPlan?.budgetMinor, 55_500);
});

test('release-diff round-2 regressions: rational split-share partial sale, residual half-cent FX sync, incomplete base protection, failed OTC NAV/CSIndex refresh, failed ladder edit preservation, and 000001 ladder quote order isolation', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPlanLadderConfigFromDraft, buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const {
    refreshDividendFundYields,
    refreshPlanQuotes,
    resolveDividendSleeveBudgetsInCny,
    syncDividendSleeveBudgetsFromPlan,
  } = await import('../src/services/planService.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  const fundMarketStore = new Dexie('FortunaDividendFundYieldCache');
  fundMarketStore.version(1).stores({ entries: 'key' });
  context.after(async () => {
    await store.table('ledgers').clear();
    store.close();
    await fundMarketStore.table('entries').clear();
    fundMarketStore.close();
  });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // 1) 500 shares @ CNY 8.03 (4,015) minus CNY 4.16 external claim, 100-share sale, USD/CNY = 6.4
  //    -> exact (4015 - 4.16 - 803) / 6.4 = 501.225 -> USD 501.23 target and USD 498.77 reserve.
  await updateSettings({ primaryCurrency: 'USD' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 6.4, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(10_000); // 10% sleeve = USD 1,000
  await db.accounts.add({ id: 'acct-split', name: 'A股', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'rec-split', accountId: 'acct-split', date: '2026-10-30', amount: 4015, createdAt: 1 });
  await db.holdings.add({ id: 'h-split', accountId: 'acct-split', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.03, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-split', accountId: 'acct-split', holdingId: 'h-split', date: '2026-10-01', kind: 'buy', shares: 500, price: 8.03, createdAt: 1 });
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: { priceMinor: 1150, date: '2026-10-30 15:00' },
  });
  const splitDivId = await createPlanItem({ name: 'USD Div', categories: [], targetPercent: 10, planMode: 'dividend' });
  await createPlanTarget({ planItemId: splitDivId, role: 'dividend_stock', label: 'Stocks', targetPercent: 10, refKeys: [] });
  await createPlanItem({
    name: '小额认领',
    categories: ['hold:h-split'],
    allocations: [{ refKey: 'h:h-split', amountMinor: 416 }],
    targetPercent: 1,
  });

  const stSplitSale = await getPlanStatus();
  const splitDiv = stSplitSale.items.find(i => i.id === splitDivId)!;
  assert.equal(splitDiv.dynamicTargetValue, 501.23);
  assert.equal(splitDiv.reserveNeededValue, 498.77);

  // 2) Residual stock and fund budgets subtract in exact decimal before FX conversion (2000.09 - 1000.07 = 1000.02 * 7.25 -> 725,015).
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'USD', dividendFundPlan: defaultDividendFundPlan() });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7.25, date: '2026-10-30', updatedAt: Date.now() });
  await setPlanTargetTotal(10_000);
  const resDiv1 = await createPlanItem({ name: 'Residual Stock', categories: [], targetPercent: 20.0009, planMode: 'dividend' });
  const resFundTg = await createPlanTarget({ planItemId: resDiv1, role: 'dividend_fund', label: 'Funds', targetPercent: 10.0007, refKeys: [] });
  const stResStock = await getPlanStatus();
  await syncDividendSleeveBudgetsFromPlan(stResStock, await initializeSettings());
  assert.equal((await initializeSettings()).dividendBudgetMinor, 725_015);

  await updatePlanTarget(resFundTg, { role: 'dividend_stock', label: 'Stocks', targetPercent: 10.0007 });
  const stResFund = await getPlanStatus();
  await syncDividendSleeveBudgetsFromPlan(stResFund, await initializeSettings());
  assert.equal((await initializeSettings()).dividendFundPlan?.budgetMinor, 725_015);

  // 3) Incomplete live valuation (USD 10,000 + EUR 90,000 without EUR/USD rate and no fixed targetTotal) never overwrites saved workbench budgets.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'USD',
    dividendBudgetMinor: 7_000_000,
    dividendFundPlan: { ...defaultDividendFundPlan(), budgetMinor: 7_000_000 },
  });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7, date: '2026-10-30', updatedAt: Date.now() });
  await db.accounts.bulkAdd([
    { id: 'usd-a', name: 'USD Cash', category: '现金', type: 'asset', currency: 'USD', createdAt: 1, sortOrder: 0 },
    { id: 'eur-a', name: 'EUR Cash', category: '现金', type: 'asset', currency: 'EUR', createdAt: 2, sortOrder: 1 },
  ]);
  await db.records.bulkAdd([
    { id: 'r-usd', accountId: 'usd-a', date: '2026-10-30', amount: 10_000, createdAt: 1 },
    { id: 'r-eur', accountId: 'eur-a', date: '2026-10-30', amount: 90_000, createdAt: 2 },
  ]);
  const incDivId = await createPlanItem({ name: 'USD Div', categories: [], targetPercent: 20, planMode: 'dividend' });
  await createPlanTarget({ planItemId: incDivId, role: 'dividend_fund', label: 'Funds', targetPercent: 10, refKeys: [] });
  await createPlanTarget({ planItemId: incDivId, role: 'dividend_stock', label: 'Stocks', targetPercent: 10, refKeys: [] });

  const stIncomplete = await getPlanStatus();
  assert.equal(stIncomplete.unavailableValuationCount, 1);
  assert.deepEqual(resolveDividendSleeveBudgetsInCny(stIncomplete, 'USD', 7), {});
  const incChanged = await syncDividendSleeveBudgetsFromPlan(stIncomplete, await initializeSettings());
  assert.equal(incChanged, false);
  const preservedSettings = await initializeSettings();
  assert.equal(preservedSettings.dividendBudgetMinor, 7_000_000);
  assert.equal(preservedSettings.dividendFundPlan?.budgetMinor, 7_000_000);

  // 4) Failed OTC NAV and CSIndex yield refresh suppresses actionable gaps/actions in v12 snapshot until recovery.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [{ id: 'otc-005561', name: '红利低波联接A', code: '005561', indexKind: 'low_volatility', weightBps: 10000 }],
    },
  });
  await setPlanTargetTotal(20_000); // 10% fund sleeve = 2,000 -> 50% tier @ 5.50% = 1,000
  const otcDivId = await createPlanItem({ name: '红利', categories: [], targetPercent: 10, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: otcDivId, role: 'dividend_fund', label: '红利基金', targetPercent: 10, refKeys: [] });
  await fundMarketStore.table('entries').bulkPut([
    {
      key: 'fund:005561',
      fundCode: '005561',
      indexCode: 'H30269',
      indexName: '中证红利低波动指数',
      navMicros: 1_200_000,
      navDate: '2026-10-30',
      navHistory: [{ date: '2026-10-30', navMicros: 1_200_000 }],
      indexYield: { indexCode: 'H30269', indexNameZh: '中证红利低波动指数', yieldBps: 550, asOf: '2026-10-30', sourceUrl: '' },
      fetchedAt: Date.now() - 3600_000,
    },
    {
      key: 'index:H30269',
      indexCode: 'H30269',
      indexName: '中证红利低波动指数',
      indexYield: { indexCode: 'H30269', indexNameZh: '中证红利低波动指数', yieldBps: 550, asOf: '2026-10-30', sourceUrl: '' },
      fetchedAt: Date.now() - 3600_000,
    },
  ]);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Promise.reject(new Error('offline'));
    const failOtc = await refreshDividendFundYields(
      [{ id: 'otc-005561', name: '红利低波联接A', code: '005561', indexKind: 'low_volatility', weightBps: 10000 }],
      { force: true },
    );
    assert.ok(failOtc.failed >= 2);
    const stAfterOtcFail = await getPlanStatus();
    assert.equal(stAfterOtcFail.items[0].quoteMissing, true);
    const snapAfterOtcFail = buildPortableSnapshot({
      accounts: (await getAccountsWithLatest()).accounts,
      records: [],
      holdings: [],
      transactions: [],
      exchangeRates: [],
      planStatus: stAfterOtcFail,
      settings: await initializeSettings(),
    });
    assert.equal(snapAfterOtcFail.allocationPlan.items[0].quoteMissing, true);
    assert.equal(snapAfterOtcFail.allocationPlan.items[0].currentGapValue, null);
    assert.equal(snapAfterOtcFail.allocationPlan.items[0].action, null);
    assert.equal(snapAfterOtcFail.allocationPlan.items[0].targets[0].gapValue, null);
    assert.equal(snapAfterOtcFail.allocationPlan.items[0].targets[0].action, null);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5) Editing an item name on a failed price ladder preserves quoteFailedAt and null snapshot action.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'CNY' });
  await setPlanTargetTotal(20_000);
  const failedLadId = await createPlanItem({
    name: '黄金阶梯',
    categories: [],
    targetPercent: 50,
    planMode: 'ladder',
    ladderConfig: {
      kind: 'price',
      symbol: '518850',
      currentQuote: 4,
      quoteDate: '2026-10-29 15:00',
      rows: [{ id: 'r1', triggerValue: 5, positionPercent: 100 }],
    },
  });
  try {
    globalThis.fetch = async () => new Response('', { status: 503 });
    await refreshPlanQuotes();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const savedItem = await db.planItems.get(failedLadId);
  const rebuiltCfg = buildPlanLadderConfigFromDraft({
    mode: 'ladder',
    kind: 'price',
    symbol: '518850',
    symbolName: '',
    currentQuote: '4',
    rows: [{ id: 'r1', label: '', triggerValue: '5', positionPercent: '100' }],
  }, savedItem?.ladderConfig);
  await updatePlanItem(failedLadId, { name: '黄金阶梯重命名', ladderConfig: rebuiltCfg });
  const stAfterRename = await getPlanStatus();
  assert.equal(stAfterRename.items[0].quoteMissing, true);

  // 6) Same-code 000001 A-share (8.03) and 000001 OTC fund (1.00) produce identical ordinary 000001 ladder quote & action regardless of holding sortOrder.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'CNY' });
  await setPlanTargetTotal(20_000);
  await db.accounts.add({ id: 'b-order', name: '证券', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'r-order', accountId: 'b-order', date: '2026-10-30', amount: 5015, createdAt: 1 });
  await db.holdings.bulkAdd([
    { id: 'h-stock-1', accountId: 'b-order', name: '平安银行', symbol: '000001', market: 'A股', lastPrice: 8.03, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 },
    { id: 'h-otc-1', accountId: 'b-order', name: '华夏成长混合', symbol: '000001', market: 'A股', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 1, createdAt: 2 },
  ]);
  await db.holdingTxns.bulkAdd([
    { id: 'tx-st-1', accountId: 'b-order', holdingId: 'h-stock-1', date: '2026-10-01', kind: 'buy', shares: 500, price: 8.03, createdAt: 1 },
    { id: 'tx-otc-1', accountId: 'b-order', holdingId: 'h-otc-1', date: '2026-10-01', kind: 'buy', shares: 1000, price: 1, createdAt: 2 },
  ]);
  const ordLadderId = await createPlanItem({
    name: '平安阶梯',
    categories: ['hold:h-stock-1'],
    targetPercent: 40.15, // 8,030 full quota -> 50% tier = 4,015 (exact match at price <= 9)
    planMode: 'ladder',
    ladderConfig: {
      kind: 'price',
      symbol: '000001',
      rows: [
        { id: 'buy100', triggerValue: 5, positionPercent: 100 },
        { id: 'hold50', triggerValue: 9, positionPercent: 50 },
      ],
    },
  });

  const stOrderA = await getPlanStatus();
  const snapOrderA = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stOrderA,
    settings: await initializeSettings(),
  });
  await db.holdings.update('h-stock-1', { sortOrder: 2 });
  await db.holdings.update('h-otc-1', { sortOrder: 0 });
  const stOrderB = await getPlanStatus();
  const snapOrderB = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: await db.holdings.toArray(),
    transactions: await db.holdingTxns.toArray(),
    exchangeRates: [],
    planStatus: stOrderB,
    settings: await initializeSettings(),
  });
  const itemA = snapOrderA.allocationPlan.items.find(i => i.id === ordLadderId)!;
  const itemB = snapOrderB.allocationPlan.items.find(i => i.id === ordLadderId)!;
  assert.equal(stOrderA.items[0].resolvedLadder?.quote, 8.03);
  assert.equal(stOrderB.items[0].resolvedLadder?.quote, 8.03);
  assert.equal(itemA.action, 'on_track');
  assert.equal(itemB.action, 'on_track');
  assert.equal(itemA.gapValue, 0);
  assert.equal(itemB.gapValue, 0);
});

test('release-diff round-3 regressions: incomplete live base suppresses dividend trim, failed ETF NAV blocks stale NAV fallback, half-cent FX live base & reserve pool reconcile, and weekend stock quotes honor 36h fetchedAt window', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T08:00:00Z') });
  const { default: Dexie } = await import('dexie');
  const { pingAnOfficialLedger } = await import('./helpers/dividendPricingFixture.ts');
  const { buildPortableSnapshot } = await import('../src/lib/portableSnapshot.ts');
  const { getAccountsWithLatest } = await import('../src/services/assetService.ts');
  const { defaultDividendFundPlan } = await import('../src/lib/dividendFundPlan.ts');
  const { buildPresetLadderConfig } = await import('../src/lib/allocationPlan.ts');
  const { refreshDividendFundYields } = await import('../src/services/planService.ts');

  const store = new Dexie('FortunaDividendLedger');
  store.version(1).stores({ documents: 'url', ledgers: 'code' });
  const fundMarketStore = new Dexie('FortunaDividendFundYieldCache');
  fundMarketStore.version(1).stores({ entries: 'key' });
  context.after(async () => {
    await store.table('ledgers').clear();
    store.close();
    await fundMarketStore.table('entries').clear();
    fundMarketStore.close();
  });
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-30'));

  // 1) Incomplete live asset base (CNY 10,000 dividend ETF + USD 10,000 cash without FX, 50% quota, 50% active tier)
  //    marks parent, sleeve, and fund card actualMissing=true and suppresses the false -7,500 trim until FX is available.
  await updateSettings({
    primaryCurrency: 'CNY',
    dividendFundPlan: {
      ...defaultDividendFundPlan(),
      funds: [
        { id: 'f-base', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 550, priceMicros: 1_000_000 } },
      ],
    },
  });
  await db.accounts.bulkAdd([
    { id: 'cny-etf-a', name: 'A股', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, cashBalance: 0, createdAt: 1, sortOrder: 0 },
    { id: 'usd-cash-a', name: '美元现金', category: '现金', type: 'asset', currency: 'USD', createdAt: 2, sortOrder: 1 },
  ]);
  await db.records.bulkAdd([
    { id: 'r-cny', accountId: 'cny-etf-a', date: '2026-10-30', amount: 10_000, createdAt: 1 },
    { id: 'r-usd', accountId: 'usd-cash-a', date: '2026-10-30', amount: 10_000, createdAt: 2 },
  ]);
  await db.holdings.add({ id: 'h-512890', accountId: 'cny-etf-a', name: '红利低波ETF', symbol: '512890', market: 'A股', lastPrice: 1, priceDate: '2026-10-30', sortOrder: 0, createdAt: 1 });
  await db.holdingTxns.add({ id: 'tx-512890', accountId: 'cny-etf-a', holdingId: 'h-512890', date: '2026-10-01', kind: 'buy', shares: 10_000, price: 1, createdAt: 1 });
  const divBaseId = await createPlanItem({ name: '红利', categories: [], targetPercent: 50, planMode: 'dividend', ladderConfig: buildPresetLadderConfig('dividend_yield') });
  await createPlanTarget({ planItemId: divBaseId, role: 'dividend_fund', label: '红利基金', targetPercent: 50, refKeys: [] });

  const stBaseMissing = await getPlanStatus();
  assert.equal(stBaseMissing.unavailableValuationCount, 1);
  assert.equal(stBaseMissing.items[0].actualMissing, true);
  assert.equal(stBaseMissing.items[0].targets[0].actualMissing, true);
  assert.equal(stBaseMissing.items[0].dividendGrids?.funds[0]?.actualMissing, true);
  assert.equal(stBaseMissing.items[0].dynamicGapValue, 0);

  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7, date: '2026-10-30', updatedAt: Date.now() });
  const stBaseComplete = await getPlanStatus();
  assert.equal(stBaseComplete.unavailableValuationCount, 0);
  assert.equal(stBaseComplete.items[0].actualMissing, undefined);
  assert.equal(stBaseComplete.items[0].dynamicGapValue, 10_000);

  // 2) Failed ETF NAV refresh (cached NAV 0.70 + navFailedAt, no live ETF quote, reference 1.00 @ 5.50% yield) stays pending instead of computing 7.86% yield.
  await setPlanTargetTotal(40_000); // 50% fund sleeve = 20,000
  await db.holdings.clear();
  await db.holdingTxns.clear();
  await db.records.update('r-cny', { amount: 0 });
  await fundMarketStore.table('entries').put({
    key: 'fund:512890',
    fundCode: '512890',
    navMicros: 700_000,
    navDate: '2026-10-29',
    navHistory: [{ date: '2026-10-29', navMicros: 700_000 }],
    fetchedAt: Date.now() - 3600_000,
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Promise.reject(new Error('offline'));
    await refreshDividendFundYields(
      [{ id: 'f-base', name: '红利低波ETF', code: '512890', indexKind: 'other', weightBps: 10000, reference: { asOf: '2026-10-01', indexYieldBps: 550, priceMicros: 1_000_000 } }],
      { force: true },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  const stFailedEtfNav = await getPlanStatus();
  assert.equal(stFailedEtfNav.items[0].quoteMissing, true);
  const snapFailedEtfNav = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: [],
    transactions: [],
    exchangeRates: await db.exchangeRates.toArray(),
    planStatus: stFailedEtfNav,
    settings: await initializeSettings(),
  });
  assert.equal(snapFailedEtfNav.allocationPlan.items[0].currentGapValue, null);
  assert.equal(snapFailedEtfNav.allocationPlan.items[0].action, null);

  // 3) USD 1,000.02 cash account at USD/CNY = 7.25 (= CNY 7,250.145) rounds half-up to 7,250.15 for totalAssets, base, and liquidReservePoolValue with 0 gap.
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'CNY' });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7.25, date: '2026-10-30', updatedAt: Date.now() });
  await db.accounts.add({ id: 'usd-half', name: 'USD Cash', category: '现金', type: 'asset', currency: 'USD', createdAt: 1, sortOrder: 0 });
  await db.records.add({ id: 'r-half', accountId: 'usd-half', date: '2026-10-30', amount: 1000.02, createdAt: 1 });
  await createPlanItem({ name: '现金池', categories: ['现金'], targetPercent: 100 });

  const stHalfPool = await getPlanStatus();
  assert.equal(stHalfPool.totalAssets, 7250.15);
  assert.equal(stHalfPool.base, 7250.15);
  assert.equal(stHalfPool.liquidReservePoolValue, 7250.15);
  assert.equal(stHalfPool.items[0].dynamicGapValue, 0);
  const snapHalfPool = buildPortableSnapshot({
    accounts: (await getAccountsWithLatest()).accounts,
    records: await db.records.toArray(),
    holdings: [],
    transactions: [],
    exchangeRates: await db.exchangeRates.toArray(),
    planStatus: stHalfPool,
    settings: await initializeSettings(),
  });
  assert.equal(snapHalfPool.allocationPlan.base, 7250.15);
  assert.equal(snapHalfPool.allocationPlan.liquidReservePoolValue, 7250.15);
  assert.equal(snapHalfPool.allocationPlan.items[0].currentGapValue, 0);
  assert.equal(snapHalfPool.allocationPlan.items[0].action, 'on_track');

  // 4) Non-trading Saturday (2026-10-31) accepts a Friday 15:00 stock quote fetched within 36 hours and marks >36h quotes pending.
  context.mock.timers.setTime(Date.parse('2026-10-31T04:00:00Z')); // Saturday 12:00 CST
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await updateSettings({ primaryCurrency: 'CNY' });
  await setPlanTargetTotal(100_000);
  await store.table('ledgers').put(pingAnOfficialLedger('2026-10-31'));
  await db.dividendStocks.add({
    ...dividendStock('000001', '平安银行', 'core', 10000),
    quote: {
      priceMinor: 910,
      date: '2026-10-30 15:00',
      fetchedAt: Date.parse('2026-10-31T03:59:00Z'),
    },
  });
  const satDivId = await createPlanItem({ name: '周末红利', categories: [], targetPercent: 10, planMode: 'dividend' });
  await createPlanTarget({ planItemId: satDivId, role: 'dividend_stock', label: '红利股', targetPercent: 10, refKeys: [] });

  const stSaturdayFresh = await getPlanStatus();
  const satRowFresh = stSaturdayFresh.items[0].dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(satRowFresh);
  assert.equal(satRowFresh.facts.quoteCurrent, true);
  assert.equal(satRowFresh.facts.status, 'buy');
  assert.equal(stSaturdayFresh.items[0].quoteMissing, false);
  assert.equal(stSaturdayFresh.items[0].dynamicTargetValue, 7500);

  await db.dividendStocks.update('000001', {
    quote: {
      priceMinor: 910,
      date: '2026-10-30 15:00',
      fetchedAt: Date.parse('2026-10-29T10:00:00Z'), // > 36 hours ago
    },
  });
  const stSaturdayStale = await getPlanStatus();
  const satRowStale = stSaturdayStale.items[0].dividendGrids?.board?.stocks.find(r => r.plan.code === '000001');
  assert.ok(satRowStale);
  assert.equal(satRowStale.facts.quoteCurrent, false);
  assert.equal(satRowStale.facts.status, 'quote_unverified');
  assert.equal(stSaturdayStale.items[0].quoteMissing, true);
});
