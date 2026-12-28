import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountRecord, Holding, HoldingTxn } from '../src/db.ts';
import type { AccountWithLatest } from '../src/services/assetService.ts';
import type { PlanStatus } from '../src/services/planService.ts';
import {
  buildPortableSnapshot as buildAutomaticSnapshot,
  getDefaultSnapshotFocusAccountIds,
  getSnapshotFocusAccountIds,
} from '../src/lib/portableSnapshot.ts';

const focusAccount: AccountWithLatest = {
  id: 'focus-account',
  name: '日常投资账户',
  category: '股票/ETF',
  type: 'asset',
  currency: 'CNY',
  portfolio: true,
  cashBalance: 40,
  createdAt: 1,
  sortOrder: 0,
  latestAmount: 700,
  latestDate: '2026-07-13',
  convertedAmount: 700,
};

const reserveAccount: AccountWithLatest = {
  id: 'reserve-account',
  name: '定期储蓄',
  category: '银行存款',
  type: 'asset',
  currency: 'CNY',
  productData: { rate: '2.0%', maturity: '2026-12-31' },
  createdAt: 2,
  sortOrder: 1,
  latestAmount: 300,
  latestDate: '2026-07-13',
  convertedAmount: 300,
};

const archivedAccount: AccountWithLatest = {
  ...reserveAccount,
  id: 'archived-account',
  name: '已归档账户',
  archivedAt: 3,
};

const holding: Holding = {
  id: 'holding-1',
  accountId: focusAccount.id,
  name: '宽基指数基金',
  symbol: 'INDEX',
  market: 'A股',
  lastPrice: 110,
  priceDate: '2026-07-10',
  sortOrder: 0,
  createdAt: 10,
};

const transactions: HoldingTxn[] = [
  { id: 'buy', accountId: focusAccount.id, holdingId: holding.id, date: '2026-07-01', kind: 'buy', shares: 10, price: 100, createdAt: 11 },
  { id: 'sell', accountId: focusAccount.id, holdingId: holding.id, date: '2026-07-12', kind: 'sell', shares: 4, price: 120, createdAt: 12 },
];

const records: AccountRecord[] = [
  { id: 'focus-record', accountId: focusAccount.id, date: '2026-07-13', amount: 700, createdAt: 20 },
  { id: 'reserve-record', accountId: reserveAccount.id, date: '2026-07-13', amount: 300, kind: 'sell', deltaAmount: 50, createdAt: 21 },
];

const planStatus: PlanStatus = {
  totalAssets: 1000,
  base: 1000,
  targetPercentSum: 100,
  allocationWarnings: [],
  unavailableValuationCount: 0,
  unplanned: [],
  equityAccounts: [],
  items: [
    {
      id: 'plan-growth', name: '成长配置', targetPercent: 60, categories: [`acct:${focusAccount.id}`],
      plannedPurchases: '宽基 ETF\n尚未持有的黄金 ETF',
      allocations: [{ refKey: 'h:holding', amountMinor: 60_000 }], sortOrder: 0, createdAt: 1,
      currentValue: 700, currentPercent: 70, targetValue: 600, gapValue: -100, gapPercent: -10,
      targets: [{
        id: 'target-index', planItemId: 'plan-growth', label: '指数配置', name: '指数配置', refKeys: ['h:holding'],
        allocations: [{ refKey: 'h:holding', amountMinor: 50_000 }],
        targetPercent: 50, targetAmount: 500, currency: 'CNY', currentValue: 660, gapValue: -160,
        linkedProducts: [{
          refKey: 'h:holding', name: '指数基金', kind: 'holding', accountId: focusAccount.id, currency: 'CNY',
          currentValue: 660, primaryValue: 660, sourceCurrentValue: 660, sourcePrimaryValue: 660,
          usesRemainder: true, overAllocated: false,
        }],
        sortOrder: 0, createdAt: 3,
      }],
      targetPercentSum: 50, candidates: [],
    },
    {
      id: 'plan-reserve', name: '稳健配置', targetPercent: 40, categories: [`acct:${reserveAccount.id}`], sortOrder: 1, createdAt: 2,
      currentValue: 300, currentPercent: 30, targetValue: 400, gapValue: 100, gapPercent: 10,
      targets: [], targetPercentSum: 0, candidates: [],
    },
  ],
};

