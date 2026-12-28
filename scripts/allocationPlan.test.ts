import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFundGrids,
  collectConfiguredDividendCodes,
  matchDividendSleeveResource,
  normalizeAttributedShares,
  normalizeDividendFundCode,
  reconcileRoundedMinors,
} from '../src/lib/dividendPlanTargets.ts';
import {
  buildPlanLadderConfigFromDraft,
  buildPresetLadderConfig,
  computeFundingWaterfall,
  computePlanDynamicMetrics,
  exactDecimalProduct,
  exactDecimalSum,
  getTargetRefKeys,
  majorToMinor,
  parseEditableLadderRows,
  parsePlannedPurchases,
  planPercentFromInput,
  planProgress,
  remainingTargetPercent,
  resolveActiveLadderTier,
  resolveResourceClaims,
  sumLinkedProductValues,
  sumPlanAmounts,
  sumTargetPercents,
  syncEditableLadderLabel,
  targetAmountFromPercent,
  targetAmountMinorFromPercent,
  targetPercentFromAmount,
} from '../src/lib/allocationPlan.ts';

const assertClose = (actual: number, expected: number) => {
  assert.ok(Math.abs(actual - expected) < 0.000001, `${actual} should be close to ${expected}`);
};

test('amount entry preserves cents without rounding its derived percentage', () => {
  const percent = planPercentFromInput('12345.67', 'amount', 987654.32);
  assertClose(targetAmountFromPercent(987654.32, percent), 12345.67);
  assert.equal(planPercentFromInput('20.5', 'percent', 0), 20.5);
  assertClose(targetAmountFromPercent(500000, planPercentFromInput('100000', 'amount', 500000)), 100000);
});

test('plan percentage input preserves zero and any finite nonnegative ratio without hierarchy caps', () => {
  for (const value of ['0', '30', '40.123456789', '100', '120', '250']) {
    assert.equal(planPercentFromInput(value, 'percent', 1_000_000), Number(value));
  }
  assert.equal(planPercentFromInput('1500000', 'amount', 1_000_000), 150);
  assert.equal(planPercentFromInput('0', 'amount', 1_000_000), 0);
  for (const invalid of ['', ' ', '-1', 'NaN', 'Infinity', '40% trailing']) {
    assert.ok(Number.isNaN(planPercentFromInput(invalid, 'percent', 1_000_000)), invalid);
  }
});

test('amount entry needs a positive base and rejects malformed or negative input', () => {
  for (const raw of ['', ' ', '20abc', '-5', 'Infinity']) {
    assert.ok(Number.isNaN(planPercentFromInput(raw, 'amount', 1000)));
    assert.ok(Number.isNaN(planPercentFromInput(raw, 'percent', 1000)));
  }
  assert.ok(Number.isNaN(planPercentFromInput('200', 'amount', 0)));
  assert.ok(Number.isNaN(planPercentFromInput('200', 'amount', NaN)));
});

test('progress distinguishes absent targets, no holdings and amounts above plan', () => {
  assert.equal(planProgress(0, 0), undefined);
  assert.equal(planProgress(500, 0), undefined);
  assert.equal(planProgress(NaN, 100), undefined);
  assert.equal(planProgress(0, 100), 0);
  assert.equal(planProgress(50, 100), 50);
  assert.equal(planProgress(120, 100), 120);
});

test('target amounts follow the plan base instead of staying fixed', () => {
  assert.equal(targetAmountFromPercent(1_000_000, 12.5), 125_000);
  assert.equal(targetAmountFromPercent(1_200_000, 12.5), 150_000);
  assertClose(targetAmountFromPercent(1_000_000, 10, 0.14), 14_000);
});

test('legacy fixed amounts are normalized to portfolio percentages', () => {
  const percent = targetPercentFromAmount(1_000_000, 14_000, 0.14);
  assert.equal(percent, 10);
  assertClose(targetAmountFromPercent(1_000_000, percent, 0.14), 14_000);
});

