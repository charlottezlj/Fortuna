import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { after, beforeEach } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { db, exportData, importData, initializeSettings } = await import('../src/db.ts');
const {
  addHoldingTxn,
  computeHoldingPosition,
  deleteHolding,
  deleteHoldingTxn,
  importHoldingScreenshot,
  updateHoldingBalanceSnapshot,
  updateHoldingPositions,
  getAccountTxns,
  updateHoldingTxn,
} = await import('../src/services/holdingService.ts');

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear();
  });
  await initializeSettings();
  await db.accounts.bulkPut([
    { id: 'acct-1', name: 'Broker', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, createdAt: 1, sortOrder: 0 },
  ]);
});

after(() => db.close());

test('P2-1: concurrent sell fills cannot race past available shares', async () => {
  const holdingId = await db.holdings.add({
    id: 'h-race', accountId: 'acct-1', name: 'Test Equity', symbol: '600519',
    lastPrice: 100, sortOrder: 0, createdAt: 1,
  });
  await addHoldingTxn('acct-1', holdingId, { date: '2026-03-10', kind: 'buy', shares: 100, price: 100 });

  const outcomes = await Promise.allSettled([
    addHoldingTxn('acct-1', holdingId, { date: '2026-03-11', kind: 'sell', shares: 80, price: 110 }),
    addHoldingTxn('acct-1', holdingId, { date: '2026-03-11', kind: 'sell', shares: 80, price: 110 }),
  ]);

  const fulfilled = outcomes.filter(o => o.status === 'fulfilled');
  const rejected = outcomes.filter(o => o.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent sell should commit');
  assert.equal(rejected.length, 1, 'the second concurrent sell must be rejected');
  assert.match(String(rejected[0].reason), /SELL_EXCEEDS_AVAILABLE/);

  // Concurrent edits trying to enlarge two small sells beyond available shares must also serialize.
  const sellA = await addHoldingTxn('acct-1', holdingId, { date: '2026-03-12', kind: 'sell', shares: 5, price: 110 });
  const sellB = await addHoldingTxn('acct-1', holdingId, { date: '2026-03-12', kind: 'sell', shares: 5, price: 110 });
  const editOutcomes = await Promise.allSettled([
    updateHoldingTxn(sellA, { date: '2026-03-12', kind: 'sell', shares: 15, price: 110 }),
    updateHoldingTxn(sellB, { date: '2026-03-12', kind: 'sell', shares: 15, price: 110 }),
  ]);
  assert.equal(editOutcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(editOutcomes.filter(o => o.status === 'rejected').length, 1);
});

test('P2-1b: concurrent sells on different dates and backdated edits cannot underflow the timeline', async () => {
  // Submission order A: later-dated sell submitted before earlier-dated sell.
  const hLaterFirst = await db.holdings.add({
    id: 'h-diff-a', accountId: 'acct-1', name: 'Order A', symbol: '600519',
    lastPrice: 100, sortOrder: 0, createdAt: 1,
  });
  await addHoldingTxn('acct-1', hLaterFirst, { date: '2026-01-01', kind: 'buy', shares: 100, price: 100 });
  const orderA = await Promise.allSettled([
    addHoldingTxn('acct-1', hLaterFirst, { date: '2026-01-03', kind: 'sell', shares: 80, price: 110 }),
    addHoldingTxn('acct-1', hLaterFirst, { date: '2026-01-02', kind: 'sell', shares: 80, price: 105 }),
  ]);
  assert.equal(orderA.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(orderA.filter(o => o.status === 'rejected').length, 1);
  assert.match(String((orderA.find(o => o.status === 'rejected') as PromiseRejectedResult).reason), /SELL_EXCEEDS_AVAILABLE/);

  // Submission order B: earlier-dated sell submitted before later-dated sell.
  const hEarlierFirst = await db.holdings.add({
    id: 'h-diff-b', accountId: 'acct-1', name: 'Order B', symbol: '600519',
    lastPrice: 100, sortOrder: 1, createdAt: 2,
  });
  const buyId = await addHoldingTxn('acct-1', hEarlierFirst, { date: '2026-01-01', kind: 'buy', shares: 100, price: 100 });
  const orderB = await Promise.allSettled([
    addHoldingTxn('acct-1', hEarlierFirst, { date: '2026-01-02', kind: 'sell', shares: 80, price: 105 }),
    addHoldingTxn('acct-1', hEarlierFirst, { date: '2026-01-03', kind: 'sell', shares: 80, price: 110 }),
  ]);
  assert.equal(orderB.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(orderB.filter(o => o.status === 'rejected').length, 1);

  // Backdated edits that shrink an earlier buy or enlarge an earlier sell past a later sell must fail.
  const smallEarlierSell = await addHoldingTxn('acct-1', hEarlierFirst, { date: '2026-01-02', kind: 'sell', shares: 10, price: 105 });
  await assert.rejects(
    updateHoldingTxn(smallEarlierSell, { date: '2026-01-02', kind: 'sell', shares: 30, price: 105 }),
    /SELL_EXCEEDS_AVAILABLE/,
  );
  await assert.rejects(
    updateHoldingTxn(buyId, { date: '2026-01-01', kind: 'buy', shares: 50, price: 100 }),
    /SELL_EXCEEDS_AVAILABLE/,
  );
  // Moving the buy after an existing sell must also be rejected.
  await assert.rejects(
    updateHoldingTxn(buyId, { date: '2026-01-04', kind: 'buy', shares: 100, price: 100 }),
    /SELL_EXCEEDS_AVAILABLE/,
  );
});

test('P2-1c: addHoldingTxn rejects missing/mismatched parent and cannot recreate orphans behind deleteHolding', async () => {
  const holdingId = await db.holdings.add({
    id: 'h-orphan-race', accountId: 'acct-1', name: 'Race Equity', symbol: '601398',
    lastPrice: 6, sortOrder: 0, createdAt: 1,
  });
  await addHoldingTxn('acct-1', holdingId, { date: '2026-03-10', kind: 'buy', shares: 100, price: 6 });

  await assert.rejects(
    addHoldingTxn('acct-1', 'non-existent-holding', { date: '2026-03-11', kind: 'buy', shares: 10, price: 6 }),
    /HOLDING_NOT_FOUND/,
  );
  await assert.rejects(
    addHoldingTxn('wrong-account', holdingId, { date: '2026-03-11', kind: 'buy', shares: 10, price: 6 }),
    /HOLDING_ACCOUNT_MISMATCH/,
  );

  const outcomes = await Promise.allSettled([
    deleteHolding(holdingId),
    addHoldingTxn('acct-1', holdingId, { date: '2026-03-11', kind: 'sell', shares: 20, price: 6.2 }),
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(await db.holdings.get(holdingId), undefined);
  assert.equal((await db.holdingTxns.where('holdingId').equals(holdingId).toArray()).length, 0);
  // Resulting export must remain self-consistent and re-importable.
  assert.equal(await importData(await exportData()), true);
});

test('P2-1d: same-day timed fills, manual trades, quantity snapshots, ownership isolation, and unit balanceSnapshot rejection', async () => {
  // 1. Timed buy followed by same-day untimed quantity correction to 0 must reject a next-day sell.
  const hQtyZero = await db.holdings.add({
    id: 'h-timed-zero', accountId: 'acct-1', name: 'Timed Zero', symbol: '600519',
    lastPrice: 100, sortOrder: 0, createdAt: 1,
  });
  await db.holdingTxns.add({
    id: 'tx-timed-buy', accountId: 'acct-1', holdingId: hQtyZero,
    date: '2026-03-10', executionTime: '09:35:00', kind: 'buy', shares: 100, price: 100, createdAt: 1000,
  });
  await db.holdingTxns.add({
    id: 'tx-qty-zero', accountId: 'acct-1', holdingId: hQtyZero,
    date: '2026-03-10', kind: 'buy', shares: 0, price: 0, quantitySnapshot: 0, createdAt: 2000,
  });
  assert.equal(computeHoldingPosition(await db.holdingTxns.where('holdingId').equals(hQtyZero).toArray()).shares, 0);
  await assert.rejects(
    addHoldingTxn('acct-1', hQtyZero, { date: '2026-03-11', kind: 'sell', shares: 50, price: 105 }),
    /SELL_EXCEEDS_AVAILABLE/,
  );

  // 2. Inverse: timed buy followed by an untimed same-day manual sell must succeed and match position accounting.
  const hSameDayManual = await db.holdings.add({
    id: 'h-same-day-manual', accountId: 'acct-1', name: 'Same Day Manual', symbol: '600519',
    lastPrice: 100, sortOrder: 1, createdAt: 2,
  });
  await addHoldingTxn('acct-1', hSameDayManual, {
    date: '2026-03-10', executionTime: '09:35:00', kind: 'buy', shares: 100, price: 100,
  });
  await addHoldingTxn('acct-1', hSameDayManual, {
    date: '2026-03-10', kind: 'sell', shares: 50, price: 105,
  });
  assert.equal(
    computeHoldingPosition(await db.holdingTxns.where('holdingId').equals(hSameDayManual).toArray()).shares,
    50,
  );

  // 3. Extra ownership/identity fields on input cannot overwrite validated accountId/holdingId/id/createdAt.
  const tamperedAdd = {
    date: '2026-03-10', kind: 'buy' as const, shares: 10, price: 100,
    id: 'forged-id', accountId: 'wrong-acct', holdingId: 'gone-holding', createdAt: 1,
  };
  const addedId = await addHoldingTxn('acct-1', hSameDayManual, tamperedAdd as never);
  assert.notEqual(addedId, 'forged-id');
  const addedRow = await db.holdingTxns.get(addedId);
  assert.equal(addedRow?.accountId, 'acct-1');
  assert.equal(addedRow?.holdingId, hSameDayManual);
  assert.ok((addedRow?.createdAt ?? 0) > 1);

  const originalCreatedAt = addedRow!.createdAt;
  const tamperedUpdate = {
    date: '2026-03-10', kind: 'buy' as const, shares: 15, price: 102,
    id: 'forged-id-2', accountId: 'wrong-acct', holdingId: 'gone-holding', createdAt: 2,
  };
  await updateHoldingTxn(addedId, tamperedUpdate as never);
  const updatedRow = await db.holdingTxns.get(addedId);
  assert.equal(updatedRow?.id, addedId);
  assert.equal(updatedRow?.accountId, 'acct-1');
  assert.equal(updatedRow?.holdingId, hSameDayManual);
  assert.equal(updatedRow?.createdAt, originalCreatedAt);
  assert.equal(updatedRow?.shares, 15);

  // 4. balanceSnapshot is rejected on unit holdings for both add and update.
  await assert.rejects(
    addHoldingTxn('acct-1', hQtyZero, { date: '2026-03-12', kind: 'sell', shares: 100, price: 100, balanceSnapshot: 5 }),
    /BALANCE_SNAPSHOT_UNSUPPORTED_FOR_UNIT_HOLDING/,
  );
  await assert.rejects(
    updateHoldingTxn(addedId, { date: '2026-03-10', kind: 'buy', shares: 15, price: 102, balanceSnapshot: 5 }),
    /BALANCE_SNAPSHOT_UNSUPPORTED_FOR_UNIT_HOLDING/,
  );

  // 5. Numeric timestamp boundary: MAX_SAFE_INTEGER cannot silently collide createdAt on next insert.
  const hMaxTs = await db.holdings.add({
    id: 'h-max-ts', accountId: 'acct-1', name: 'Max Ts', symbol: '600519',
    lastPrice: 100, sortOrder: 2, createdAt: 3,
  });
  await db.holdingTxns.add({
    id: 'tx-max-ts', accountId: 'acct-1', holdingId: hMaxTs,
    date: '2026-03-10', kind: 'buy', shares: 10, price: 100, createdAt: Number.MAX_SAFE_INTEGER,
  });
  await assert.rejects(
    addHoldingTxn('acct-1', hMaxTs, { date: '2026-03-10', kind: 'sell', shares: 5, price: 100 }),
    /HOLDING_TXN_TIMESTAMP_OVERFLOW/,
  );
});

test('P2-2: deleteHolding removes associated priceMonitors and keeps unrelated monitors', async () => {
  const targetHolding = await db.holdings.add({
    id: 'h-del', accountId: 'acct-1', name: 'Delete Me', symbol: '601398',
    lastPrice: 6, sortOrder: 0, createdAt: 1,
  });
  const keepHolding = await db.holdings.add({
    id: 'h-keep', accountId: 'acct-1', name: 'Keep Me', symbol: '600900',
    lastPrice: 28, sortOrder: 1, createdAt: 2,
  });
  await db.priceMonitors.bulkPut([
    {
      id: 'pm-del', name: 'Del Alert', kind: 'security', symbol: '601398', market: 'A股',
      currency: 'CNY', accountId: 'acct-1', holdingId: targetHolding,
      targetPrice: 5.5, direction: 'below', status: 'active', createdAt: 1, updatedAt: 1,
    },
    {
      id: 'pm-keep', name: 'Keep Alert', kind: 'security', symbol: '600900', market: 'A股',
      currency: 'CNY', accountId: 'acct-1', holdingId: keepHolding,
      targetPrice: 25, direction: 'below', status: 'active', createdAt: 2, updatedAt: 2,
    },
  ]);

  await deleteHolding(targetHolding);

  assert.equal(await db.holdings.get(targetHolding), undefined);
  assert.equal(await db.priceMonitors.get('pm-del'), undefined, 'monitor linked to deleted holding must be removed');
  assert.ok(await db.priceMonitors.get('pm-keep'), 'unrelated monitor must stay intact');
});

test('P2-3: importData rejects malformed JSON backups without wiping existing data', async () => {
  await db.records.add({ id: 'rec-1', accountId: 'acct-1', date: '2026-03-10', amount: 5000, createdAt: 1 });
  const holdingId = await db.holdings.add({
    id: 'h-valid', accountId: 'acct-1', name: 'Valid Equity', symbol: '600519',
    lastPrice: 100, sortOrder: 0, createdAt: 1,
  });
  await addHoldingTxn('acct-1', holdingId, { date: '2026-03-10', kind: 'buy', shares: 10, price: 100 });
  await db.planItems.add({
    id: 'plan-1', name: 'Core Equity', category: '股票/ETF', targetPercent: 50, sortOrder: 0, createdAt: 1,
  });
  await db.planTargets.add({
    id: 'target-1', planItemId: 'plan-1', accountId: 'acct-1', createdAt: 1,
  });
  await db.exchangeRates.put({ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 7.2, date: '2026-03-10', updatedAt: 1 });
  await db.exchangeRates.put({ id: 'metal_domestic_XAU_CNY', base: 'XAU', quote: 'CNY', rate: 620, date: '2026-03-10', updatedAt: 2 });

  const validJson = await exportData();
  const basePayload = JSON.parse(validJson);
  const validHolding = basePayload.holdings[0];
  const validTxn = basePayload.holdingTxns[0];

  const badPayloads = [
    // 1. Non-array accounts
    { ...basePayload, accounts: 'not-array' },
    // 2. Invalid account type
    { ...basePayload, accounts: [{ ...basePayload.accounts[0], type: 'invalid' }] },
    // 3. Invalid cashCalculationMode without cashInitialAmountMinor
    { ...basePayload, accounts: [{ ...basePayload.accounts[0], cashCalculationMode: 'initial-minus-holdings' }] },
    // 4. Malformed numeric financial fields on accounts and records
    { ...basePayload, accounts: [{ ...basePayload.accounts[0], cashBalance: 'bad' }] },
    { ...basePayload, accounts: [{ ...basePayload.accounts[0], archivedAt: 'bad' }] },
    { ...basePayload, records: [{ ...basePayload.records[0], pricePerGram: 'bad' }] },
    { ...basePayload, records: [{ ...basePayload.records[0], deltaGrams: 'bad' }] },
    { ...basePayload, records: [{ ...basePayload.records[0], deltaGrams: -5 }] },
    { ...basePayload, records: [{ ...basePayload.records[0], deltaAmount: 'bad' }] },
    { ...basePayload, records: [{ ...basePayload.records[0], kind: 'transfer' }] },
    // 5. Orphan record pointing to unknown account
    { ...basePayload, records: [{ ...basePayload.records[0], accountId: 'missing-acct' }] },
    // 6. Non-finite record amount (encoded via null in JSON)
    { ...basePayload, records: [{ ...basePayload.records[0], amount: null }] },
    // 7. Invalid calendar record date
    { ...basePayload, records: [{ ...basePayload.records[0], date: '2026-02-30' }] },
    // 8. Duplicate account IDs
    { ...basePayload, accounts: [basePayload.accounts[0], basePayload.accounts[0]] },
    // 9. Holding missing required valuation/order fields
    { ...basePayload, holdings: [{ id: validHolding.id, accountId: validHolding.accountId, name: validHolding.name }] },
    // 10. Holding missing createdAt or sortOrder, or unrecognized mode
    { ...basePayload, holdings: [{ ...validHolding, lastPrice: 100, createdAt: undefined }] },
    { ...basePayload, holdings: [{ ...validHolding, lastPrice: 100, sortOrder: undefined }] },
    {
      ...basePayload,
      holdings: [{ ...validHolding, mode: 'invalid' }],
      holdingTxns: [{ ...validTxn, balanceSnapshot: 1200 }],
    },
    // 11. Holding transaction missing date, invalid calendar date, or unsafe createdAt boundary
    { ...basePayload, holdingTxns: [{ ...validTxn, date: undefined }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, date: '2026-02-30' }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, createdAt: Number.MAX_SAFE_INTEGER }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, createdAt: 9007199254740992 }] },
    // 12. Holding transaction with invalid executionTime or missing createdAt
    { ...basePayload, holdingTxns: [{ ...validTxn, executionTime: '25:99' }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, createdAt: undefined }] },
    // 13. Holding transaction with non-numeric quantitySnapshot, orphan cost/market snapshot, or incompatible balanceSnapshot
    { ...basePayload, holdingTxns: [{ ...validTxn, quantitySnapshot: 'bad' }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, costPriceSnapshot: 95 }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, marketPriceSnapshot: 105 }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, balanceSnapshot: 500 }] },
    { ...basePayload, holdingTxns: [{ ...validTxn, balanceSnapshot: 500, quantitySnapshot: 10 }] },
    // 14. Orphan planTarget pointing to missing planItemId
    { ...basePayload, planItems: [], planTargets: [{ id: 't-orphan', planItemId: 'missing-plan', createdAt: 1 }] },
    // 15. Orphan or cross-account priceMonitors (otherwise valid PriceMonitor records)
    {
      ...basePayload,
      priceMonitors: [{
        id: 'pm-orphan-acct', name: 'Bad Acct', kind: 'security', symbol: '600519', market: 'A股',
        currency: 'CNY', accountId: 'missing-acct', targetPriceMicros: 90_000_000, toleranceBps: 200,
        direction: 'at_or_below', status: 'active', createdAt: 1, updatedAt: 1,
      }],
    },
    {
      ...basePayload,
      priceMonitors: [{
        id: 'pm-orphan-hold', name: 'Bad Holding', kind: 'security', symbol: '600519', market: 'A股',
        currency: 'CNY', accountId: 'acct-1', holdingId: 'missing-holding', targetPriceMicros: 90_000_000, toleranceBps: 200,
        direction: 'at_or_below', status: 'active', createdAt: 1, updatedAt: 1,
      }],
    },
    {
      ...basePayload,
      accounts: [
        ...basePayload.accounts,
        { id: 'acct-2', name: 'Other Broker', category: '股票/ETF', type: 'asset', currency: 'CNY', portfolio: true, createdAt: 2, sortOrder: 1 },
      ],
      priceMonitors: [{
        id: 'pm-cross-acct', name: 'Cross Acct', kind: 'security', symbol: '600519', market: 'A股',
        currency: 'CNY', accountId: 'acct-2', holdingId: validHolding.id, targetPriceMicros: 90_000_000, toleranceBps: 200,
        direction: 'at_or_below', status: 'active', createdAt: 1, updatedAt: 1,
      }],
    },
    // 16. Invalid exchange rate values and contradictory ID/direction pairs
    { ...basePayload, exchangeRates: [{ id: 'USD_CNY', base: 'USD', quote: 'CNY', rate: 0, date: '2026-03-10', updatedAt: 1 }] },
    { ...basePayload, exchangeRates: [{ id: 'USD_CNY', base: 'CNY', quote: 'USD', rate: 0.14, date: '2026-03-10', updatedAt: 1 }] },
    { ...basePayload, exchangeRates: [{ id: 'metal_domestic_XAU_CNY', base: 'CNY', quote: 'XAU', rate: 620, date: '2026-03-10', updatedAt: 1 }] },
    { ...basePayload, exchangeRates: [{ id: 'metal_bogus_XAU_CNY', base: 'XAU', quote: 'CNY', rate: 620, date: '2026-03-10', updatedAt: 1 }] },
  ];

  for (const payload of badPayloads) {
    assert.equal(await importData(JSON.stringify(payload)), false);
  }

  // Existing data must remain intact and queryable after all rejected imports.
  assert.equal((await db.records.get('rec-1'))?.amount, 5000);
  assert.equal((await getAccountTxns('acct-1')).length, 1);

  // Valid negative cashBalance, legacy metal cache key, independent monitor, and linked monitor must be accepted.
  const validWithNegCashAndLegacyMetal = {
    ...basePayload,
    accounts: [{ ...basePayload.accounts[0], cashBalance: -250.5 }],
    exchangeRates: [
      ...basePayload.exchangeRates,
      { id: 'metal_XAU_CNY', base: 'XAU', quote: 'CNY', rate: 610, date: '2026-03-10', updatedAt: 3 },
    ],
    priceMonitors: [
      {
        id: 'pm-indep', name: 'Independent', kind: 'security', symbol: '600519', market: 'A股',
        currency: 'CNY', targetPriceMicros: 90_000_000, toleranceBps: 200, direction: 'at_or_below',
        status: 'active', createdAt: 1, updatedAt: 1,
      },
      {
        id: 'pm-linked', name: 'Linked', kind: 'security', symbol: '600519', market: 'A股',
        currency: 'CNY', accountId: 'acct-1', holdingId: validHolding.id, targetPriceMicros: 90_000_000, toleranceBps: 200,
        direction: 'at_or_below', status: 'active', createdAt: 2, updatedAt: 2,
      },
    ],
  };
  assert.equal(await importData(JSON.stringify(validWithNegCashAndLegacyMetal)), true);
  assert.equal((await db.accounts.get('acct-1'))?.cashBalance, -250.5);
  assert.equal(await importData(validJson), true);
  assert.equal((await getAccountTxns('acct-1')).length, 1);
});