const emptyPlanStatus = (totalAssets: number, unavailableValuationCount = 0): PlanStatus => ({
  items: [],
  totalAssets,
  base: totalAssets,
  targetPercentSum: 0,
  allocationWarnings: [],
  unavailableValuationCount,
  unplanned: [],
  equityAccounts: [],
});

test('automatic snapshot recalculates reverse cash from positions and exposes the integer initial anchor', () => {
  const snapshot = buildAutomaticSnapshot({
    accounts: [{ ...focusAccount, cashCalculationMode: 'initial-minus-holdings', cashInitialAmountMinor: 100000, cashBalance: -999, latestAmount: 1080, convertedAmount: 1080 }],
    records, holdings: [holding], transactions, exchangeRates: [], planStatus: emptyPlanStatus(1080),
    settings: { primaryCurrency: 'CNY' },
  });
  const saved = snapshot.accounts[0];
  assert.equal(saved.cashBalance, 420, '1000 initial + 80 realised P&L - 660 holdings');
  assert.equal(saved.nativeMonetaryValue, 1080);
  assert.equal(saved.cashCalculationMode, 'initial-minus-holdings');
  assert.equal(saved.cashInitialAmountMinor, 100000);
});

test('snapshot focus labels are optional and only accept active accounts', () => {
  assert.deepEqual(getDefaultSnapshotFocusAccountIds(), []);
  assert.deepEqual(
    getSnapshotFocusAccountIds(
      [focusAccount, reserveAccount, archivedAccount],
      [focusAccount.id, archivedAccount.id, 'missing-account'],
    ),
    [focusAccount.id],
  );
});

test('automatic snapshot v12 exports all active accounts and marks optional focus accounts', () => {
  const snapshot = buildAutomaticSnapshot({
    accounts: [focusAccount, reserveAccount, archivedAccount],
    records,
    holdings: [holding],
    transactions,
    exchangeRates: [{ id: 'CNY_USD', base: 'CNY', quote: 'USD', rate: 0.14, date: '2026-07-13', updatedAt: Date.parse('2026-07-13T01:00:00Z') }],
    planStatus,
    settings: { primaryCurrency: 'CNY', snapshotFocusAccountIds: [focusAccount.id] },
    generatedAt: new Date('2026-07-13T02:00:00.000Z'),
    trigger: 'test',
  });

  assert.equal(snapshot.schemaVersion, 12);
  assert.equal(snapshot.accountCount, 2);
  assert.equal(snapshot.focusAccountCount, 1);
  assert.deepEqual(snapshot.totals, {
    assets: 1000,
    liabilities: 0,
    netWorth: 1000,
    knownAssets: 1000,
    knownLiabilities: 0,
    knownNetWorth: 1000,
    missingAssetCount: 0,
    missingLiabilityCount: 0,
    isComplete: true,
  });
  assert.deepEqual(snapshot.categorySummary.map(row => [row.category, row.value]), [['股票/ETF', 700], ['银行存款', 300]]);
  assert.equal(snapshot.generatedAt, '2026-07-13T02:00:00.000Z');
  assert.equal(snapshot.accounts[0].isFocusAccount, true);
  assert.equal(snapshot.accounts[0].includedInTotals, true);
  assert.equal(snapshot.accounts[0].hiddenInApp, false);
  assert.equal(snapshot.accounts[1].isFocusAccount, false);
  assert.equal(snapshot.accounts[1].productData?.maturity, '2026-12-31');
  assert.equal(snapshot.allocationPlan.items[0].action, 'reduce');
  assert.equal(snapshot.allocationPlan.items[0].plannedPurchases, '宽基 ETF\n尚未持有的黄金 ETF');
  assert.equal(snapshot.allocationPlan.items[0].targets[0].targetPercent, 50);
  assert.equal(snapshot.allocationPlan.items[0].targets[0].targetAmount, 500);
  assert.deepEqual(snapshot.allocationPlan.items[0].targets[0].refKeys, ['h:holding']);
  assert.equal(snapshot.allocationPlan.items[0].resourceAllocations[0].amount, 600);
  assert.equal(snapshot.allocationPlan.items[0].targets[0].resourceAllocations[0].amount, 500);
  assert.equal(snapshot.allocationPlan.items[0].targets[0].linkedProducts[0].name, '指数基金');
  assert.equal(snapshot.allocationPlan.items[1].action, 'increase');
  assert.equal(snapshot.accounts[0].transactions[0].id, 'sell');
  assert.equal(snapshot.accounts[1].records[0].amount, 300);
  assert.equal(snapshot.accounts[1].records[0].deltaAmount, 50);
  assert.equal(snapshot.accounts[1].records[0].balanceAdjustment, false);

  const position = snapshot.accounts[0].holdings[0];
  assert.equal(position.status, 'active');
  assert.equal(position.shares, 6);
  assert.equal(position.averageCost, 100);
  assert.equal(position.dilutedCost, 86.666667);
  assert.equal(position.netInvested, 520);
  assert.equal(position.marketValue, 660);
  assert.equal(position.unrealizedPnl, 60);
  assert.equal(position.realizedPnl, 80);
  assert.equal(position.totalPnl, 140);
  assert.equal(position.totalPnlRate, 26.923077);
  assert.equal(position.priceDate, '2026-07-10');
  assert.equal(position.commissionRatePercent, 0);
  assert.equal(position.totalFees, 0);
  assert.equal(position.dayTradePnl, 0);
  assert.equal(position.dayTradeCount, 0);

  assert.doesNotMatch(JSON.stringify(snapshot), /哨兵|GPT|Claude|快账户/i);
});