test('remaining target percentage excludes the target currently being edited', () => {
  const targets = [
    { id: 'a', targetPercent: 8 },
    { id: 'b', targetPercent: 7 },
  ];

  assert.equal(sumTargetPercents(targets), 15);
  assert.equal(remainingTargetPercent(20, targets), 5);
  assert.equal(remainingTargetPercent(20, targets, 'b'), 12);
});

test('multi-product links preserve legacy single links until the new array becomes authoritative', () => {
  assert.deepEqual(getTargetRefKeys({ refKey: 'h:legacy' }), ['h:legacy']);
  assert.deepEqual(
    getTargetRefKeys({ refKey: 'h:legacy', refKeys: ['a:cash', 'a:cash'] }),
    ['a:cash'],
  );
});

test('a subcategory current amount aggregates all linked products in primary currency', () => {
  assert.equal(sumLinkedProductValues([
    { primaryValue: 56_050 },
    { primaryValue: 95_800 },
    { primaryValue: 12_800 * 7.1 },
  ]), 242_730);
});

test('explicit claims share one asset pool and the legacy blank claim receives the remainder', () => {
  const resolved = resolveResourceClaims(1_000, [
    { ownerId: 'legacy' },
    { ownerId: 'education', amountMinor: majorToMinor(300) },
    { ownerId: 'travel', amountMinor: majorToMinor(200) },
  ]);

  assert.equal(resolved.values.get('legacy'), 500);
  assert.equal(resolved.values.get('education'), 300);
  assert.equal(resolved.values.get('travel'), 200);
  assert.equal(resolved.unallocatedValue, 0);
  assert.equal(resolved.overAllocated, false);
});

test('claims are reduced proportionally when the real asset balance falls short', () => {
  const resolved = resolveResourceClaims(400, [
    { ownerId: 'a', amountMinor: majorToMinor(300) },
    { ownerId: 'b', amountMinor: majorToMinor(200) },
  ]);

  assert.equal(resolved.values.get('a'), 240);
  assert.equal(resolved.values.get('b'), 160);
  assert.equal(resolved.unallocatedValue, 0);
  assert.equal(resolved.overAllocated, true);
});

test('unclaimed value falls back to the broader allocation owner', () => {
  const resolved = resolveResourceClaims(1_000, [
    { ownerId: 'satellite', amountMinor: majorToMinor(250) },
  ], 'core');

  assert.equal(resolved.values.get('satellite'), 250);
  assert.equal(resolved.values.get('core'), 750);
  assert.equal(resolved.unallocatedValue, 0);
});

test('purchase plans start on new lines while punctuation stays inside each plan', () => {
  assert.deepEqual(parsePlannedPurchases(undefined), []);
  assert.deepEqual(parsePlannedPurchases(''), []);
  assert.deepEqual(parsePlannedPurchases('   \n  '), []);
  assert.deepEqual(
    parsePlannedPurchases('沪深300 ETF\n标普500 (VOO)\n纳指100'),
    ['沪深300 ETF', '标普500 (VOO)', '纳指100'],
  );
  assert.deepEqual(
    parsePlannedPurchases('黄金ETF; 银行定期；中短债基金, 美元定存、海外REITs'),
    ['黄金ETF; 银行定期；中短债基金, 美元定存、海外REITs'],
  );
  assert.deepEqual(
    parsePlannedPurchases('  平安银行，等股息率达标；分批买入。\r\n\r\n沪深300 ETF、黄金，分别观察。  \r招商银行, review; do not rush.\u2028VOO: monthly.\u2029'),
    ['平安银行，等股息率达标；分批买入。', '沪深300 ETF、黄金，分别观察。', '招商银行, review; do not rush.', 'VOO: monthly.'],
  );
});