test('deleting an earlier buy or quantity correction cannot orphan a sell, even during concurrent deletes', async () => {
  const holdingId = await db.holdings.add({
    id: 'ledger', accountId: 'acct-1', name: 'Equity', lastPrice: 10, sortOrder: 0, createdAt: 1,
  });
  const buy = { date: '2020-01-01', kind: 'buy' as const, shares: 100, price: 10 };
  const first = await addHoldingTxn('acct-1', holdingId, buy);
  const sale = await addHoldingTxn('acct-1', holdingId, { ...buy, date: '2020-01-02', kind: 'sell', shares: 80 });
  const snapshot = await db.records.toArray();
  await assert.rejects(deleteHoldingTxn(first), /SELL_EXCEEDS_AVAILABLE/);
  assert.deepEqual(await db.records.toArray(), snapshot);
  assert.ok(await db.holdingTxns.get(first));
  const replacement = await addHoldingTxn('acct-1', holdingId, buy);
  const attempts = await Promise.allSettled([deleteHoldingTxn(first), deleteHoldingTxn(replacement)]);
  assert.equal(attempts.filter(attempt => attempt.status === 'rejected').length, 1);
  const txns = await getAccountTxns('acct-1');
  assert.equal(computeHoldingPosition(txns).shares, 20);
  const remainingBuy = txns.find(tx => tx.kind === 'buy')!;
  await db.holdingTxns.update(remainingBuy.id, { shares: 0, quantitySnapshot: 100, costPriceSnapshot: 10 });
  await assert.rejects(deleteHoldingTxn(remainingBuy.id), /SELL_EXCEEDS_AVAILABLE/);
  await deleteHoldingTxn(sale);
  await deleteHoldingTxn(remainingBuy.id);
  assert.equal(await db.holdingTxns.count(), 0);
});