test('automatic snapshot includes commission fees and same-day T+0 match metadata', () => {
  const snapshot = buildAutomaticSnapshot({
    accounts: [focusAccount],
    records,
    holdings: [holding],
    transactions: [
      { id: 'buy-am', accountId: focusAccount.id, holdingId: holding.id, date: '2026-11-20', executionTime: '10:00:00', kind: 'buy', shares: 200, price: 2.239, createdAt: 1 },
      { id: 'sell-am', accountId: focusAccount.id, holdingId: holding.id, date: '2026-11-20', executionTime: '10:45:02', kind: 'sell', shares: 100, price: 2.249, createdAt: 2 },
    ],
    exchangeRates: [],
    planStatus: emptyPlanStatus(700),
    settings: { primaryCurrency: 'CNY', defaultCommissionRatePercent: 0.01 },
  });
  const exportedHolding = snapshot.accounts[0].holdings[0];
  assert.equal(exportedHolding.commissionRatePercent, 0.01);
  assert.equal(exportedHolding.totalFees, 0.06);
  assert.equal(exportedHolding.dayTradeCount, 1);
  assert.equal(exportedHolding.dayTradePnl, 0.96);
  assert.equal(exportedHolding.realizedPnl, 0.96);
  const sellTxn = snapshot.accounts[0].transactions.find(tx => tx.id === 'sell-am')!;
  const buyTxn = snapshot.accounts[0].transactions.find(tx => tx.id === 'buy-am')!;
  assert.equal(sellTxn.fee, 0.02);
  assert.equal(sellTxn.isDayTrade, true);
  assert.equal(sellTxn.dayTradeShares, 100);
  assert.equal(sellTxn.dayTradePnl, 0.96);
  assert.equal(buyTxn.fee, 0.04);
  assert.equal(buyTxn.isDayTrade, true);
  assert.equal(buyTxn.dayTradeShares, 100);
});

test('automatic snapshot identifies quantity adjustments and preserves their cost anchors and fill references', () => {
  const snapshot = buildAutomaticSnapshot({
    accounts: [focusAccount], records, holdings: [holding],
    transactions: [
      ...transactions.map(txn => ({ ...txn, brokerRef: txn.id === 'sell' ? 'execution-123' : undefined })),
      { id: 'position-anchor', accountId: focusAccount.id, holdingId: holding.id, date: '2026-07-13',
        kind: 'buy', shares: 0, price: 0, quantitySnapshot: 8, costPriceSnapshot: 101.25, marketPriceSnapshot: 103.5, createdAt: 30 },
    ],
    exchangeRates: [], planStatus: emptyPlanStatus(920),
    settings: { primaryCurrency: 'CNY', snapshotFocusAccountIds: [] },
  });
  const anchor = snapshot.accounts[0].transactions.find(txn => txn.id === 'position-anchor')!;
  assert.equal(anchor.kind, 'position_adjustment');
  assert.equal(anchor.quantitySnapshot, 8);
  assert.equal(anchor.costPriceSnapshot, 101.25);
  assert.equal(anchor.marketPriceSnapshot, 103.5);
  assert.equal(anchor.amount, null);
  assert.equal(anchor.shares, null);
  assert.equal(snapshot.accounts[0].transactions.find(txn => txn.id === 'sell')?.brokerRef, 'execution-123');
  assert.equal(snapshot.accounts[0].holdings[0].shares, 8);
});