test('computeFundingWaterfall prioritizes idle cash, then overweight trims, then lower-priority buckets bottom-up', () => {
  const buckets = [
    { id: 'equity', name: 'A股红利', currentValue: 40_000, targetValue: 60_000 }, // underweight by 20,000
    { id: 'gold', name: '黄金', currentValue: 25_000, targetValue: 20_000 },     // overweight by 5,000
    { id: 'bond', name: '债券理财', currentValue: 18_000, targetValue: 20_000 }, // lower priority
  ];
  const waterfall = computeFundingWaterfall(buckets, 'equity', { idleCash: 3_000 });
  assert.equal(waterfall.requiredAmount, 20_000);
  assert.equal(waterfall.coveredAmount, 20_000);
  assert.equal(waterfall.shortfallAmount, 0);
  assert.deepEqual(waterfall.steps, [
    { sourceType: 'idle_cash', amount: 3_000 },
    { sourceType: 'overweight_trim', bucketId: 'gold', bucketName: '黄金', amount: 5_000 },
    { sourceType: 'lower_priority_redeem', bucketId: 'bond', bucketName: '债券理财', amount: 12_000 },
  ]);
});

test('preset ladders match gold, chinext, oil and dividend yield position schedules and resolve active tiers', () => {
  const gold = buildPresetLadderConfig('gold_518850');
  assert.equal(gold.rows.length, 12);
  // 5.02 is above 5.00 (<2350), so it stays in <2600 (5.50) until price actually drops to <= 5.00
  const goldAt502 = resolveActiveLadderTier(gold, 5.02)!;
  assert.equal(goldAt502.activeRow.label, '<2600');
  assert.equal(goldAt502.activeRow.positionPercent, 15);
  assert.equal(goldAt502.nextBuyRow?.triggerValue, 5.0);
  assert.equal(goldAt502.nextSellRow?.triggerValue, 6.0);

  const goldAt500 = resolveActiveLadderTier(gold, 5.00)!;
  assert.equal(goldAt500.activeRow.label, '<2350');
  assert.equal(goldAt500.activeRow.positionPercent, 25);
  assert.equal(goldAt500.nextBuyRow?.triggerValue, 4.5);
  assert.equal(goldAt500.nextSellRow?.triggerValue, 5.5);

  const goldAt530 = resolveActiveLadderTier(gold, 5.30)!;
  assert.equal(goldAt530.activeRow.label, '<2600');
  assert.equal(goldAt530.activeRow.positionPercent, 15);

  // Custom gold schedule matching <3300 (7.0, 4%), <3500 (7.5, 2%), <3800 (8.0, 1%), >3800 (8.1, 0%)
  const customGold = {
    kind: 'price' as const,
    rows: [
      { id: 'g1', label: '<3300', triggerValue: 7.0, positionPercent: 4 },
      { id: 'g2', label: '<3500', triggerValue: 7.5, positionPercent: 2 },
      { id: 'g3', label: '<3800', triggerValue: 8.0, positionPercent: 1 },
      { id: 'g4', label: '>3800', triggerValue: 8.1, positionPercent: 0 },
    ],
  };
  const goldAt3600Plus = resolveActiveLadderTier(customGold, 7.60)!;
  assert.equal(goldAt3600Plus.activeRow.label, '<3800');
  assert.equal(goldAt3600Plus.activeRow.positionPercent, 1);
  assert.equal(goldAt3600Plus.nextBuyRow?.label, '<3500');
  assert.equal(goldAt3600Plus.nextSellRow?.label, '>3800');
  assert.equal(resolveActiveLadderTier(customGold, 7.50)!.activeRow.label, '<3500');
  assert.equal(resolveActiveLadderTier(customGold, 7.20)!.activeRow.label, '<3500');
  assert.equal(resolveActiveLadderTier(customGold, 8.20)!.activeRow.label, '>3800');

  const chinext = buildPresetLadderConfig('chinext_159915');
  assert.equal(chinext.rows.length, 21);
  const chinextAt2185 = resolveActiveLadderTier(chinext, 2185)!;
  assert.equal(chinextAt2185.activeRow.triggerValue, 2200);
  assert.equal(chinextAt2185.activeRow.positionPercent, 52);
  // 2050 has not dropped to 2000 yet -> stays in 2200 tier
  assert.equal(resolveActiveLadderTier(chinext, 2050)!.activeRow.triggerValue, 2200);
  assert.equal(resolveActiveLadderTier(chinext, 2000)!.activeRow.triggerValue, 2000);

  const oil = buildPresetLadderConfig('oil_513350');
  assert.equal(oil.rows.length, 12);
  const oilAt086 = resolveActiveLadderTier(oil, 0.865)!;
  assert.equal(oilAt086.activeRow.triggerValue, 0.9);
  assert.equal(oilAt086.activeRow.positionPercent, 15);
  assert.equal(resolveActiveLadderTier(oil, 1.35)!.activeRow.positionPercent, 0);

  const dividend = buildPresetLadderConfig('dividend_yield');
  assert.equal(dividend.rows.length, 11);
  // 5.82% has not risen to 6.0% yet -> stays in 5.5% (50%) until yield reaches >= 6.0%
  const divAt582 = resolveActiveLadderTier(dividend, 5.82)!;
  assert.equal(divAt582.activeRow.triggerValue, 5.5);
  assert.equal(divAt582.activeRow.positionPercent, 50);
  assert.equal(divAt582.nextBuyRow?.triggerValue, 6.0);
  assert.equal(divAt582.nextSellRow?.triggerValue, 5.0);

  const divAt600 = resolveActiveLadderTier(dividend, 6.0)!;
  assert.equal(divAt600.activeRow.triggerValue, 6.0);
  assert.equal(divAt600.activeRow.positionPercent, 60);
  assert.equal(divAt600.nextBuyRow?.triggerValue, 6.5);
  assert.equal(divAt600.nextSellRow?.triggerValue, 5.5);
});