test('legacy uncovered sales can still be removed individually to repair a ledger', async () => {
  const holdingId = await db.holdings.add({
    id: 'legacy', accountId: 'acct-1', name: 'Equity', lastPrice: 10, sortOrder: 0, createdAt: 1,
  });
  const sale = { accountId: 'acct-1', holdingId, date: '2020-01-02', kind: 'sell' as const, shares: 10, price: 10 };
  await db.holdingTxns.bulkAdd([{ ...sale, id: 's1', createdAt: 1 }, { ...sale, id: 's2', createdAt: 2 }]);
  await deleteHoldingTxn('s1');
  await deleteHoldingTxn('s2');
  await addHoldingTxn('acct-1', holdingId, { ...sale, kind: 'buy' });
  assert.equal(await db.holdingTxns.count(), 1);
});

test('manual, quantity and screenshot inserts cannot generate timestamps rejected by JSON restore', async () => {
  const holdingId = await db.holdings.add({
    id: 'edge', accountId: 'acct-1', name: 'Equity', symbol: '600519', market: 'A股', lastPrice: 10, sortOrder: 0, createdAt: 1,
  });
  const trade = { date: '2020-01-01', kind: 'buy' as const, shares: 100, price: 10 };
  await db.holdingTxns.add({ ...trade, id: 'edge-buy', accountId: 'acct-1', holdingId, createdAt: Number.MAX_SAFE_INTEGER - 2 });
  await addHoldingTxn('acct-1', holdingId, trade);
  assert.equal(await importData(await exportData()), true);
  const before = await getAccountTxns('acct-1');
  const next = { ...trade, date: '2020-01-02' };
  await assert.rejects(addHoldingTxn('acct-1', holdingId, next), /HOLDING_TXN_TIMESTAMP_OVERFLOW/);
  await assert.rejects(updateHoldingPositions('acct-1', [{ holdingId, shares: 80, price: 12 }], next.date), /HOLDING_TXN_TIMESTAMP_OVERFLOW/);
  await assert.rejects(importHoldingScreenshot('acct-1', {
    holdings: [], trades: [{ ...next, symbol: '600519' }],
  }, next.date), /HOLDING_TXN_TIMESTAMP_OVERFLOW/);
  assert.deepEqual(await getAccountTxns('acct-1'), before);
  assert.equal(await importData(await exportData()), true);
});