test('hidden accounts still count in totals while excluded accounts do not', () => {
  const hiddenAccount: AccountWithLatest = { ...reserveAccount, hidden: true };
  const excludedAccount: AccountWithLatest = { ...focusAccount, includeInTotals: false };
  const snapshot = buildAutomaticSnapshot({
    accounts: [hiddenAccount, excludedAccount],
    records: [],
    holdings: [],
    transactions: [],
    exchangeRates: [],
    planStatus: emptyPlanStatus(300),
    settings: { primaryCurrency: 'CNY', snapshotFocusAccountIds: [] },
  });

  assert.equal(snapshot.accountCount, 2);
  assert.equal(snapshot.includedAccountCount, 1);
  assert.equal(snapshot.hiddenAccountCount, 1);
  assert.equal(snapshot.totals.assets, 300);
  assert.deepEqual(snapshot.categorySummary.map(row => [row.category, row.value]), [['银行存款', 300]]);
  assert.equal(snapshot.accounts.find(account => account.id === hiddenAccount.id)?.includedInTotals, true);
  assert.equal(snapshot.accounts.find(account => account.id === hiddenAccount.id)?.hiddenInApp, true);
  assert.equal(snapshot.accounts.find(account => account.id === excludedAccount.id)?.includedInTotals, false);
  assert.equal(snapshot.accounts.find(account => account.id === excludedAccount.id)?.hiddenInApp, false);
});

test('automatic snapshot keeps unavailable conversions as unknown instead of zero', () => {
  const foreignAccount: AccountWithLatest = {
    ...reserveAccount,
    id: 'foreign-account',
    name: 'Foreign savings',
    currency: 'USD',
    latestAmount: 100,
    convertedAmount: 0,
    conversionUnavailable: true,
  };
  const metalAccount: AccountWithLatest = {
    ...reserveAccount,
    id: 'metal-account',
    name: 'Gold holding',
    category: '贵金属',
    currency: 'CNY',
    unit: 'gram',
    metalType: 'XAU',
    latestAmount: 5,
    metalValueInCurrency: 0,
    convertedAmount: 0,
    conversionUnavailable: true,
  };
  const snapshot = buildAutomaticSnapshot({
    accounts: [foreignAccount, metalAccount],
    records: [],
    holdings: [],
    transactions: [],
    exchangeRates: [],
    planStatus: emptyPlanStatus(0, 2),
    settings: { primaryCurrency: 'CNY', snapshotFocusAccountIds: [] },
  });

  assert.equal(snapshot.totals.assets, null);
  assert.equal(snapshot.totals.knownAssets, 0);
  assert.equal(snapshot.totals.missingAssetCount, 2);
  assert.equal(snapshot.accounts[0].convertedValue, null);
  assert.equal(snapshot.accounts[0].nativeMonetaryValue, 100);
  assert.equal(snapshot.accounts[0].conversionStatus, 'unavailable');
  assert.equal(snapshot.accounts[1].nativeMonetaryValue, null);
  assert.equal(snapshot.totalsByCurrency.USD.assets, 100);
  assert.equal(snapshot.totalsByCurrency.CNY.assets, null);
  assert.equal(snapshot.categorySummary.find(row => row.category === '银行存款')?.value, null);
  assert.equal(snapshot.allocationPlan.totalAssets, null);
  assert.equal(snapshot.allocationPlan.valuationComplete, false);
  assert.match(snapshot.dataQualityWarnings.join('\n'), /converted value unavailable/);
});