test('computePlanDynamicMetrics calculates dynamic targets and reserve requirements across ladder, stocks, dividend and simple modes', () => {
  const gold = buildPresetLadderConfig('gold_518850');
  const goldMetrics = computePlanDynamicMetrics(
    { targetValue: 100_000, currentValue: 24_800, planMode: 'ladder', ladderConfig: { ...gold, currentQuote: 5.30 } },
  );
  assert.equal(goldMetrics.activePositionPercent, 15);
  assert.equal(goldMetrics.dynamicTargetValue, 15_000);
  assert.equal(goldMetrics.reserveNeededValue, 85_000);
  assert.equal(goldMetrics.dynamicGapValue, -9_800);

  const stockMetrics = computePlanDynamicMetrics({
    targetValue: 150_000,
    currentValue: 78_000,
    planMode: 'stocks',
    stockCards: [
      { id: '1', name: '美的集团', symbol: '000333', weightPercent: 50, targetPositionPercent: 60 },
      { id: '2', name: '福耀玻璃', symbol: '600660', weightPercent: 50, targetPositionPercent: 40 },
    ],
  });
  assert.equal(stockMetrics.activePositionPercent, 50);
  assert.equal(stockMetrics.dynamicTargetValue, 75_000);
  assert.equal(stockMetrics.reserveNeededValue, 75_000);
  assert.equal(stockMetrics.dynamicGapValue, -3_000);
});

test('parseEditableLadderRows and syncEditableLadderLabel keep inline grid edits valid and labels in sync', () => {
  assert.equal(syncEditableLadderLabel('yield', '8', '7.2', '8.0%'), '7.2%');
  assert.equal(syncEditableLadderLabel('yield', '8', '7.2', '低估档'), '低估档');
  assert.equal(syncEditableLadderLabel('index', '2200', '2350', '2200'), '2350');
  assert.equal(syncEditableLadderLabel('price', '5.00', '4.80', '<2350'), '<2350');

  const okPrice = parseEditableLadderRows([
    { id: 'r1', label: '<2350', triggerValue: '5.00', positionPercent: '25' },
    { id: 'r2', label: '<2600', triggerValue: '5.50', positionPercent: '15' },
  ], 'price');
  assert.equal(okPrice.ok, true);
  if (okPrice.ok) {
    assert.deepEqual(okPrice.rows.map(r => r.triggerValue), [5, 5.5]);
    assert.deepEqual(okPrice.rows.map(r => r.label), ['<2350', '<2600']);
  }

  const badRow = parseEditableLadderRows([
    { id: 'r1', label: '', triggerValue: '-1', positionPercent: '25' },
  ], 'price');
  assert.deepEqual(badRow, { ok: false, error: 'invalid_row' });

  const overPct = parseEditableLadderRows([
    { id: 'r1', label: '', triggerValue: '5.0', positionPercent: '101' },
  ], 'yield');
  assert.deepEqual(overPct, { ok: false, error: 'invalid_row' });
});