test('removing or reducing a balance snapshot cannot overdraw a later withdrawal', async () => {
  const holdingId = await db.holdings.add({
    id: 'balance', accountId: 'acct-1', name: 'Deposit', mode: 'balance', lastPrice: 1, sortOrder: 0, createdAt: 1,
  });
  const anchor = await addHoldingTxn('acct-1', holdingId, {
    date: '2020-01-01', kind: 'buy', shares: 0, price: 1, balanceSnapshot: 100,
  });
  const debit = await addHoldingTxn('acct-1', holdingId, { date: '2020-01-02', kind: 'sell', shares: 80, price: 1 });
  await assert.rejects(deleteHoldingTxn(anchor), /BALANCE_DECREASE_EXCEEDS/);
  await assert.rejects(updateHoldingBalanceSnapshot(anchor, 70, '2020-01-01'), /BALANCE_DECREASE_EXCEEDS/);
  assert.equal((await db.holdingTxns.get(anchor))?.balanceSnapshot, 100);
  await deleteHoldingTxn(debit);
  await updateHoldingBalanceSnapshot(anchor, 70, '2020-01-01');
  assert.equal((await db.holdingTxns.get(anchor))?.balanceSnapshot, 70);
});

test('a snapshot write error rolls back the fill, quote and any transaction removal', async () => {
  const holdingId = await db.holdings.add({
    id: 'atomic', accountId: 'acct-1', name: 'Equity', lastPrice: 10, sortOrder: 0, createdAt: 1,
  });
  const buy = { date: '2020-01-01', kind: 'buy' as const, shares: 100, price: 11 };
  await db.holdingTxns.add({ ...buy, id: 'open', accountId: 'acct-1', holdingId, createdAt: 1 });
  const failSnapshot = () => { throw new Error('snapshot unavailable'); };
  db.records.hook('creating', failSnapshot);
  try {
    await assert.rejects(addHoldingTxn('acct-1', holdingId, buy), /snapshot unavailable/);
    await assert.rejects(updateHoldingTxn('open', { ...buy, shares: 200 }), /snapshot unavailable/);
    await assert.rejects(deleteHoldingTxn('open'), /snapshot unavailable/);
  } finally {
    db.records.hook('creating').unsubscribe(failSnapshot);
  }
  assert.equal((await db.holdings.get(holdingId))?.lastPrice, 10);
  assert.equal(await db.holdingTxns.count(), 1);
  assert.equal((await db.holdingTxns.get('open'))?.shares, 100);
});