test('automatic snapshot applies an option contract multiplier to transaction amounts', () => {
  const optionAccount: AccountWithLatest = {
    id: 'option-account',
    name: '期权账户',
    category: '股票/ETF',
    type: 'asset',
    currency: 'USD',
    portfolio: true,
    cashBalance: 0,
    createdAt: 30,
    sortOrder: 0,
    latestAmount: 501,
    latestDate: '2026-07-22',
    convertedAmount: 501,
  };
  const optionHolding: Holding = {
    id: 'option-holding',
    accountId: optionAccount.id,
    name: 'ACME 看涨期权',
    symbol: 'ACME280121C00010000',
    market: '美股',
    instrumentType: 'us_option',
    optionUnderlying: 'ACME',
    optionExpiration: '2028-01-21',
    optionRight: 'call',
    optionStrikeMilli: 10_000,
    contractMultiplier: 100,
    lastPrice: 5.01,
    priceDate: '2026-07-22',
    sortOrder: 0,
    createdAt: 31,
  };
  const optionTransactions: HoldingTxn[] = [
    { id: 'option-buy', accountId: optionAccount.id, holdingId: optionHolding.id, date: '2026-07-01', kind: 'buy', shares: 2, price: 4, createdAt: 32 },
    { id: 'option-sell', accountId: optionAccount.id, holdingId: optionHolding.id, date: '2026-07-22', kind: 'sell', shares: 1, price: 5, createdAt: 33 },
  ];

  const snapshot = buildAutomaticSnapshot({
    accounts: [optionAccount],
    records: [],
    holdings: [optionHolding],
    transactions: optionTransactions,
    exchangeRates: [],
    planStatus: emptyPlanStatus(501),
    settings: { primaryCurrency: 'USD', snapshotFocusAccountIds: [] },
  });
  const exportedHolding = snapshot.accounts[0].holdings[0];
  const exportedTransactions = snapshot.accounts[0].transactions;

  assert.equal(exportedHolding.optionContract?.multiplier, 100);
  assert.equal(exportedHolding.marketValue, 501);
  assert.equal(exportedTransactions.find(transaction => transaction.id === 'option-buy')?.amount, 800);
  assert.equal(exportedTransactions.find(transaction => transaction.id === 'option-sell')?.amount, 500);
});

test('automatic snapshot carries both dividend strategies without adding planned money to actual assets', () => {
  const fundPlan = { mode: 'rebalance' as const, entryRule: 'both' as const, drawdownBps: 1000, indexYieldBps: 500, budgetMinor: 32000000, funds: [{ id: 'fund-plan', name: 'Planned only', indexKind: 'low_volatility' as const, weightBps: 10000 }] };
  const snapshot = buildAutomaticSnapshot({ accounts: [reserveAccount], records, holdings: [], transactions: [], exchangeRates: [], planStatus: emptyPlanStatus(300), settings: { primaryCurrency: 'CNY', dividendStrategy: 'funds', dividendBudgetMinor: 123456, dividendFundPlan: fundPlan } });
  assert.equal(snapshot.dividendWorkbench.strategy, 'funds');
  assert.deepEqual(snapshot.dividendWorkbench.fundPlan, fundPlan);
  assert.equal(snapshot.dividendWorkbench.budgetMinor, 123456);
  assert.equal(snapshot.totals.assets, 300);
});


test('automatic snapshot includes independent monitor plans after the tracked holding is sold or removed', () => {
  const monitor = { id: 'watch-empty', name: 'Former holding', kind: 'security' as const, symbol: '510300', currency: 'CNY',
    targetPriceMicros: 4000000, toleranceBps: 500, direction: 'at_or_below' as const, status: 'active' as const,
    accountId: 'deleted-account', holdingId: 'deleted-holding', createdAt: 1, updatedAt: 1 };
  const snapshot = buildAutomaticSnapshot({ accounts: [], records: [], holdings: [], transactions: [], exchangeRates: [],
    planStatus: emptyPlanStatus(0), settings: { primaryCurrency: 'CNY' }, priceMonitors: [monitor] });
  assert.deepEqual(snapshot.priceMonitors, [monitor]);
});