test('dividend grid totals account for holdings, expose overallocations, and avoid partial trade signals', () => {
  const item = { targetValue: 1000, currentValue: 250, planMode: 'dividend' as const,
    ladderConfig: { kind: 'yield' as const, rows: [{ id: 'a', triggerValue: 4, positionPercent: 0 }] } };
  const partial = computePlanDynamicMetrics(item, { dividendGrid: { targetMinor: 60000, pending: false }, overrideQuote: 4 });
  assert.equal(partial.dynamicTargetValue, 600);
  assert.equal(partial.dynamicGapValue, 350);
  assert.equal(partial.reserveNeededValue, 400);
  const pending = computePlanDynamicMetrics(item, { dividendGrid: { targetMinor: 60000, pending: true }, overrideQuote: 4 });
  assert.equal(pending.quoteMissing, true);
  assert.equal(pending.dynamicTargetValue, 600);
  assert.equal(pending.activePositionPercent, null);
  assert.equal(pending.dynamicGapValue, 0);
  assert.equal(pending.reserveNeededValue, 0);
  const over = computePlanDynamicMetrics(item, { dividendGrid: { targetMinor: 120000, pending: false } });
  assert.equal(over.quoteMissing, false);
  assert.equal(over.dynamicTargetValue, 1200);
  assert.equal(over.activePositionPercent, 120);
  assert.equal(over.dynamicGapValue, 950);
  assert.equal(over.reserveNeededValue, 0);
  assert.equal(computePlanDynamicMetrics(item, { overrideQuote: 4 }).dynamicTargetValue, 0);
});

test('percentage budgets use decimal half-up rounding without truncating small percentages', () => {
  assert.equal(targetAmountMinorFromPercent(10.05, 10), 101);
  assert.equal(targetAmountMinorFromPercent(5_000_000, 1e-7), 1);
  assert.equal(targetAmountMinorFromPercent(5_000_000, 9.99e-8), 0);
  assert.equal(targetAmountMinorFromPercent(1001, 10.5), 10511);
  assert.equal(targetAmountMinorFromPercent(1001, Number.NaN), 0);
});

test('editor quota, amount toggle and fractional tier use the same cent rounding', () => {
  const preview = targetAmountFromPercent(1024.12, 12.5);
  assert.equal(preview, 128.02);
  const toggled = planPercentFromInput(String(preview), 'amount', 1024.12);
  assert.equal(targetAmountMinorFromPercent(1024.12, toggled), 12802);
  assert.equal(majorToMinor(1.005), 101);
  const row = { id: 'r', triggerValue: 3, positionPercent: 10.7 };
  const metrics = computePlanDynamicMetrics({ targetValue: 55, currentValue: 0,
    ladderConfig: { kind: 'yield', currentQuote: 3, rows: [row] } });
  assert.equal(targetAmountFromPercent(55, row.positionPercent), 5.89);
  assert.equal(metrics.dynamicTargetValue, targetAmountFromPercent(55, row.positionPercent));
});

test('plan cash pools aggregate converted fractions once, including signed amounts', () => {
  assert.equal(sumPlanAmounts([100.04, 900.41]), 1000.45);
  assert.equal(sumPlanAmounts([0.004, 0.004, 0.004]), 0.01);
  assert.equal(sumPlanAmounts([100.005, -99]), 1.01);
  assert.equal(sumPlanAmounts([-0.005]), -0.01);
});

test('normalizeDividendFundCode and matchDividendSleeveResource recognize mainland dividend funds and linked stocks only', () => {
  assert.equal(normalizeDividendFundCode('512890'), '512890');
  assert.equal(normalizeDividendFundCode(' sh512890 '), '512890');
  assert.equal(normalizeDividendFundCode('512890.SH'), '512890');
  assert.equal(normalizeDividendFundCode('007467.of'), '007467');
  assert.equal(normalizeDividendFundCode('00700'), null);
  assert.equal(normalizeDividendFundCode('AAPL'), null);

  const codes = collectConfiguredDividendCodes(
    {
      mode: 'rebalance',
      entryRule: 'both',
      drawdownBps: 1000,
      indexYieldBps: 500,
      funds: [
        { id: 'f1', name: '红利低波ETF', code: '512890', indexKind: 'low_volatility', weightBps: 5000 },
        { id: 'f2', name: '红利联接C', code: '007467', indexKind: 'low_volatility', weightBps: 5000 },
      ],
    },
    [
      { code: '600036', shareMode: 'linked' },
      { code: '601398', shareMode: 'manual' },
    ],
  );
  assert.deepEqual([...codes.fundCodes].sort(), ['007467', '512890']);
  assert.deepEqual([...codes.stockCodes], ['600036']);

  const owners = {
    fundOwner: { itemId: 'div-item', targetId: 'fund-target' },
    stockOwner: { itemId: 'div-item', targetId: 'stock-target' },
    ...codes,
  };

  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:etf', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: 'SH512890', holdingMode: 'unit',
    }, owners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '512890' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:otc', kind: 'holding', accountCategory: '场外基金', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '007467.OF', holdingMode: 'balance',
    }, owners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '007467' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'a:otc-acct', kind: 'account', accountCategory: '场外基金', accountCurrency: 'CNY',
      accountPortfolio: false, symbol: '007467',
    }, owners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '007467' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:cmb', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '600036.SH', holdingMode: 'unit',
    }, owners),
    { itemId: 'div-item', targetId: 'stock-target', role: 'dividend_stock', code: '600036' },
  );
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:icbc', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '601398', holdingMode: 'unit',
    }, owners),
    null,
  );
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:hk', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '512890', market: '港股', holdingMode: 'unit',
    }, owners),
    null,
  );
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:opt', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '512890', instrumentType: 'us_option', holdingMode: 'unit',
    }, owners),
    null,
  );
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:bond', kind: 'holding', accountCategory: '债券', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '007467', holdingMode: 'balance',
    }, owners),
    null,
  );
  // Same-numbered A-share stock (000001.SZ or plain 000001 unit holding) must never match OTC fund 000001,
  // whereas 000001.OF or OTC account 000001 does match.
  const otcCollisionOwners = {
    fundOwner: { itemId: 'div-item', targetId: 'fund-target' },
    fundCodes: new Set(['000001']),
    fundNamesByCode: new Map([['000001', '华夏成长混合']]),
    stockCodes: new Set<string>(),
  };
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:pingan-sz', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001.SZ', name: '平安银行', holdingMode: 'unit',
    }, otcCollisionOwners),
    null,
  );
  assert.equal(
    matchDividendSleeveResource({
      refKey: 'h:pingan-raw', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001', name: '平安银行', holdingMode: 'unit',
    }, otcCollisionOwners),
    null,
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:huaxia-of', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001.OF', name: '成长产品', holdingMode: 'unit',
    }, otcCollisionOwners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '000001' },
  );

  // When both OTC fund 000001 and linked stock 000001 are configured, positive fund identification
  // (OTC fund name hint or exact configured fund name) wins before stock matching, while 000001.SZ stays stock.
  const dualCollisionOwners = {
    fundOwner: { itemId: 'div-item', targetId: 'fund-target' },
    stockOwner: { itemId: 'div-item', targetId: 'stock-target' },
    fundCodes: new Set(['000001', '000333']),
    fundNamesByCode: new Map([
      ['000001', '华夏成长混合'],
      ['000333', '定制成长优选'],
    ]),
    stockCodes: new Set(['000001', '000333']),
  };
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:huaxia-raw', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001', name: '华夏成长混合', holdingMode: 'unit',
    }, dualCollisionOwners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '000001' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:custom-fund-name', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000333', name: '定制成长优选', holdingMode: 'unit',
    }, dualCollisionOwners),
    { itemId: 'div-item', targetId: 'fund-target', role: 'dividend_fund', code: '000333' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:pingan-stock', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001', name: '平安银行', holdingMode: 'unit',
    }, dualCollisionOwners),
    { itemId: 'div-item', targetId: 'stock-target', role: 'dividend_stock', code: '000001' },
  );
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:pingan-tagged', kind: 'holding', accountCategory: '股票/ETF', accountCurrency: 'CNY',
      accountPortfolio: true, symbol: '000001.SZ', name: '华夏成长混合', holdingMode: 'unit',
    }, dualCollisionOwners),
    { itemId: 'div-item', targetId: 'stock-target', role: 'dividend_stock', code: '000001' },
  );
});