test('automatic snapshot exports active grid targets, current gaps and reserves while preserving full strategic quotas', () => {
  const dividendPlanStatus: PlanStatus = {
    totalAssets: 3_300_000,
    base: 3_300_000,
    targetTotal: 3_300_000,
    targetPercentSum: 10.5,
    liquidReservePoolValue: 500_000,
    totalReserveNeededValue: 294_525,
    allocationWarnings: [],
    unavailableValuationCount: 0,
    unplanned: [],
    equityAccounts: [],
    items: [
      {
        id: 'plan-dividend',
        name: '红利',
        planMode: 'dividend',
        mode: 'dividend',
        targetPercent: 10.5,
        categories: [],
        sortOrder: 0,
        createdAt: 1,
        currentValue: 10_000,
        currentPercent: 10_000 / 3_300_000 * 100,
        targetValue: 346_500,
        gapValue: 336_500,
        gapPercent: 10.5 - (10_000 / 3_300_000 * 100),
        activePositionPercent: 15,
        dynamicTargetPercent: 15,
        dynamicTargetValue: 51_975,
        reserveNeededValue: 294_525,
        dynamicGapValue: 41_975,
        resolvedLadder: null,
        quoteMissing: false,
        targets: [
          {
            id: 'tg-fund',
            planItemId: 'plan-dividend',
            role: 'dividend_fund',
            label: '红利基金',
            name: '红利基金',
            refKeys: [],
            currency: 'CNY',
            targetPercent: 7.5,
            targetAmount: 247_500,
            currentValue: 10_000,
            gapValue: 237_500,
            gridSubtotal: { targetMinor: 5_197_500, pending: false },
            linkedProducts: [
              {
                refKey: 'h:fund-1',
                name: '红利低波ETF',
                kind: 'holding',
                accountId: focusAccount.id,
                currency: 'CNY',
                currentValue: 10_000,
                primaryValue: 10_000,
                sourceCurrentValue: 10_000,
                sourcePrimaryValue: 10_000,
                usesRemainder: true,
                overAllocated: false,
              },
            ],
            sortOrder: 0,
            createdAt: 2,
          },
          {
            id: 'tg-stock',
            planItemId: 'plan-dividend',
            role: 'dividend_stock',
            label: '红利股',
            name: '红利股',
            refKeys: [],
            currency: 'CNY',
            targetPercent: 3,
            targetAmount: 99_000,
            currentValue: 0,
            gapValue: 99_000,
            gridSubtotal: { targetMinor: 0, pending: false },
            linkedProducts: [],
            sortOrder: 1,
            createdAt: 3,
          },
        ],
        targetPercentSum: 10.5,
        candidates: [],
      },
      {
        id: 'plan-pending',
        name: '待定网格',
        planMode: 'dividend',
        mode: 'dividend',
        targetPercent: 5,
        categories: [],
        sortOrder: 1,
        createdAt: 4,
        currentValue: 10_000,
        currentPercent: 10_000 / 3_300_000 * 100,
        targetValue: 165_000,
        gapValue: 155_000,
        gapPercent: 5 - (10_000 / 3_300_000 * 100),
        activePositionPercent: null,
        dynamicTargetValue: 36_000,
        reserveNeededValue: 0,
        dynamicGapValue: 0,
        resolvedLadder: null,
        quoteMissing: true,
        targets: [
          {
            id: 'tg-pending-stock',
            planItemId: 'plan-pending',
            role: 'dividend_stock',
            label: '红利股',
            name: '红利股',
            refKeys: [],
            currency: 'CNY',
            targetPercent: 5,
            targetAmount: 165_000,
            currentValue: 10_000,
            gapValue: 155_000,
            gridSubtotal: { targetMinor: 3_600_000, pending: true },
            linkedProducts: [],
            sortOrder: 0,
            createdAt: 5,
          },
        ],
        targetPercentSum: 5,
        candidates: [],
      },
    ],
  };

  const snapshot = buildAutomaticSnapshot({
    accounts: [focusAccount],
    records,
    holdings: [holding],
    transactions,
    exchangeRates: [],
    planStatus: dividendPlanStatus,
    settings: { primaryCurrency: 'CNY' },
  });

  assert.equal(snapshot.allocationPlan.liquidReservePoolValue, 500_000);
  assert.equal(snapshot.allocationPlan.totalReserveNeededValue, 294_525);

  const divItem = snapshot.allocationPlan.items[0];
  assert.equal(divItem.planMode, 'dividend');
  assert.equal(divItem.quoteMissing, false);
  assert.equal(divItem.targetValue, 346_500);
  assert.equal(divItem.activePositionPercent, 15);
  assert.equal(divItem.currentTargetValue, 51_975);
  assert.equal(divItem.knownCurrentTargetValue, 51_975);
  assert.equal(divItem.reserveNeededValue, 294_525);
  assert.equal(divItem.currentValue, 10_000);
  assert.equal(divItem.gapValue, 41_975);
  assert.equal(divItem.currentGapValue, 41_975);
  assert.equal(divItem.fullQuotaGapValue, 336_500);
  assert.equal(divItem.action, 'increase');

  const fundTg = divItem.targets[0];
  assert.equal(fundTg.role, 'dividend_fund');
  assert.equal(fundTg.gridPending, false);
  assert.equal(fundTg.targetAmount, 247_500);
  assert.equal(fundTg.currentTargetAmount, 51_975);
  assert.equal(fundTg.currentValue, 10_000);
  assert.equal(fundTg.gapValue, 41_975);
  assert.equal(fundTg.currentGapValue, 41_975);
  assert.equal(fundTg.fullQuotaGapValue, 237_500);
  assert.equal(fundTg.action, 'increase');
  assert.equal(fundTg.linkedProducts[0]?.name, '红利低波ETF');

  const stockTg = divItem.targets[1];
  assert.equal(stockTg.role, 'dividend_stock');
  assert.equal(stockTg.currentTargetAmount, 0);
  assert.equal(stockTg.gapValue, 0);
  assert.equal(stockTg.fullQuotaGapValue, 99_000);
  assert.equal(stockTg.action, 'on_track');

  const pendingItem = snapshot.allocationPlan.items[1];
  assert.equal(pendingItem.quoteMissing, true);
  assert.equal(pendingItem.currentTargetValue, null);
  assert.equal(pendingItem.knownCurrentTargetValue, 36_000);
  assert.equal(pendingItem.reserveNeededValue, null);
  assert.equal(pendingItem.gapValue, null);
  assert.equal(pendingItem.currentGapValue, null);
  assert.equal(pendingItem.fullQuotaGapValue, 155_000);
  assert.equal(pendingItem.action, null);
  assert.equal(pendingItem.targets[0].gridPending, true);
  assert.equal(pendingItem.targets[0].currentTargetAmount, null);
  assert.equal(pendingItem.targets[0].knownCurrentTargetAmount, 36_000);
  assert.equal(pendingItem.targets[0].gapValue, null);
  assert.equal(pendingItem.targets[0].action, null);

  // Regular price ladder at 0% active tier scales child currentTargetAmount to 0 while preserving targetAmount & fullQuotaGapValue.
  const zeroLadderStatus: PlanStatus = {
    totalAssets: 100_000,
    base: 100_000,
    targetPercentSum: 20,
    allocationWarnings: [],
    unavailableValuationCount: 0,
    unplanned: [],
    equityAccounts: [],
    items: [
      {
        id: 'ladder-zero',
        name: '黄金阶梯',
        planMode: 'ladder',
        mode: 'ladder',
        targetPercent: 20,
        categories: [],
        sortOrder: 0,
        createdAt: 1,
        currentValue: 0,
        currentPercent: 0,
        targetValue: 20_000,
        gapValue: 20_000,
        gapPercent: 20,
        activePositionPercent: 0,
        dynamicTargetPercent: 0,
        dynamicTargetValue: 0,
        reserveNeededValue: 20_000,
        dynamicGapValue: 0,
        resolvedLadder: {
          quote: 8.5,
          activeIndex: 1,
          activeRow: { id: 'r2', triggerValue: 8.0, positionPercent: 0 },
          sortedRows: [
            { id: 'r1', triggerValue: 5.0, positionPercent: 50 },
            { id: 'r2', triggerValue: 8.0, positionPercent: 0 },
          ],
        },
        quoteMissing: false,
        targets: [
          {
            id: 'ladder-child',
            planItemId: 'ladder-zero',
            label: '黄金ETF子仓',
            name: '黄金ETF子仓',
            refKeys: [],
            currency: 'CNY',
            targetPercent: 20,
            targetAmount: 20_000,
            currentValue: 0,
            gapValue: 20_000,
            linkedProducts: [],
            sortOrder: 0,
            createdAt: 2,
          },
        ],
        targetPercentSum: 20,
        candidates: [],
      },
    ],
  };
  const zeroLadderSnap = buildAutomaticSnapshot({
    accounts: [],
    records: [],
    holdings: [],
    transactions: [],
    exchangeRates: [],
    planStatus: zeroLadderStatus,
    settings: { primaryCurrency: 'CNY' },
  });
  const snapLadderParent = zeroLadderSnap.allocationPlan.items[0];
  const snapLadderChild = snapLadderParent.targets[0];
  assert.equal(snapLadderParent.currentTargetValue, 0);
  assert.equal(snapLadderParent.gapValue, 0);
  assert.equal(snapLadderParent.action, 'on_track');
  assert.equal(snapLadderChild.targetAmount, 20_000);
  assert.equal(snapLadderChild.fullQuotaGapValue, 20_000);
  assert.equal(snapLadderChild.currentTargetAmount, 0);
  assert.equal(snapLadderChild.currentGapValue, 0);
  assert.equal(snapLadderChild.gapValue, 0);
  assert.equal(snapLadderChild.action, 'on_track');

  // Unresolved ordinary ladder exports null knownCurrentTargetValue, and simple parent/child reconcile at half-cent actuals.
  const unresolvedAndHalfCentStatus: PlanStatus = {
    totalAssets: 4_000,
    base: 4_000,
    targetPercentSum: 100,
    allocationWarnings: [],
    unavailableValuationCount: 0,
    unplanned: [],
    equityAccounts: [],
    items: [
      {
        id: 'unresolved-ladder',
        name: '未定价阶梯',
        planMode: 'ladder',
        mode: 'ladder',
        targetPercent: 75,
        categories: [],
        sortOrder: 0,
        createdAt: 1,
        currentValue: 0,
        currentPercent: 0,
        targetValue: 3_000,
        gapValue: 3_000,
        gapPercent: 75,
        activePositionPercent: null,
        dynamicTargetValue: 3_000,
        reserveNeededValue: 0,
        dynamicGapValue: 0,
        resolvedLadder: null,
        quoteMissing: true,
        targets: [],
        targetPercentSum: 0,
        candidates: [],
      },
      {
        id: 'simple-half-cent',
        name: '基础半厘',
        planMode: 'simple',
        mode: 'simple',
        targetPercent: 25,
        categories: [],
        sortOrder: 1,
        createdAt: 2,
        currentValue: 101.505,
        currentPercent: 101.505 / 4_000 * 100,
        targetValue: 1_000,
        gapValue: 1_000 - 101.505,
        gapPercent: 25 - (101.505 / 4_000 * 100),
        activePositionPercent: 100,
        dynamicTargetPercent: 100,
        dynamicTargetValue: 1_000,
        reserveNeededValue: 0,
        dynamicGapValue: 898.49,
        resolvedLadder: null,
        quoteMissing: false,
        targets: [
          {
            id: 'simple-half-cent-child',
            planItemId: 'simple-half-cent',
            label: '唯一子仓',
            name: '唯一子仓',
            refKeys: [],
            currency: 'CNY',
            targetPercent: 25,
            targetAmount: 1_000,
            currentValue: 101.505,
            gapValue: 1_000 - 101.505,
            linkedProducts: [],
            sortOrder: 0,
            createdAt: 3,
          },
        ],
        targetPercentSum: 25,
        candidates: [],
      },
    ],
  };
  const edgeSnap = buildAutomaticSnapshot({
    accounts: [],
    records: [],
    holdings: [],
    transactions: [],
    exchangeRates: [],
    planStatus: unresolvedAndHalfCentStatus,
    settings: { primaryCurrency: 'CNY' },
  });
  assert.equal(edgeSnap.allocationPlan.items[0].currentTargetValue, null);
  assert.equal(edgeSnap.allocationPlan.items[0].knownCurrentTargetValue, null);
  assert.equal(edgeSnap.allocationPlan.items[1].gapValue, 898.49);
  assert.equal(edgeSnap.allocationPlan.items[1].targets[0].gapValue, 898.49);
});