test('normalizeAttributedShares, reconcileRoundedMinors, and buildFundGrids handle split shares, multi-stock FX, and held 0-weight funds', () => {
  assert.equal(normalizeAttributedShares(500 * (3212 / 4015)), 400);
  assert.equal(normalizeAttributedShares(123.4567), 123.4567);
  assert.equal(normalizeAttributedShares(0), 0);

  const reconciled = reconcileRoundedMinors(new Map([
    ['000001', 940 / 7],
    ['600036', 940 / 7],
  ]));
  assert.equal((reconciled.get('000001') ?? 0) + (reconciled.get('600036') ?? 0), 26857);

  const grids = buildFundGrids(
    {
      mode: 'hold',
      entryRule: 'both',
      drawdownBps: 1000,
      indexYieldBps: 500,
      funds: [
        { id: 'held-zero', name: '红利低波ETF', code: '512890', indexKind: 'low_volatility', weightBps: 0 },
        { id: 'empty-zero', name: '红利ETF', code: '510880', indexKind: 'dividend', weightBps: 0 },
      ],
    },
    100_000,
    buildPresetLadderConfig('dividend_yield'),
    { byFundCode: {}, byIndexCode: {} },
    { '512890': { lastPrice: 1, primaryValue: 10_000 } },
  );
  assert.equal(grids[0].targetMinor, null, 'held 0-weight fund with missing yield must stay pending');
  assert.equal(grids[1].targetMinor, 0, 'empty 0-weight fund stays 0');

  assert.equal(exactDecimalProduct(101, 1, 1.025), 103.525);
  assert.equal(majorToMinor(exactDecimalProduct(101, 1, 1.025)), 10353);
  assert.equal(exactDecimalSum([50.105, 53.42]), 103.525);

  const failedQuoteGrids = buildFundGrids(
    {
      mode: 'hold',
      entryRule: 'both',
      drawdownBps: 1000,
      indexYieldBps: 500,
      funds: [
        {
          id: 'failed-anchored',
          name: '红利低波ETF',
          code: '512890',
          indexKind: 'other',
          weightBps: 5000,
          reference: { asOf: '2026-10-01', indexYieldBps: 450, priceMicros: 1_000_000 },
          quote: { priceMicros: 800_000, date: '2026-10-29 15:00', fetchedAt: Date.parse('2026-10-29T07:05:00Z') },
          quoteFailedAt: Date.parse('2026-10-30T07:05:00Z'),
        },
        {
          id: 'index-only',
          name: '红利ETF',
          code: '510880',
          indexKind: 'other',
          weightBps: 5000,
          reference: { asOf: '2026-10-01', indexYieldBps: 550 },
          quoteFailedAt: Date.parse('2026-10-30T07:05:00Z'),
        },
      ],
    },
    20_000_00,
    buildPresetLadderConfig('dividend_yield'),
    { byFundCode: {}, byIndexCode: {} },
    {},
    { asOf: '2026-10-30', now: Date.parse('2026-10-30T08:00:00Z') },
  );
  assert.equal(failedQuoteGrids[0].resolved, null, 'failed ETF quote on anchored grid marks tier pending');
  assert.equal(failedQuoteGrids[0].targetMinor, null);
  assert.ok(failedQuoteGrids[1].resolved, 'pure index-only yield input without price anchor remains usable');
  assert.equal(failedQuoteGrids[1].targetMinor, 500_000);

  // Explicit stock classification overrides fund-name hints like "（红利指数）".
  assert.deepEqual(
    matchDividendSleeveResource({
      refKey: 'h:pa-note',
      kind: 'holding',
      accountCategory: '股票/ETF',
      accountCurrency: 'CNY',
      accountPortfolio: true,
      symbol: '000001',
      name: '平安银行（红利指数）',
      holdingMode: 'unit',
      securityFeeKind: 'stock',
    }, {
      stockOwner: { itemId: 'div-item', targetId: 'stock-target' },
      fundCodes: new Set<string>(),
      stockCodes: new Set(['000001']),
    }),
    { itemId: 'div-item', targetId: 'stock-target', role: 'dividend_stock', code: '000001' },
  );

  // Decimal claim subtraction preserves 101.505 - 90.00 = 11.505 without binary float loss.
  const claimRes = resolveResourceClaims(
    exactDecimalProduct(101, 1.005),
    [{ ownerId: 'fixed', amountMinor: 9000 }],
    'dividend',
  );
  assert.equal(claimRes.values.get('dividend'), 11.505);
  assert.equal(majorToMinor(claimRes.values.get('dividend') ?? 0), 1151);

  // Exact half-point parent ratio 4,065 / 20,000 = 20.325% rounds half-up to 20.33%.
  const ratioMetrics = computePlanDynamicMetrics(
    { targetValue: 20_000, currentValue: 0, planMode: 'dividend' },
    { dividendGrid: { targetMinor: 406_500, pending: false } },
  );
  assert.equal(ratioMetrics.activePositionPercent, 20.33);

  // buildPlanLadderConfigFromDraft preserves quoteFailedAt/quoteDate on non-pricing edits and clears on quote/symbol edits.
  const prevFailedLadder = {
    kind: 'price' as const,
    symbol: '518850',
    currentQuote: 4,
    quoteDate: '2026-10-29 15:00',
    quoteFailedAt: 1730270000000,
    rows: [{ id: 'r1', triggerValue: 5, positionPercent: 50 }],
  };
  const unchangedPricingDraft = buildPlanLadderConfigFromDraft({
    mode: 'ladder',
    kind: 'price',
    symbol: '518850',
    symbolName: '黄金ETF改名',
    currentQuote: '4',
    rows: [{ id: 'r1', label: '<5', triggerValue: '5', positionPercent: '50' }],
  }, prevFailedLadder);
  assert.equal(unchangedPricingDraft?.quoteFailedAt, 1730270000000);
  assert.equal(unchangedPricingDraft?.quoteDate, '2026-10-29 15:00');
  assert.equal(resolveActiveLadderTier(unchangedPricingDraft), null);

  const replacedPricingDraft = buildPlanLadderConfigFromDraft({
    mode: 'ladder',
    kind: 'price',
    symbol: '518850',
    symbolName: '黄金ETF',
    currentQuote: '4.25',
    rows: [{ id: 'r1', label: '<5', triggerValue: '5', positionPercent: '50' }],
  }, prevFailedLadder);
  assert.equal(replacedPricingDraft?.quoteFailedAt, undefined);
  assert.ok(resolveActiveLadderTier(replacedPricingDraft));

  // Changing kind from price to yield without explicitly editing the quote clears the inherited price 4.
  const kindSwitchedDraft = buildPlanLadderConfigFromDraft({
    mode: 'ladder',
    kind: 'yield',
    symbol: '518850',
    symbolName: '黄金ETF',
    currentQuote: '4',
    rows: [{ id: 'r1', label: '5.0%', triggerValue: '5', positionPercent: '50' }],
  }, prevFailedLadder);
  assert.equal(kindSwitchedDraft?.currentQuote, undefined);
  assert.equal(resolveActiveLadderTier(kindSwitchedDraft), null);

  const kindSwitchedExplicit = buildPlanLadderConfigFromDraft({
    mode: 'ladder',
    kind: 'yield',
    symbol: '518850',
    symbolName: '黄金ETF',
    currentQuote: '4',
    rows: [{ id: 'r1', label: '5.0%', triggerValue: '5', positionPercent: '50' }],
  }, prevFailedLadder, { quoteExplicitlyEdited: true });
  assert.equal(kindSwitchedExplicit?.currentQuote, 4);
});
