import { repairPlanReferences } from '../lib/planReferences';
import { v4 as uuidv4 } from 'uuid';
import { db, initializeSettings, updateSettings, type ExchangeRate, type PlanItem, type PlanTarget, type PlanTargetRole, type Settings } from '../db';
import { getAccountsWithLatest } from './assetService';
import { isAccountIncludedInTotals } from '../lib/accountPreferences';
import { computeBalanceHoldingPosition, computeHoldingPosition } from './holdingService';
import { convertAmountFromCache } from './rateService';
import { saveDividendBudget } from './dividendService';
import { saveDividendFundConfig } from './dividendFundService';
import { getHoldingMode } from '../lib/productPortfolio';
import { getHoldingContractMultiplier } from '../lib/usOption';
import { requestPortableSnapshot } from './portableSnapshotEvents';
import {
  addRational,
  computePlanDynamicMetrics,
  type PlanDynamicMetrics,
  type PlanRational,
  decimalToRational,
  exactDecimalProduct,
  exactDecimalSum,
  majorToMinor,
  mulRational,
  normalizeRational,
  rationalToNumber,
  resolvePlanChildTargetMetrics,
  roundRationalToMinor,
  getTargetRefKeys,
  getResourceAllocation,
  minorToMajor,
  resolveResourceClaims,
  sumTargetPercents,
  targetAmountFromPercent,
  sumPlanAmounts,
  targetPercentFromAmount,
} from '../lib/allocationPlan';
import { defaultDividendFundPlan } from '../lib/dividendFundPlan';
import { isExchangeTradedFundCode } from '../lib/dividendQuote';
import { dateInChina, mainlandCode } from '../lib/dividendWorkbench';
import {
  buildFundGrids,
  classifyDividendFundResource,
  collectConfiguredDividendCodes,
  matchDividendSleeveResource,
  normalizeAttributedShares,
  reconcileRationalMinors,
  stockGridTargetRational,
  sumGridTargets,
  visibleStockGrid,
  type DividendAutoMatch,
  type DividendFundGrid,
  type DividendSleeveOwner,
  type GridSubtotal,
} from '../lib/dividendPlanTargets';
import { loadDividendPlanBoard, type DividendPlanBoard } from './dividendPlanBoardService';
import { loadDividendFundYieldCache, refreshDividendFundMarketData } from './dividendFundYieldService';
import { fetchDividendMarketQuotes } from './dividendQuoteService';

// ---- Scopes ----
// A plan item links scopes at several granularities. Exact holding/cash scopes may
// split one real resource by amount across several items; unallocated value falls
// back through account > market slice > whole category so nothing is counted twice.
// Market keys are canonical so stored data survives language switches.
export type MarketKey = 'a' | 'us' | 'hk' | 'other';
export const MARKET_KEYS: MarketKey[] = ['a', 'us', 'hk', 'other'];
export const MARKET_LABEL_KEYS: Record<MarketKey, string> = {
  a: 'opt_a_share', us: 'opt_us_market', hk: 'opt_hk_market', other: 'opt_other',
};
// Categories whose holdings/accounts carry a market dimension worth splitting on
export const EQUITY_PLAN_CATEGORIES = ['股票/ETF', '场外基金'];

export function canonicalMarket(label?: string): MarketKey {
  if (!label) return 'other';
  if (/A股|A-Share/i.test(label)) return 'a';
  if (/美|US/i.test(label)) return 'us';
  if (/港|HK/i.test(label)) return 'hk';
  return 'other';
}

/** Fallback when no market is set: infer from the account currency (USD broker cash → US bucket). */
function marketFromCurrency(currency: string): MarketKey {
  if (currency === 'USD') return 'us';
  if (currency === 'HKD') return 'hk';
  if (currency === 'CNY') return 'a';
  return 'other';
}

export interface ScopeParts {
  category?: string;
  market?: MarketKey;
  accountId?: string;
  cashAccountId?: string;
  holdingId?: string;
}

export function splitScope(scope: string): ScopeParts {
  if (scope.startsWith('hold:')) return { holdingId: scope.slice(5) };
  if (scope.startsWith('cash:')) return { cashAccountId: scope.slice(5) };
  if (scope.startsWith('acct:')) return { accountId: scope.slice(5) };
  const at = scope.lastIndexOf('@');
  if (at < 0) return { category: scope };
  return { category: scope.slice(0, at), market: scope.slice(at + 1) as MarketKey };
}

export function makeScope(category: string, market?: MarketKey): string {
  return market ? `${category}@${market}` : category;
}

export function makeAccountScope(accountId: string): string {
  return `acct:${accountId}`;
}

export function makeHoldingScope(holdingId: string): string {
  return `hold:${holdingId}`;
}

export function makeCashScope(accountId: string): string {
  return `cash:${accountId}`;
}

// ---- PlanItem CRUD ----
export async function getPlanItems(): Promise<PlanItem[]> {
  const items = await db.planItems.toArray();
  return items.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
}

export type CreatePlanItemData = Pick<PlanItem, 'name' | 'targetPercent' | 'categories' | 'allocations' | 'plannedPurchases' | 'planMode' | 'ladderConfig' | 'stockCards'>;

export async function createPlanItem(data: CreatePlanItemData): Promise<string> {
  const count = await db.planItems.count();
  const id = uuidv4();
  const record: PlanItem = {
    name: data.name,
    targetPercent: data.targetPercent,
    categories: data.categories,
    ...(data.allocations !== undefined ? { allocations: data.allocations } : {}),
    ...(data.plannedPurchases !== undefined ? { plannedPurchases: data.plannedPurchases } : {}),
    ...(data.planMode !== undefined ? { planMode: data.planMode } : {}),
    ...(data.ladderConfig !== undefined ? { ladderConfig: data.ladderConfig } : {}),
    ...(data.stockCards !== undefined ? { stockCards: data.stockCards } : {}),
    id,
    sortOrder: count,
    createdAt: Date.now(),
  };
  await db.planItems.add(record);
  requestPortableSnapshot('allocation-plan-item-created');
  return id;
}

/** Seed an empty plan atomically so retries cannot leave a partial or duplicate plan. */
export async function createInitialPlanItems(items: Parameters<typeof createPlanItem>[0][]): Promise<void> {
  await db.transaction('rw', db.planItems, async () => {
    if (await db.planItems.count() > 0) throw new Error('PLAN_ALREADY_EXISTS');
    await db.planItems.bulkAdd(items.map((item, sortOrder) => ({
      ...item, id: uuidv4(), sortOrder, createdAt: Date.now(),
    })));
  });
  requestPortableSnapshot('allocation-plan-initialized');
}

export async function updatePlanItem(id: string, updates: Partial<PlanItem>): Promise<void> {
  await db.planItems.update(id, updates);
  requestPortableSnapshot('allocation-plan-item-updated');
}

export async function movePlanItem(id: string, direction: 'up' | 'down'): Promise<void> {
  await db.transaction('rw', db.planItems, async () => {
    const items = await getPlanItems();
    const index = items.findIndex(item => item.id === id);
    const swapIndex = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || swapIndex < 0 || swapIndex >= items.length) return;
    const next = [...items];
    const [moved] = next.splice(index, 1);
    next.splice(swapIndex, 0, moved);
    await Promise.all(next.map((item, sortOrder) => db.planItems.update(item.id, { sortOrder })));
  });
  requestPortableSnapshot('allocation-plan-reordered');
}

export async function deletePlanItem(id: string): Promise<void> {
  await db.transaction('rw', [db.planTargets, db.planItems], async () => {
    await db.planTargets.where('planItemId').equals(id).delete();
    await db.planItems.delete(id);
  });
  requestPortableSnapshot('allocation-plan-item-deleted');
}

export async function setPlanTargetTotal(value: number | undefined): Promise<void> {
  await updateSettings({ planTargetTotal: value });
  requestPortableSnapshot('allocation-plan-total-updated');
}

// ---- PlanTarget CRUD ----
export function inferDividendTargetRole(label: string): PlanTargetRole | undefined {
  const normalized = label.trim();
  if (/^(红利基金|场内红利基金|场外红利基金|dividend\s*funds?)$/i.test(normalized)) return 'dividend_fund';
  if (/^(红利股|红利个股|红利股票|dividend\s*stocks?)$/i.test(normalized)) return 'dividend_stock';
  return undefined;
}

type CreatePlanTargetData = Pick<PlanTarget, 'planItemId' | 'label' | 'refKeys' | 'allocations' | 'role'> & { targetPercent: number };

export async function createPlanTarget(data: CreatePlanTargetData): Promise<string> {
  const count = await db.planTargets.where('planItemId').equals(data.planItemId).count();
  const id = uuidv4();
  await db.planTargets.add({ ...data, id, sortOrder: count, createdAt: Date.now() });
  requestPortableSnapshot('allocation-target-created');
  return id;
}

export async function updatePlanTarget(id: string, updates: Partial<PlanTarget>): Promise<void> {
  await db.planTargets.update(id, updates);
  requestPortableSnapshot('allocation-target-updated');
}

export async function deletePlanTarget(id: string): Promise<void> {
  await db.transaction('rw', db.planTargets, async () => {
    await db.planTargets.delete(id);
  });
  requestPortableSnapshot('allocation-target-deleted');
}

// ---- Status: target vs actual ----
export interface TargetCandidate {
  refKey: string;          // 'h:<holdingId>' | 'c:<accountId>' | 'a:<accountId>'
  name: string;
  kind: 'holding' | 'cash' | 'account';
  accountId: string;
  currency: string;        // product's own currency
  currentValue: number;    // amount available/assigned at this hierarchy level, in `currency`
  primaryValue: number;    // amount available/assigned at this hierarchy level, primary currency
  sourceCurrentValue: number; // full real-world resource value, in `currency`
  sourcePrimaryValue: number; // full real-world resource value, primary currency
  requestedValue?: number; // configured amount before any proportional shortage adjustment
  usesRemainder: boolean;
  overAllocated: boolean;
}

export interface PlanTargetStatus extends PlanTarget {
  name: string;            // second-level subcategory name; never replaced by a linked product
  refKeys: string[];
  currency: string;        // primary currency for the aggregated second-level target
  targetPercent: number;   // share of the plan base; legacy fixed amounts are normalized here
  targetAmount: number;    // derived from targetPercent × base, in primary currency
  currentValue: number;    // sum of linked product values, in primary currency
  currentMinor?: number;   // exact rational minor-unit total of linked products
  gapValue: number;        // derived targetAmount − currentValue, in primary currency
  linkedProducts: TargetCandidate[];
  gridSubtotal?: GridSubtotal;
  actualMissing?: boolean;
}

export interface PlanItemStatus extends PlanItem, PlanDynamicMetrics {
  currentValue: number;     // primary currency
  currentMinor?: number;    // exact rational minor-unit total in primary currency
  currentPercent: number;   // share of current total assets
  targetValue: number;      // targetPercent × base (full-position strategic quota)
  gapValue: number;         // targetValue − currentValue (+ = buy more, − = trim)
  gapPercent: number;       // targetPercent − currentPercent
  dynamicTargetPercent?: number; // current target relative to full quota
  targets: PlanTargetStatus[];
  dividendGrids?: {
    funds: DividendFundGrid[];
    board?: DividendPlanBoard | null;
  };
  targetPercentSum: number; // portfolio percentage assigned to second-level subcategories
  candidates: TargetCandidate[];  // third-level products linkable to those subcategories
}

/** Keep the strategic gap for reports, but scale actionable target gaps by the active tier and wait for a reconciled valuation. */
export function getGenericTargetActionGap(item: PlanItemStatus, target: PlanTargetStatus): number | null {
  if (item.quoteMissing || item.actualMissing || target.actualMissing) return null;
  return resolvePlanChildTargetMetrics(
    { ...item, hasDividendGrids: Boolean(item.dividendGrids) },
    target,
  ).currentGapValue;
}

export function resolveExchangeRateRational(
  from: string,
  to: string,
  rates: readonly Pick<ExchangeRate, 'id' | 'rate' | 'updatedAt'>[],
): PlanRational | undefined {
  if (from === to) return { num: 1n, den: 1n };
  const direct = rates.find(r => r.id === `${from}_${to}`);
  const reverse = rates.find(r => r.id === `${to}_${from}`);
  const directOk = Boolean(direct && Number.isFinite(direct.rate) && direct.rate > 0);
  const reverseOk = Boolean(reverse && Number.isFinite(reverse.rate) && reverse.rate > 0);
  if (directOk && (!reverseOk || direct!.updatedAt >= reverse!.updatedAt)) {
    return decimalToRational(direct!.rate);
  }
  if (reverseOk) {
    const rev = decimalToRational(reverse!.rate);
    return rev.num > 0n ? normalizeRational(rev.den, rev.num) : undefined;
  }
  return undefined;
}

export async function getPrimaryToCnyRateRational(primaryCurrency: string): Promise<PlanRational | undefined> {
  if (primaryCurrency === 'CNY') return { num: 1n, den: 1n };
  const rates = await db.exchangeRates.toArray();
  return resolveExchangeRateRational(primaryCurrency, 'CNY', rates);
}

export interface AllocationWarning {
  level: 'item' | 'target';
  refKey: string;
  ownerId?: string;
  kind: 'over_allocated' | 'multiple_remainders';
}

export interface UnplannedEntry { category: string; market?: MarketKey; value: number; }

export interface PlanStatus {
  items: PlanItemStatus[];
  totalAssets: number;          // current total assets (primary currency)
  base: number;                 // amount the targets are measured against
  targetTotal?: number;         // user-set target total assets, if any
  targetPercentSum: number;
  liquidReservePoolValue?: number; // sum of liquid cash/wealth/deposit & broker idle cash in primary currency
  totalReserveNeededValue?: number; // sum of reserveNeededValue across all plan items
  allocationWarnings: AllocationWarning[];
  unavailableValuationCount: number;
  unplanned: UnplannedEntry[];  // asset value not covered by any item
  // For the scope form. The legacy field name is retained, but all asset accounts
  // are included so any portfolio holding/cash pool can be allocated explicitly.
  scopeNames?: Record<string, { name: string; inactive: boolean }>;
  holdingValuesBySymbol?: Record<string, { primaryValue: number; lastPrice: number }>;
  equityAccounts: {
    id: string;
    name: string;
    category: string;
    currency: string;
    cash?: { refKey: string; currentValue: number };
    holdings: { id: string; refKey: string; name: string; symbol?: string; currentValue: number }[];
  }[];
}

// The smallest unit of asset value the plan can assign: a holding, a portfolio's cash,
// or a whole non-portfolio account.
interface Atom {
  accountId: string;
  category: string;
  market?: MarketKey;      // only for equity categories
  holdingId?: string;      // only for portfolio holdings
  refKey: string;
  currency: string;
  currentValue: number;    // source/account currency
  value: number;           // primary currency
}

export async function getPlanStatus(): Promise<PlanStatus> {
  // Read and repair links under one transaction so an automatic snapshot cannot
  // overwrite a concurrent plan edit with an older copy of the plan.
  const { repaired, allAccounts, allHoldings } = await db.transaction('rw', [db.planItems, db.planTargets, db.accounts, db.holdings], async () => {
    const [storedItems, storedTargets, allAccounts, allHoldings] = await Promise.all([
      getPlanItems(), db.planTargets.toArray(), db.accounts.toArray(), db.holdings.toArray(),
    ]);
    const repaired = repairPlanReferences(storedItems, storedTargets, allAccounts, allHoldings);
    if (repaired.changedItems.length) await db.planItems.bulkPut(repaired.changedItems);
    if (repaired.changedTargets.length) await db.planTargets.bulkPut(repaired.changedTargets);
    return { repaired, allAccounts, allHoldings };
  });
  const [settings, acctData, dividendStocks] = await Promise.all([
    initializeSettings(),
    getAccountsWithLatest(),
    repaired.items.some(item => item.planMode === 'dividend') ? db.dividendStocks.toArray() : Promise.resolve([]),
  ]);
  const items = repaired.items;
  const allTargets = repaired.targets;
  if (repaired.changedItems.length || repaired.changedTargets.length) requestPortableSnapshot('obsolete-plan-references-cleaned');
  const sortedTargets = [...allTargets].sort((left, right) => left.sortOrder - right.sortOrder || left.createdAt - right.createdAt);
  const resolvedRoleByTargetId = new Map<string, PlanTargetRole>();
  let autoFundOwner: DividendSleeveOwner | undefined;
  let autoStockOwner: DividendSleeveOwner | undefined;
  for (const item of items) {
    const itemTargets = sortedTargets.filter(target => target.planItemId === item.id);
    const claimedRoles = new Set<PlanTargetRole>(itemTargets.flatMap(target => target.role ? [target.role] : []));
    for (const target of itemTargets) {
      const inferredRole = !target.role && item.planMode === 'dividend'
        ? inferDividendTargetRole(target.label)
        : undefined;
      const resolvedRole = target.role ?? (inferredRole && !claimedRoles.has(inferredRole) ? inferredRole : undefined);
      if (resolvedRole) {
        claimedRoles.add(resolvedRole);
        resolvedRoleByTargetId.set(target.id, resolvedRole);
        if (item.planMode === 'dividend') {
          if (resolvedRole === 'dividend_fund' && !autoFundOwner) {
            autoFundOwner = { itemId: item.id, targetId: target.id };
          } else if (resolvedRole === 'dividend_stock' && !autoStockOwner) {
            autoStockOwner = { itemId: item.id, targetId: target.id };
          }
        }
      }
    }
  }
  const configuredDividendCodes = collectConfiguredDividendCodes(settings.dividendFundPlan, dividendStocks);
  const autoDividendMatches = new Map<string, DividendAutoMatch>();
  const fundCodeByRefKey = new Map<string, string>();
  const fundQuoteByCode = new Map<string, number>();
  const chinaToday = dateInChina();
  const stockHoldingMeta = new Map<string, {
    refKey: string;
    code: string;
    accountId: string;
    category: string;
    market?: MarketKey;
    asOfShares: number;
    hasFuturePositionDelta: boolean;
    currentValue: number;
    valuationMissing: boolean;
  }>();
  const unvaluedResources = new Map<string, {
    refKey: string;
    accountId: string;
    category: string;
    market?: MarketKey;
    fullValuationMissing: boolean;
    stockCode?: string;
    asOfShares?: number;
    fundCode?: string;
  }>();
  const futureDeltaResources = new Map<string, {
    refKey: string;
    accountId: string;
    category: string;
    market?: MarketKey;
    stockCode?: string;
    asOfShares?: number;
    fundCode?: string;
  }>();
  const scopeNames: NonNullable<PlanStatus['scopeNames']> = {};
  for (const account of allAccounts) {
    const inactive = Boolean(account.archivedAt) || !isAccountIncludedInTotals(account);
    scopeNames[makeAccountScope(account.id)] = { name: account.name, inactive };
    scopeNames[makeCashScope(account.id)] = { name: account.name, inactive };
    for (const holding of allHoldings.filter(entry => entry.accountId === account.id)) {
      scopeNames[makeHoldingScope(holding.id)] = { name: holding.name, inactive };
    }
  }
  const primary = settings.primaryCurrency;
  const storedExchangeRates = await db.exchangeRates.toArray();
  const resolveRateRational = (from: string, to: string): PlanRational | undefined =>
    resolveExchangeRateRational(from, to, storedExchangeRates);
  const convertExactRationalFromCache = (amount: number, from: string, to: string): PlanRational | undefined => {
    if (from === to) return decimalToRational(amount);
    const rateRat = resolveRateRational(from, to);
    if (!rateRat) return undefined;
    return mulRational(decimalToRational(amount), rateRat);
  };
  const assetAccounts = acctData.accounts.filter(a => a.type === 'asset' && isAccountIncludedInTotals(a));

  interface ResourceInfo {
    refKey: string;
    name: string;
    kind: TargetCandidate['kind'];
    accountId: string;
    currency: string;
    currentValue: number;
    primaryValue: number;
    primaryRational: PlanRational;
  }
  interface AssignedResource {
    currentValue: number;
    primaryValue: number;
    primaryRational: PlanRational;
    requestedValue?: number;
    usesRemainder: boolean;
    overAllocated: boolean;
  }

  const atoms: Atom[] = [];
  const resources = new Map<string, ResourceInfo>();
  const accountCategory = new Map<string, string>();
  const portfolioIds = new Set(assetAccounts.filter(account => account.portfolio).map(account => account.id));
  const accountHoldingOptions: Record<string, { id: string; refKey: string; name: string; symbol?: string; currentValue: number }[]> = {};
  const holdingValuesBySymbol: Record<string, { primaryValue: number; lastPrice: number }> = {};
  const ladderFallbackQuoteBySymbol = new Map<string, number>();
  const allocationWarnings: AllocationWarning[] = [];
  let unavailableValuationCount = assetAccounts.filter(account => account.conversionUnavailable).length;
  const selectedRefs = new Set([
    ...items.flatMap(item => item.categories.flatMap(scope => {
      const parts = splitScope(scope);
      if (parts.holdingId) return [`h:${parts.holdingId}`];
      if (parts.cashAccountId) return [`c:${parts.cashAccountId}`];
      return [];
    })),
    ...allTargets.flatMap(target => getTargetRefKeys(target)),
  ]);

  for (const account of assetAccounts) {
    accountCategory.set(account.id, account.category);
    const usesMarketScope = EQUITY_PLAN_CATEGORIES.includes(account.category);
    if (account.portfolio) {
      const [holdings, txns] = await Promise.all([
        db.holdings.where('accountId').equals(account.id).toArray(),
        db.holdingTxns.where('accountId').equals(account.id).toArray(),
      ]);
      holdings.sort((left, right) => left.sortOrder - right.sortOrder || left.createdAt - right.createdAt);
      for (const holding of holdings) {
        const fullHoldingTxns = txns.filter(txn => txn.holdingId === holding.id);
        const asOfHoldingTxns = fullHoldingTxns.filter(txn => txn.date <= chinaToday);
        const mode = getHoldingMode(account.category, holding);
        const multiplier = getHoldingContractMultiplier(holding);
        const position = mode === 'balance'
          ? computeBalanceHoldingPosition(fullHoldingTxns)
          : computeHoldingPosition(fullHoldingTxns, multiplier);
        const asOfPosition = fullHoldingTxns.length === asOfHoldingTxns.length
          ? position
          : mode === 'balance'
            ? computeBalanceHoldingPosition(asOfHoldingTxns)
            : computeHoldingPosition(asOfHoldingTxns, multiplier);
        const hasFuturePositionDelta = Math.abs(position.shares - asOfPosition.shares) > 1e-9;
        const hasPositiveUnitPosition = mode === 'unit' && position.shares > 1e-9;
        const hasPositiveAsOfUnitPosition = mode === 'unit' && asOfPosition.shares > 1e-9;
        const hasActiveAsOfPosition = mode === 'balance' ? asOfPosition.shares > 0 : hasPositiveAsOfUnitPosition;
        const hasUsableUnitPrice = Number.isFinite(holding.lastPrice) && holding.lastPrice > 0;
        const unitPriceMissing = hasPositiveUnitPosition && !hasUsableUnitPrice;
        const currentValue = mode === 'balance'
          ? position.shares
          : hasUsableUnitPrice
            ? exactDecimalProduct(position.shares, multiplier, holding.lastPrice)
            : 0;
        const convertedHoldingRational = currentValue > 0
          ? convertExactRationalFromCache(currentValue, account.currency, primary)
          : { num: 0n, den: 1n };
        const convertedHoldingValue = convertedHoldingRational
          ? rationalToNumber(convertedHoldingRational)
          : undefined;
        const valuationMissing = unitPriceMissing || (currentValue > 0 && convertedHoldingValue === undefined);
        const asOfUnitPriceMissing = hasPositiveAsOfUnitPosition && !hasUsableUnitPrice;
        const effectiveValuationMissing = valuationMissing || asOfUnitPriceMissing;
        if (valuationMissing) unavailableValuationCount += 1;
        const primaryValue = convertedHoldingValue ?? 0;
        const primaryRational = convertedHoldingRational ?? { num: 0n, den: 1n };
        const refKey = `h:${holding.id}`;
        const holdingMarket = usesMarketScope
          ? (holding.market ? canonicalMarket(holding.market) : marketFromCurrency(account.currency))
          : undefined;
        resources.set(refKey, {
          refKey,
          name: holding.name,
          kind: 'holding',
          accountId: account.id,
          currency: account.currency,
          currentValue,
          primaryValue,
          primaryRational,
        });
        if (currentValue > 0 || selectedRefs.has(refKey)) {
          (accountHoldingOptions[account.id] ??= []).push({
            id: holding.id,
            refKey,
            name: holding.name,
            ...(holding.symbol ? { symbol: holding.symbol } : {}),
            currentValue,
          });
        }
        const classifiedFundCode = classifyDividendFundResource({
          accountCategory: account.category,
          accountCurrency: account.currency,
          accountPortfolio: true,
          symbol: holding.symbol,
          name: holding.name,
          market: holding.market,
          instrumentType: holding.instrumentType,
          holdingMode: mode,
          securityFeeKind: holding.securityFeeKind,
          configuredFundNamesByCode: configuredDividendCodes.fundNamesByCode,
          configuredStockNamesByCode: configuredDividendCodes.stockNamesByCode,
        });
        if (classifiedFundCode) {
          fundCodeByRefKey.set(refKey, classifiedFundCode);
          if (hasUsableUnitPrice) {
            fundQuoteByCode.set(classifiedFundCode, holding.lastPrice);
          }
        }
        let holdingStockCode: string | undefined;
        let holdingAsOfShares: number | undefined;
        if (
          !classifiedFundCode
          && account.currency === 'CNY'
          && (account.category === '股票/ETF' || account.category === '股票')
          && !holding.instrumentType
          && mode === 'unit'
          && !/美|港|US|HK/i.test(holding.market ?? '')
        ) {
          const stockCode = mainlandCode(holding.symbol ?? '');
          if (stockCode && (hasPositiveAsOfUnitPosition || hasPositiveUnitPosition)) {
            const asOfShares = Math.max(0, asOfPosition.shares);
            holdingStockCode = stockCode;
            holdingAsOfShares = asOfShares;
            stockHoldingMeta.set(refKey, {
              refKey,
              code: stockCode,
              accountId: account.id,
              category: account.category,
              market: holdingMarket,
              asOfShares,
              hasFuturePositionDelta,
              currentValue,
              valuationMissing: effectiveValuationMissing,
            });
          }
        }
        if (effectiveValuationMissing) {
          unvaluedResources.set(refKey, {
            refKey,
            accountId: account.id,
            category: account.category,
            market: holdingMarket,
            fullValuationMissing: valuationMissing,
            stockCode: holdingStockCode,
            asOfShares: holdingAsOfShares,
            fundCode: classifiedFundCode ?? undefined,
          });
        } else if (hasFuturePositionDelta) {
          futureDeltaResources.set(refKey, {
            refKey,
            accountId: account.id,
            category: account.category,
            market: holdingMarket,
            stockCode: holdingStockCode,
            asOfShares: holdingAsOfShares,
            fundCode: classifiedFundCode ?? undefined,
          });
        }
        const autoMatch = hasActiveAsOfPosition
          ? matchDividendSleeveResource(
              {
                refKey,
                kind: 'holding',
                accountCategory: account.category,
                accountCurrency: account.currency,
                accountPortfolio: true,
                symbol: holding.symbol,
                name: holding.name,
                market: holding.market,
                instrumentType: holding.instrumentType,
                holdingMode: mode,
                securityFeeKind: holding.securityFeeKind,
              },
              {
                fundOwner: autoFundOwner,
                stockOwner: autoStockOwner,
                fundCodes: configuredDividendCodes.fundCodes,
                fundNamesByCode: configuredDividendCodes.fundNamesByCode,
                stockCodes: configuredDividendCodes.stockCodes,
                stockNamesByCode: configuredDividendCodes.stockNamesByCode,
              },
            )
          : null;
        if (autoMatch) autoDividendMatches.set(refKey, autoMatch);
        if (holding.symbol) {
          const sym = holding.symbol.trim().toUpperCase();
          const isOtcFund = Boolean(classifiedFundCode && !isExchangeTradedFundCode(classifiedFundCode));
          const prev = holdingValuesBySymbol[sym];
          holdingValuesBySymbol[sym] = {
            primaryValue: (prev?.primaryValue ?? 0) + primaryValue,
            lastPrice: isOtcFund
              ? (prev?.lastPrice ?? 0)
              : (holding.lastPrice || prev?.lastPrice || 0),
          };
          if (hasUsableUnitPrice) {
            if (isOtcFund && classifiedFundCode) {
              ladderFallbackQuoteBySymbol.set(`${classifiedFundCode}.OF`, holding.lastPrice);
              ladderFallbackQuoteBySymbol.set(`OF${classifiedFundCode}`, holding.lastPrice);
            } else {
              ladderFallbackQuoteBySymbol.set(sym, holding.lastPrice);
              if (holdingStockCode) ladderFallbackQuoteBySymbol.set(holdingStockCode, holding.lastPrice);
              if (classifiedFundCode && isExchangeTradedFundCode(classifiedFundCode)) {
                ladderFallbackQuoteBySymbol.set(classifiedFundCode, holding.lastPrice);
              }
            }
          }
        }
        if (primaryValue > 0) {
          atoms.push({
            accountId: account.id,
            category: account.category,
            market: holdingMarket,
            holdingId: holding.id,
            refKey,
            currency: account.currency,
            currentValue,
            value: primaryValue,
          });
        }
      }

      const cashCurrentValue = Math.max(0, account.cashBalance ?? 0);
      const convertedCashRational = cashCurrentValue > 0
        ? convertExactRationalFromCache(cashCurrentValue, account.currency, primary)
        : { num: 0n, den: 1n };
      const convertedCashValue = convertedCashRational
        ? rationalToNumber(convertedCashRational)
        : undefined;
      if (cashCurrentValue > 0 && convertedCashValue === undefined) unavailableValuationCount += 1;
      const cashPrimaryValue = convertedCashValue ?? 0;
      const cashPrimaryRational = convertedCashRational ?? { num: 0n, den: 1n };
      const cashRefKey = `c:${account.id}`;
      if (cashCurrentValue > 0 && convertedCashValue === undefined) {
        unvaluedResources.set(cashRefKey, {
          refKey: cashRefKey,
          accountId: account.id,
          category: account.category,
          market: usesMarketScope ? marketFromCurrency(account.currency) : undefined,
          fullValuationMissing: true,
        });
      }
      resources.set(cashRefKey, {
        refKey: cashRefKey,
        name: account.name,
        kind: 'cash',
        accountId: account.id,
        currency: account.currency,
        currentValue: cashCurrentValue,
        primaryValue: cashPrimaryValue,
        primaryRational: cashPrimaryRational,
      });
      if (cashPrimaryValue > 0) {
        atoms.push({
          accountId: account.id,
          category: account.category,
          market: usesMarketScope ? marketFromCurrency(account.currency) : undefined,
          refKey: cashRefKey,
          currency: account.currency,
          currentValue: cashCurrentValue,
          value: cashPrimaryValue,
        });
      }
    } else {
      const currentValue = account.unit === 'gram'
        ? (account.metalValueInCurrency ?? 0)
        : account.latestAmount;
      const refKey = `a:${account.id}`;
      const accountMarket = usesMarketScope
        ? (account.productData?.market ? canonicalMarket(account.productData.market) : marketFromCurrency(account.currency))
        : undefined;
      const classifiedAccountFundCode = classifyDividendFundResource({
        accountCategory: account.category,
        accountCurrency: account.currency,
        accountPortfolio: false,
        symbol: account.productData?.code,
        name: account.name,
        market: account.productData?.market,
        configuredFundNamesByCode: configuredDividendCodes.fundNamesByCode,
        configuredStockNamesByCode: configuredDividendCodes.stockNamesByCode,
      });
      if (classifiedAccountFundCode) fundCodeByRefKey.set(refKey, classifiedAccountFundCode);
      if (account.conversionUnavailable && (account.unit === 'gram' ? account.latestAmount > 0 : currentValue > 0)) {
        unvaluedResources.set(refKey, {
          refKey,
          accountId: account.id,
          category: account.category,
          market: accountMarket,
          fullValuationMissing: true,
          fundCode: classifiedAccountFundCode ?? undefined,
        });
      }
      const autoMatch = matchDividendSleeveResource(
        {
          refKey,
          kind: 'account',
          accountCategory: account.category,
          accountCurrency: account.currency,
          accountPortfolio: false,
          symbol: account.productData?.code,
          name: account.name,
          market: account.productData?.market,
        },
        {
          fundOwner: autoFundOwner,
          stockOwner: autoStockOwner,
          fundCodes: configuredDividendCodes.fundCodes,
          fundNamesByCode: configuredDividendCodes.fundNamesByCode,
          stockCodes: configuredDividendCodes.stockCodes,
          stockNamesByCode: configuredDividendCodes.stockNamesByCode,
        },
      );
      if (autoMatch) autoDividendMatches.set(refKey, autoMatch);
      const accountPrimaryRational = !account.conversionUnavailable && currentValue > 0
        ? (convertExactRationalFromCache(currentValue, account.currency, primary) ?? decimalToRational(account.convertedAmount))
        : decimalToRational(account.convertedAmount);
      const accountPrimaryValue = !account.conversionUnavailable
        ? rationalToNumber(accountPrimaryRational)
        : account.convertedAmount;
      resources.set(refKey, {
        refKey,
        name: account.name,
        kind: 'account',
        accountId: account.id,
        currency: account.currency,
        currentValue,
        primaryValue: accountPrimaryValue,
        primaryRational: accountPrimaryRational,
      });
      if (accountPrimaryValue > 0) {
        atoms.push({
          accountId: account.id,
          category: account.category,
          market: accountMarket,
          refKey,
          currency: account.currency,
          currentValue,
          value: accountPrimaryValue,
        });
      }
    }
  }

  const itemIndex = new Map(items.map((item, index) => [item.id, index]));
  const exactClaims = new Map<string, { ownerId: string; amountMinor?: number }[]>();
  const accountOwners = new Map<string, string>();
  const marketOwners = new Map<string, string>();
  const wholeOwners = new Map<string, string>();
  const exactRefForScope = (scope: string): string | undefined => {
    const parts = splitScope(scope);
    if (parts.holdingId) return `h:${parts.holdingId}`;
    if (parts.cashAccountId) return `c:${parts.cashAccountId}`;
    if (parts.accountId && !portfolioIds.has(parts.accountId)) return `a:${parts.accountId}`;
    return undefined;
  };
  for (const item of items) {
    for (const scope of item.categories) {
      const parts = splitScope(scope);
      const exactRef = exactRefForScope(scope);
      if (exactRef) {
        const configured = getResourceAllocation(item.allocations, exactRef);
        const claims = exactClaims.get(exactRef) ?? [];
        claims.push({ ownerId: item.id, amountMinor: configured?.amountMinor });
        exactClaims.set(exactRef, claims);
      } else if (parts.accountId) {
        if (!accountOwners.has(parts.accountId)) accountOwners.set(parts.accountId, item.id);
      } else if (parts.category && parts.market) {
        const key = makeScope(parts.category, parts.market);
        if (!marketOwners.has(key)) marketOwners.set(key, item.id);
      } else if (parts.category && !wholeOwners.has(parts.category)) {
        wholeOwners.set(parts.category, item.id);
      }
    }
  }

  const targetsByItemAndRef = new Map<string, PlanTarget[]>();
  for (const target of sortedTargets) {
    for (const refKey of getTargetRefKeys(target)) {
      const key = `${target.planItemId}\0${refKey}`;
      const list = targetsByItemAndRef.get(key) ?? [];
      list.push(target);
      targetsByItemAndRef.set(key, list);
    }
  }

  const resolveItemLevelDistribution = (
    atom: Pick<Atom, 'refKey' | 'accountId' | 'category' | 'market'>,
    availableValue: number,
  ) => {
    const claims = exactClaims.get(atom.refKey) ?? [];
    const standardFallbackId = accountOwners.get(atom.accountId)
      ?? (atom.market ? marketOwners.get(makeScope(atom.category, atom.market)) : undefined)
      ?? wholeOwners.get(atom.category);
    const autoOwnerId = autoDividendMatches.get(atom.refKey)?.itemId;
    const autoEligible = Boolean(autoOwnerId && !claims.some(claim => claim.ownerId === autoOwnerId));

    if (!autoEligible || !autoOwnerId) {
      return resolveResourceClaims(availableValue, claims, standardFallbackId);
    }

    const baseResolved = resolveResourceClaims(availableValue, claims);
    let remaining = baseResolved.unallocatedValue;
    if (remaining <= 0) return baseResolved;

    const values = new Map(baseResolved.values);
    let standardProtected = 0;
    if (standardFallbackId && standardFallbackId !== autoOwnerId && !claims.some(claim => claim.ownerId === standardFallbackId)) {
      const explicitStandardTargets = targetsByItemAndRef.get(`${standardFallbackId}\0${atom.refKey}`) ?? [];
      if (explicitStandardTargets.length > 0) {
        const hasRemainderTarget = explicitStandardTargets.some(
          target => getResourceAllocation(target.allocations, atom.refKey)?.amountMinor === undefined,
        );
        if (hasRemainderTarget) {
          standardProtected = remaining;
        } else {
          const requestedTargetAmount = exactDecimalSum(
            explicitStandardTargets.map(target => minorToMajor(getResourceAllocation(target.allocations, atom.refKey)?.amountMinor) ?? 0),
          );
          standardProtected = Math.min(remaining, requestedTargetAmount);
        }
      }
    }

    let autoCap = Number.POSITIVE_INFINITY;
    const autoMatch = autoDividendMatches.get(atom.refKey);
    const autoTargetObj = autoMatch ? sortedTargets.find(t => t.id === autoMatch.targetId) : undefined;
    if (autoMatch && autoTargetObj && getTargetRefKeys(autoTargetObj).includes(atom.refKey)) {
      const autoTargetAlloc = getResourceAllocation(autoTargetObj.allocations, atom.refKey);
      if (autoTargetAlloc?.amountMinor !== undefined) {
        const siblingTargets = (targetsByItemAndRef.get(`${autoOwnerId}\0${atom.refKey}`) ?? [])
          .filter(t => t.id !== autoMatch.targetId);
        const siblingHasRemainder = siblingTargets.some(
          t => getResourceAllocation(t.allocations, atom.refKey)?.amountMinor === undefined,
        );
        if (!siblingHasRemainder) {
          const siblingSum = exactDecimalSum(
            siblingTargets.map(t => minorToMajor(getResourceAllocation(t.allocations, atom.refKey)?.amountMinor) ?? 0),
          );
          autoCap = exactDecimalSum([minorToMajor(autoTargetAlloc.amountMinor) ?? 0, siblingSum]);
        }
      }
    }

    const availableForAuto = Math.max(0, exactDecimalSum([remaining, -standardProtected]));
    const autoAssigned = Math.max(0, Math.min(availableForAuto, autoCap));
    if (autoAssigned > 0) {
      values.set(autoOwnerId, exactDecimalSum([values.get(autoOwnerId) ?? 0, autoAssigned]));
    }
    remaining = Math.max(0, exactDecimalSum([remaining, -autoAssigned]));

    if (remaining > 0 && standardFallbackId) {
      values.set(standardFallbackId, exactDecimalSum([values.get(standardFallbackId) ?? 0, remaining]));
      remaining = 0;
    }

    return {
      ...baseResolved,
      values,
      unallocatedValue: remaining,
    };
  };

  const itemPrimaryRationals: PlanRational[][] = items.map(() => []);
  const itemResources = items.map(() => new Map<string, AssignedResource>());
  const unclaimed: Atom[] = [];
  for (const atom of atoms) {
    const claims = exactClaims.get(atom.refKey) ?? [];
    const resolved = resolveItemLevelDistribution(atom, atom.currentValue);
    if (resolved.overAllocated) {
      allocationWarnings.push({ level: 'item', refKey: atom.refKey, kind: 'over_allocated' });
    }
    if (resolved.residualClaimCount > 1) {
      allocationWarnings.push({ level: 'item', refKey: atom.refKey, kind: 'multiple_remainders' });
    }
    const primaryRate = atom.currentValue > 0 ? atom.value / atom.currentValue : 0;
    const sourceResource = resources.get(atom.refKey);
    for (const [ownerId, currentValue] of resolved.values) {
      const index = itemIndex.get(ownerId);
      if (index === undefined || currentValue <= 0) continue;
      const ownerClaims = claims.filter(claim => claim.ownerId === ownerId);
      const configuredValue = exactDecimalSum(ownerClaims.map(claim => minorToMajor(claim.amountMinor) ?? 0));
      const usesRemainder = ownerClaims.some(claim => claim.amountMinor === undefined) || ownerClaims.length === 0;
      const primaryRational = Math.abs(currentValue - atom.currentValue) <= 1e-12 && sourceResource
        ? sourceResource.primaryRational
        : (convertExactRationalFromCache(currentValue, atom.currency, primary)
            ?? decimalToRational(currentValue * primaryRate));
      const primaryValue = rationalToNumber(primaryRational);
      itemPrimaryRationals[index].push(primaryRational);
      itemResources[index].set(atom.refKey, {
        currentValue,
        primaryValue,
        primaryRational,
        requestedValue: usesRemainder ? undefined : configuredValue,
        usesRemainder,
        overAllocated: resolved.overAllocated,
      });
    }
    if (resolved.unallocatedValue > 0.000001) {
      unclaimed.push({
        ...atom,
        currentValue: resolved.unallocatedValue,
        value: resolved.unallocatedValue * primaryRate,
      });
    }
  }
  const itemTotalRationals = itemPrimaryRationals.map(parts =>
    parts.reduce(addRational, { num: 0n, den: 1n }),
  );
  const itemValues = itemTotalRationals.map(rat => rationalToNumber(rat));
  const itemCurrentMinors = itemTotalRationals.map(rat => roundRationalToMinor(rat));

  const totalAssetsRational = assetAccounts
    .filter(account => !account.archivedAt)
    .reduce((acc, account) => {
      if (account.conversionUnavailable) return acc;
      const accountSourceAmount = account.unit === 'gram'
        ? (account.metalValueInCurrency ?? 0)
        : account.latestAmount;
      const rat = accountSourceAmount > 0
        ? (convertExactRationalFromCache(accountSourceAmount, account.currency, primary) ?? decimalToRational(account.convertedAmount))
        : { num: 0n, den: 1n };
      return addRational(acc, rat);
    }, { num: 0n, den: 1n });
  const totalAssets = roundRationalToMinor(totalAssetsRational) / 100;
  const targetTotal = settings.planTargetTotal && settings.planTargetTotal > 0 ? settings.planTargetTotal : undefined;
  const base = targetTotal ?? totalAssets;
  const liveBaseIncomplete = targetTotal === undefined && unavailableValuationCount > 0;
  const candidateForRefKey = (refKey: string, assigned?: AssignedResource): TargetCandidate | undefined => {
    const resource = resources.get(refKey);
    if (!resource) return undefined;
    return {
      refKey,
      name: resource.name,
      kind: resource.kind,
      accountId: resource.accountId,
      currency: resource.currency,
      currentValue: assigned?.currentValue ?? resource.currentValue,
      primaryValue: assigned?.primaryValue ?? resource.primaryValue,
      sourceCurrentValue: resource.currentValue,
      sourcePrimaryValue: resource.primaryValue,
      requestedValue: assigned?.requestedValue,
      usesRemainder: assigned?.usesRemainder ?? true,
      overAllocated: assigned?.overAllocated ?? false,
    };
  };

  const legacyCurrencyForTarget = (target: PlanTarget) => (
    target.currency
    || getTargetRefKeys(target).map(refKey => candidateForRefKey(refKey)).find(Boolean)?.currency
    || primary
  );
  const targetCurrencies = new Set<string>([
    primary,
    ...allTargets
      .filter(target => !Number.isFinite(Number(target.targetPercent)))
      .map(legacyCurrencyForTarget),
  ]);
  const targetCurrencyRates = Object.fromEntries(await Promise.all(
    [...targetCurrencies].map(async currency => [currency, (await convertAmountFromCache(1, primary, currency)) ?? 0] as const),
  ));
  const reliableTargetCurrencies = new Set<string>([primary]);
  for (const currency of targetCurrencies) {
    if (storedExchangeRates.some(rate => (
      (rate.base === primary && rate.quote === currency)
      || (rate.base === currency && rate.quote === primary)
    ))) reliableTargetCurrencies.add(currency);
  }

  // Determine structural ownership of unpriced/unconverted or future-delta resources without mixing currency amounts and share counts.
  const resolveStructuralItemOwnership = (
    refKey: string,
    info: { accountId: string; category: string; market?: MarketKey },
  ) => {
    const claims = exactClaims.get(refKey) ?? [];
    const remainderOwners = new Set(claims.filter(c => c.amountMinor === undefined).map(c => c.ownerId));
    const amountOwners = new Set(claims.filter(c => (c.amountMinor ?? 0) > 0).map(c => c.ownerId));
    const standardFallbackId = accountOwners.get(info.accountId)
      ?? (info.market ? marketOwners.get(makeScope(info.category, info.market)) : undefined)
      ?? wholeOwners.get(info.category);
    const autoMatch = autoDividendMatches.get(refKey);
    const autoOwnerId = autoMatch?.itemId;
    const autoEligible = Boolean(autoOwnerId && !claims.some(c => c.ownerId === autoOwnerId));

    let potentialOwners: Set<string>;
    let unambiguousSingleItem: string | null;
    if (remainderOwners.size > 0) {
      potentialOwners = new Set([...remainderOwners, ...amountOwners]);
      unambiguousSingleItem = potentialOwners.size === 1 ? [...potentialOwners][0] : null;
    } else if (!autoEligible || !autoOwnerId) {
      potentialOwners = new Set([...amountOwners, ...(standardFallbackId ? [standardFallbackId] : [])]);
      unambiguousSingleItem = amountOwners.size === 0 && standardFallbackId ? standardFallbackId : null;
    } else {
      const explicitStandardTargets = (standardFallbackId && standardFallbackId !== autoOwnerId && !claims.some(c => c.ownerId === standardFallbackId))
        ? (targetsByItemAndRef.get(`${standardFallbackId}\0${refKey}`) ?? [])
        : [];
      const standardHasRemainderTarget = explicitStandardTargets.some(
        t => getResourceAllocation(t.allocations, refKey)?.amountMinor === undefined,
      );
      const standardHasAmountTarget = explicitStandardTargets.some(
        t => (getResourceAllocation(t.allocations, refKey)?.amountMinor ?? 0) > 0,
      );
      const autoTargetObj = autoMatch ? sortedTargets.find(t => t.id === autoMatch.targetId) : undefined;
      const autoHasExplicitCap = Boolean(
        autoTargetObj
        && getTargetRefKeys(autoTargetObj).includes(refKey)
        && getResourceAllocation(autoTargetObj.allocations, refKey)?.amountMinor !== undefined,
      );
      if (standardHasRemainderTarget && standardFallbackId) {
        potentialOwners = new Set([...amountOwners, standardFallbackId]);
        unambiguousSingleItem = amountOwners.size === 0 ? standardFallbackId : null;
      } else {
        potentialOwners = new Set([
          ...amountOwners,
          autoOwnerId,
          ...((standardHasAmountTarget || autoHasExplicitCap) && standardFallbackId ? [standardFallbackId] : []),
        ]);
        unambiguousSingleItem = amountOwners.size === 0 && !standardHasAmountTarget && !autoHasExplicitCap
          ? autoOwnerId
          : null;
      }
    }
    return { potentialOwners, unambiguousSingleItem };
  };

  const resolveStructuralTargetOwnership = (
    refKey: string,
    itemId: string,
    itemTargets: PlanTarget[],
    itemOwn: { potentialOwners: Set<string>; unambiguousSingleItem: string | null },
  ) => {
    const linkedTargets = itemTargets.filter(t => getTargetRefKeys(t).includes(refKey));
    const remainderTargets = new Set(
      linkedTargets.filter(t => getResourceAllocation(t.allocations, refKey)?.amountMinor === undefined).map(t => t.id),
    );
    const amountTargets = new Set(
      linkedTargets.filter(t => (getResourceAllocation(t.allocations, refKey)?.amountMinor ?? 0) > 0).map(t => t.id),
    );
    const autoMatch = autoDividendMatches.get(refKey);
    const fallbackTargetId = autoMatch?.itemId === itemId && !linkedTargets.some(t => t.id === autoMatch.targetId)
      ? autoMatch.targetId
      : undefined;
    let potentialTargets: Set<string>;
    let unambiguousSingleTarget: string | null;
    if (remainderTargets.size > 0) {
      potentialTargets = new Set([...remainderTargets, ...amountTargets]);
      unambiguousSingleTarget = itemOwn.unambiguousSingleItem === itemId && potentialTargets.size === 1
        ? [...potentialTargets][0]
        : null;
    } else {
      potentialTargets = new Set([...amountTargets, ...(fallbackTargetId ? [fallbackTargetId] : [])]);
      unambiguousSingleTarget = itemOwn.unambiguousSingleItem === itemId && amountTargets.size === 0 && fallbackTargetId
        ? fallbackTargetId
        : null;
    }
    return { potentialTargets, unambiguousSingleTarget };
  };

  const itemActualMissingIds = new Set<string>();
  const unvaluedItemOwnership = new Map<string, { potentialOwners: Set<string>; unambiguousSingleItem: string | null }>();
  for (const [refKey, unvalued] of unvaluedResources) {
    const itemOwn = resolveStructuralItemOwnership(refKey, unvalued);
    // Only restrict to dividend plans when full-timeline position is 0 and missing price arises solely from as-of calculation.
    for (const ownerId of itemOwn.potentialOwners) {
      const ownerItem = items.find(i => i.id === ownerId);
      if (unvalued.fullValuationMissing || ownerItem?.planMode === 'dividend') {
        itemActualMissingIds.add(ownerId);
      }
    }
    unvaluedItemOwnership.set(refKey, itemOwn);
  }
  const futureItemOwnership = new Map<string, { potentialOwners: Set<string>; unambiguousSingleItem: string | null }>();
  for (const [refKey, futureRes] of futureDeltaResources) {
    futureItemOwnership.set(refKey, resolveStructuralItemOwnership(refKey, futureRes));
  }

  const legacyTargetMigrations: { id: string; changes: Partial<PlanTarget> }[] = [];
  const statuses: PlanItemStatus[] = await Promise.all(items.map(async (item, index) => {
    const itemTargets = sortedTargets.filter(target => target.planItemId === item.id);
    const candidateRefs = new Set(itemResources[index].keys());
    for (const scope of item.categories) {
      const refKey = exactRefForScope(scope);
      if (refKey) candidateRefs.add(refKey);
    }
    for (const target of itemTargets) {
      for (const refKey of getTargetRefKeys(target)) candidateRefs.add(refKey);
    }

    const targetProductValues = new Map<string, Map<string, AssignedResource>>();
    for (const refKey of candidateRefs) {
      const parentAssigned = itemResources[index].get(refKey);
      const parentCurrentValue = parentAssigned?.currentValue ?? 0;
      const resource = resources.get(refKey);
      if (!resource) continue;
      const claims = itemTargets.flatMap(target => {
        if (!getTargetRefKeys(target).includes(refKey)) return [];
        const configured = getResourceAllocation(target.allocations, refKey);
        return [{ ownerId: target.id, amountMinor: configured?.amountMinor }];
      });
      const autoMatch = autoDividendMatches.get(refKey);
      const fallbackTargetId = autoMatch?.itemId === item.id && !claims.some(claim => claim.ownerId === autoMatch.targetId)
        ? autoMatch.targetId
        : undefined;
      const resolved = resolveResourceClaims(parentCurrentValue, claims, fallbackTargetId);
      if (resolved.overAllocated) {
        allocationWarnings.push({ level: 'target', refKey, ownerId: item.id, kind: 'over_allocated' });
      }
      if (resolved.residualClaimCount > 1) {
        allocationWarnings.push({ level: 'target', refKey, ownerId: item.id, kind: 'multiple_remainders' });
      }
      const primaryRate = resource.currentValue > 0 ? resource.primaryValue / resource.currentValue : 0;
      for (const target of itemTargets.filter(entry => (
        getTargetRefKeys(entry).includes(refKey)
        || (entry.id === fallbackTargetId && (resolved.values.get(entry.id) ?? 0) > 0)
      ))) {
        const currentValue = resolved.values.get(target.id) ?? 0;
        const configured = getResourceAllocation(target.allocations, refKey);
        const usesRemainder = configured?.amountMinor === undefined;
        const products = targetProductValues.get(target.id) ?? new Map<string, AssignedResource>();
        const assignedPrimaryRational = Math.abs(currentValue - resource.currentValue) <= 1e-12
          ? resource.primaryRational
          : (convertExactRationalFromCache(currentValue, resource.currency, primary)
              ?? decimalToRational(currentValue * primaryRate));
        const assignedPrimaryValue = rationalToNumber(assignedPrimaryRational);
        products.set(refKey, {
          currentValue,
          primaryValue: assignedPrimaryValue,
          primaryRational: assignedPrimaryRational,
          requestedValue: minorToMajor(configured?.amountMinor),
          usesRemainder,
          overAllocated: resolved.overAllocated,
        });
        targetProductValues.set(target.id, products);
      }
    }

    const targetActualMissingIds = new Set<string>();
    const unvaluedTargetsByRef = new Map<string, { potentialTargets: Set<string>; unambiguousSingleTarget: string | null }>();
    for (const [refKey, unvalued] of unvaluedResources) {
      const itemOwn = unvaluedItemOwnership.get(refKey);
      if (!itemOwn?.potentialOwners.has(item.id)) continue;
      const targetOwn = resolveStructuralTargetOwnership(refKey, item.id, itemTargets, itemOwn);
      if (unvalued.fullValuationMissing || item.planMode === 'dividend') {
        for (const tid of targetOwn.potentialTargets) targetActualMissingIds.add(tid);
      }
      unvaluedTargetsByRef.set(refKey, targetOwn);
    }
    const futureTargetsByRef = new Map<string, { potentialTargets: Set<string>; unambiguousSingleTarget: string | null }>();
    for (const [refKey] of futureDeltaResources) {
      const itemOwn = futureItemOwnership.get(refKey);
      if (!itemOwn?.potentialOwners.has(item.id)) continue;
      futureTargetsByRef.set(refKey, resolveStructuralTargetOwnership(refKey, item.id, itemTargets, itemOwn));
    }

    const targets: PlanTargetStatus[] = itemTargets.map(target => {
      const refKeys = getTargetRefKeys(target);
      const assignedProducts = targetProductValues.get(target.id);
      const displayRefKeys = assignedProducts
        ? [...new Set([...refKeys, ...assignedProducts.keys()])]
        : refKeys;
      const linkedProducts = displayRefKeys.flatMap(refKey => {
        const candidate = candidateForRefKey(refKey, assignedProducts?.get(refKey));
        return candidate ? [candidate] : [];
      });
      const targetTotalRational = displayRefKeys.reduce(
        (acc, refKey) => addRational(acc, assignedProducts?.get(refKey)?.primaryRational ?? { num: 0n, den: 1n }),
        { num: 0n, den: 1n },
      );
      const currentValue = rationalToNumber(targetTotalRational);
      const currentMinor = roundRationalToMinor(targetTotalRational);
      const legacyCurrency = legacyCurrencyForTarget(target);
      const currencyRate = targetCurrencyRates[legacyCurrency] ?? 1;
      const storedPercent = Number(target.targetPercent);
      const hasStoredPercent = Number.isFinite(storedPercent);
      const targetPercent = hasStoredPercent
        ? storedPercent
        : targetPercentFromAmount(base, Number(target.targetAmount) || 0, currencyRate);
      const resolvedRole = resolvedRoleByTargetId.get(target.id);
      const migrationChanges: Partial<PlanTarget> = {};
      if (target.refKey && target.refKeys === undefined) migrationChanges.refKeys = refKeys;
      if (!target.role && resolvedRole) migrationChanges.role = resolvedRole;
      if (
        !hasStoredPercent
        && base > 0
        && Number(target.targetAmount) > 0
        && targetPercent > 0
        && reliableTargetCurrencies.has(legacyCurrency)
      ) {
        migrationChanges.targetPercent = targetPercent;
      }
      if (Object.keys(migrationChanges).length > 0) {
        legacyTargetMigrations.push({ id: target.id, changes: migrationChanges });
      }
      const targetAmount = targetAmountFromPercent(base, targetPercent);
      const baseMissingForTarget = liveBaseIncomplete && (targetPercent > 0 || currentValue > 0);
      return {
        ...target,
        ...(resolvedRole ? { role: resolvedRole } : {}),
        ...(targetActualMissingIds.has(target.id) || baseMissingForTarget ? { actualMissing: true } : {}),
        name: target.label,
        refKeys,
        currency: primary,
        targetPercent,
        targetAmount,
        currentValue,
        currentMinor,
        gapValue: targetAmount - currentValue,
        linkedProducts,
      };
    });

    const candidates = [...candidateRefs]
      .flatMap(refKey => {
        const candidate = candidateForRefKey(refKey, itemResources[index].get(refKey) ?? {
          currentValue: 0,
          primaryValue: 0,
          primaryRational: { num: 0n, den: 1n },
          usesRemainder: false,
          overAllocated: false,
        });
        return candidate ? [candidate] : [];
      })
      .sort((left, right) => right.primaryValue - left.primaryValue);
    const currentValue = itemValues[index];
    const currentPercent = totalAssets > 0 ? currentValue / totalAssets * 100 : 0;
    const targetValue = targetAmountFromPercent(base, item.targetPercent);
    const fallbackSym = item.ladderConfig?.symbol?.trim().toUpperCase();
    // A holding price cannot stand in for a missing dividend yield, nor bypass a failed automatic ladder quote refresh.
    const yieldLadder = item.ladderConfig?.kind === 'yield'
      || (item.planMode === 'dividend' && !item.ladderConfig?.rows.length);
    const autoQuotedLadderFailed = Boolean(
      !yieldLadder
      && item.ladderConfig?.quoteFailedAt !== undefined
      && fallbackSym
      && /^\d{6}$/.test(fallbackSym),
    );
    const fallbackQuote = autoQuotedLadderFailed
      ? undefined
      : (item.ladderConfig?.currentQuote
          ?? (!yieldLadder && fallbackSym ? ladderFallbackQuoteBySymbol.get(fallbackSym) : undefined));
    const hasAnyDividendSleeveTarget = targets.some(
      target => target.role === 'dividend_fund' || target.role === 'dividend_stock',
    );
    const fundTarget = autoFundOwner?.itemId === item.id
      ? targets.find(target => target.id === autoFundOwner.targetId)
      : undefined;
    const stockTarget = autoStockOwner?.itemId === item.id
      ? targets.find(target => target.id === autoStockOwner.targetId)
      : undefined;
    let dividendGrids: PlanItemStatus['dividendGrids'];
    let dividendGrid: GridSubtotal | undefined;
    let itemActualMissing = itemActualMissingIds.has(item.id)
      || (liveBaseIncomplete && (item.targetPercent > 0 || currentValue > 0));
    if (item.planMode === 'dividend' && hasAnyDividendSleeveTarget) {
      for (const target of targets) {
        if (
          (target.role === 'dividend_fund' && target.id !== fundTarget?.id)
          || (target.role === 'dividend_stock' && target.id !== stockTarget?.id)
        ) {
          target.gridSubtotal = sumGridTargets([], Boolean(target.actualMissing));
        }
      }
      const allocatedStockSharesByCode = new Map<string, number>();
      const allocatedStockSharesRationalByCode = new Map<string, PlanRational>();
      const linkedStockActualCnyByCode = new Map<string, number>();
      const unvaluedLinkedStockCodes = new Set<string>();
      const futureDeltaStockCodes = new Set<string>();
      const ambiguousUnvaluedStockCodes = new Set<string>();
      const unvaluedFundCodesForTarget = new Set<string>();
      if (fundTarget) {
        for (const [refKey, unvalued] of unvaluedResources) {
          if (!unvalued.fundCode) continue;
          if (unvaluedTargetsByRef.get(refKey)?.potentialTargets.has(fundTarget.id)) {
            unvaluedFundCodesForTarget.add(unvalued.fundCode);
          }
        }
        for (const [refKey, futureRes] of futureDeltaResources) {
          if (!futureTargetsByRef.get(refKey)?.potentialTargets.has(fundTarget.id)) continue;
          fundTarget.actualMissing = true;
          itemActualMissing = true;
          if (futureRes.fundCode) {
            unvaluedFundCodesForTarget.add(futureRes.fundCode);
          }
        }
      }
      if (stockTarget) {
        for (const [refKey] of futureDeltaResources) {
          if (futureTargetsByRef.get(refKey)?.potentialTargets.has(stockTarget.id)) {
            stockTarget.actualMissing = true;
            itemActualMissing = true;
          }
        }
        for (const code of configuredDividendCodes.stockCodes) {
          allocatedStockSharesByCode.set(code, 0);
          allocatedStockSharesRationalByCode.set(code, { num: 0n, den: 1n });
        }
        const stockTargetProducts = targetProductValues.get(stockTarget.id);
        for (const [refKey, meta] of stockHoldingMeta) {
          if (meta.valuationMissing) {
            const targetUnvalued = unvaluedTargetsByRef.get(refKey);
            if (!targetUnvalued?.potentialTargets.has(stockTarget.id)) continue;
            unvaluedLinkedStockCodes.add(meta.code);
            if (targetUnvalued.unambiguousSingleTarget === stockTarget.id) {
              allocatedStockSharesRationalByCode.set(
                meta.code,
                addRational(allocatedStockSharesRationalByCode.get(meta.code) ?? { num: 0n, den: 1n }, decimalToRational(meta.asOfShares)),
              );
            } else {
              ambiguousUnvaluedStockCodes.add(meta.code);
            }
          } else if (meta.hasFuturePositionDelta) {
            const futureTargetOwn = futureTargetsByRef.get(refKey);
            if (!futureTargetOwn?.potentialTargets.has(stockTarget.id)) continue;
            futureDeltaStockCodes.add(meta.code);
            stockTarget.actualMissing = true;
            itemActualMissing = true;
            if (futureTargetOwn.unambiguousSingleTarget === stockTarget.id) {
              allocatedStockSharesRationalByCode.set(
                meta.code,
                addRational(allocatedStockSharesRationalByCode.get(meta.code) ?? { num: 0n, den: 1n }, decimalToRational(meta.asOfShares)),
              );
            } else {
              ambiguousUnvaluedStockCodes.add(meta.code);
              unvaluedLinkedStockCodes.add(meta.code);
            }
          } else if (meta.currentValue > 0) {
            const assigned = stockTargetProducts?.get(refKey);
            if (!assigned || assigned.currentValue <= 0) continue;
            const assignedRat = decimalToRational(assigned.currentValue);
            const totalRat = decimalToRational(meta.currentValue);
            const rawFrac = normalizeRational(assignedRat.num * totalRat.den, assignedRat.den * totalRat.num);
            const cappedFrac = rawFrac.num > rawFrac.den ? { num: 1n, den: 1n } : rawFrac;
            const contribSharesRat = mulRational(decimalToRational(meta.asOfShares), cappedFrac);
            allocatedStockSharesRationalByCode.set(
              meta.code,
              addRational(allocatedStockSharesRationalByCode.get(meta.code) ?? { num: 0n, den: 1n }, contribSharesRat),
            );
            linkedStockActualCnyByCode.set(
              meta.code,
              exactDecimalSum([linkedStockActualCnyByCode.get(meta.code) ?? 0, assigned.currentValue]),
            );
          }
        }
        for (const [code, ratShares] of allocatedStockSharesRationalByCode) {
          allocatedStockSharesByCode.set(code, normalizeAttributedShares(rationalToNumber(ratShares)));
        }
      }
      const stockNeedsConversion = Boolean(
        stockTarget && dividendStocks.some(stock => {
          const shares = stock.shareMode === 'manual'
            ? stock.manualShares
            : (allocatedStockSharesByCode.get(stock.code) ?? 0);
          const isVisible = stock.group !== 'hidden' || shares > 0 || unvaluedLinkedStockCodes.has(stock.code);
          if (!isVisible) return false;
          const hasFundedBudget = stockTarget.targetAmount > 0 && stock.weightBps > 0;
          return hasFundedBudget || shares > 0 || unvaluedLinkedStockCodes.has(stock.code);
        }),
      );
      const cnyToPrimaryRational = stockTarget && stockNeedsConversion
        ? resolveRateRational('CNY', primary)
        : { num: 1n, den: 1n };
      const primaryToCnyRational = stockTarget && stockNeedsConversion
        ? resolveRateRational(primary, 'CNY')
        : { num: 1n, den: 1n };
      const stockBudgetCnyMinor = stockTarget && stockNeedsConversion
        ? (primary === 'CNY'
            ? majorToMinor(stockTarget.targetAmount)
            : stockTarget.targetAmount > 0
              ? (primaryToCnyRational
                  ? roundRationalToMinor(mulRational(decimalToRational(stockTarget.targetAmount), primaryToCnyRational))
                  : undefined)
              : 0)
        : 0;
      const cache = fundTarget ? await loadDividendFundYieldCache() : undefined;
      const stockFxUnavailable = Boolean(
        stockTarget && stockNeedsConversion && primary !== 'CNY' && (!cnyToPrimaryRational || stockBudgetCnyMinor === undefined),
      );
      const rawBoard = stockTarget && !stockFxUnavailable
        ? await loadDividendPlanBoard(stockBudgetCnyMinor ?? 0, allocatedStockSharesByCode, chinaToday).catch(() => null)
        : stockTarget ? null : undefined;
      const board = rawBoard && ambiguousUnvaluedStockCodes.size > 0
        ? {
            ...rawBoard,
            stocks: rawBoard.stocks.map(row => (
              row.stock.shareMode !== 'manual' && ambiguousUnvaluedStockCodes.has(row.plan.code)
                ? {
                    ...row,
                    shareAttributionPending: true,
                    facts: {
                      ...row.facts,
                      status: 'quote_unverified' as const,
                      shares: 0,
                      amountMinor: undefined,
                    },
                  }
                : row
            )),
          }
        : rawBoard;
      const fundHoldingsForTarget: Record<string, { lastPrice: number; primaryValue: number; actualMissing?: boolean }> = {};
      for (const [code, lastPrice] of fundQuoteByCode) {
        fundHoldingsForTarget[code] = { lastPrice, primaryValue: 0 };
      }
      for (const code of unvaluedFundCodesForTarget) {
        const prev = fundHoldingsForTarget[code];
        fundHoldingsForTarget[code] = {
          lastPrice: prev?.lastPrice ?? 0,
          primaryValue: prev?.primaryValue ?? 0,
          actualMissing: true,
        };
      }
      if (fundTarget) {
        for (const [refKey, assigned] of targetProductValues.get(fundTarget.id) ?? []) {
          const code = fundCodeByRefKey.get(refKey);
          if (!code) continue;
          const prev = fundHoldingsForTarget[code];
          fundHoldingsForTarget[code] = {
            lastPrice: prev?.lastPrice ?? 0,
            primaryValue: exactDecimalSum([prev?.primaryValue ?? 0, assigned.primaryValue]),
            ...(prev?.actualMissing ? { actualMissing: true } : {}),
          };
        }
      }
      const rawFunds = fundTarget && cache ? buildFundGrids(
        settings.dividendFundPlan ?? defaultDividendFundPlan(), majorToMinor(fundTarget.targetAmount),
        item.ladderConfig, cache, fundHoldingsForTarget, { asOf: chinaToday },
      ) : [];
      const funds = liveBaseIncomplete
        ? rawFunds.map(grid => ({ ...grid, actualMissing: true }))
        : rawFunds;
      dividendGrids = { funds, board };
      if (fundTarget) {
        const fundActualMissing = Boolean(fundTarget.actualMissing || funds.some(g => g.actualMissing));
        if (fundActualMissing) {
          fundTarget.actualMissing = true;
          itemActualMissing = true;
        }
        fundTarget.gridSubtotal = sumGridTargets(funds.map(grid => grid.targetMinor), fundActualMissing);
      }
      if (stockTarget) {
        const stocks = board?.stocks.filter(
          row => visibleStockGrid(row) || unvaluedLinkedStockCodes.has(row.plan.code) || futureDeltaStockCodes.has(row.plan.code),
        );
        let stockActualMissing = Boolean(stockTarget.actualMissing);
        const rawTargetRationalByRow = stocks?.map(row => {
          let rawActualCny: number | null | undefined;
          if (row.stock.shareMode === 'manual') {
            const explicitShares = allocatedStockSharesByCode.get(row.plan.code) ?? 0;
            const reconciled = !unvaluedLinkedStockCodes.has(row.plan.code)
              && !futureDeltaStockCodes.has(row.plan.code)
              && Math.abs(explicitShares - row.plan.shares) <= 1e-6;
            if (reconciled) {
              rawActualCny = linkedStockActualCnyByCode.get(row.plan.code) ?? 0;
            } else {
              stockActualMissing = true;
              rawActualCny = undefined;
            }
          } else if (unvaluedLinkedStockCodes.has(row.plan.code)) {
            rawActualCny = null;
          } else if (futureDeltaStockCodes.has(row.plan.code)) {
            stockActualMissing = true;
            rawActualCny = undefined;
          } else {
            rawActualCny = linkedStockActualCnyByCode.get(row.plan.code) ?? 0;
          }
          const sharesRational = row.stock.shareMode === 'manual'
            ? decimalToRational(row.plan.shares)
            : allocatedStockSharesRationalByCode.get(row.plan.code);
          return {
            code: row.plan.code,
            rational: stockGridTargetRational(row, cnyToPrimaryRational, rawActualCny, sharesRational),
          };
        });
        const nonNullTargetRationals = new Map<string, PlanRational>();
        for (const entry of rawTargetRationalByRow ?? []) {
          if (entry.rational !== null) nonNullTargetRationals.set(entry.code, entry.rational);
        }
        const reconciledTargetMinors = reconcileRationalMinors(nonNullTargetRationals);
        const stockTargets = rawTargetRationalByRow?.map(entry => (
          entry.rational === null ? null : (reconciledTargetMinors.get(entry.code) ?? 0)
        )) ?? [null];
        if (stockActualMissing) {
          stockTarget.actualMissing = true;
          itemActualMissing = true;
        }
        stockTarget.gridSubtotal = sumGridTargets(stockTargets, stockActualMissing);
      }
      // Only configured grid rows have a current target. Unassigned quota stays in reserve.
      const subtotals = targets.flatMap(target => target.gridSubtotal ?? []);
      dividendGrid = {
        targetMinor: subtotals.reduce((sum, grid) => sum + grid.targetMinor, 0),
        pending: subtotals.some(grid => grid.pending),
        ...(itemActualMissing || subtotals.some(grid => grid.actualMissing) ? { actualMissing: true } : {}),
      };
    }
    const dynamicMetrics = computePlanDynamicMetrics(
      {
        targetValue,
        currentValue,
        planMode: item.planMode,
        ladderConfig: item.ladderConfig,
        stockCards: item.stockCards,
      },
      {
        overrideQuote: fallbackQuote && fallbackQuote > 0 ? fallbackQuote : undefined,
        dividendGrid,
        actualMissing: itemActualMissing,
        currentMinor: itemCurrentMinors[index],
      },
    );
    return {
      ...item,
      currentValue,
      currentMinor: itemCurrentMinors[index],
      currentPercent,
      targetValue,
      gapValue: targetValue - currentValue,
      gapPercent: item.targetPercent - currentPercent,
      dynamicTargetPercent: dynamicMetrics.activePositionPercent ?? undefined,
      ...dynamicMetrics,
      dividendGrids,
      targets,
      targetPercentSum: sumTargetPercents(targets),
      candidates,
    };
  }));

  if (legacyTargetMigrations.length > 0) {
    await db.transaction('rw', db.planTargets, async () => {
      await Promise.all(legacyTargetMigrations.map(({ id, changes }) => db.planTargets.update(id, changes)));
    });
    requestPortableSnapshot('allocation-target-hierarchy-migrated');
  }

  const refinedCategories = new Set<string>();
  for (const key of marketOwners.keys()) refinedCategories.add(splitScope(key).category!);
  for (const accountId of accountOwners.keys()) {
    const category = accountCategory.get(accountId);
    if (category) refinedCategories.add(category);
  }
  for (const refKey of exactClaims.keys()) {
    const resource = resources.get(refKey);
    const category = resource ? accountCategory.get(resource.accountId) : undefined;
    if (category) refinedCategories.add(category);
  }
  for (const refKey of autoDividendMatches.keys()) {
    const resource = resources.get(refKey);
    const category = resource ? accountCategory.get(resource.accountId) : undefined;
    if (category) refinedCategories.add(category);
  }
  const unplannedMap: Record<string, UnplannedEntry> = {};
  for (const atom of unclaimed) {
    if (atom.value <= 0.005) continue;
    const useMarket = atom.market !== undefined && refinedCategories.has(atom.category);
    const key = useMarket ? makeScope(atom.category, atom.market) : atom.category;
    if (!unplannedMap[key]) {
      unplannedMap[key] = { category: atom.category, market: useMarket ? atom.market : undefined, value: 0 };
    }
    unplannedMap[key].value += atom.value;
  }
  const unplanned = Object.values(unplannedMap)
    .filter(entry => entry.value > 0.005)
    .sort((left, right) => right.value - left.value);

  const LIQUID_RESERVE_CATEGORIES = new Set(['现金', '银行存款', '理财产品']);
  let liquidReserveRational: PlanRational = { num: 0n, den: 1n };
  for (const resource of resources.values()) {
    const cat = accountCategory.get(resource.accountId) ?? '';
    if (resource.kind === 'cash' || LIQUID_RESERVE_CATEGORIES.has(cat)) {
      liquidReserveRational = addRational(liquidReserveRational, resource.primaryRational);
    }
  }
  const liquidReservePoolValue = roundRationalToMinor(liquidReserveRational) / 100;
  const totalReserveNeededValue = sumPlanAmounts(statuses.map(item => item.reserveNeededValue));

  return {
    items: statuses,
    scopeNames,
    holdingValuesBySymbol,
    totalAssets,
    base,
    targetTotal,
    targetPercentSum: items.reduce((sum, item) => sum + item.targetPercent, 0),
    liquidReservePoolValue,
    totalReserveNeededValue,
    allocationWarnings,
    unavailableValuationCount,
    unplanned,
    equityAccounts: assetAccounts
      .map(account => {
        const cashRefKey = `c:${account.id}`;
        const cash = resources.get(cashRefKey);
        return {
          id: account.id,
          name: account.name,
          category: account.category,
          currency: account.currency,
          cash: cash && (cash.currentValue > 0 || selectedRefs.has(cashRefKey))
            ? { refKey: cashRefKey, currentValue: cash.currentValue }
            : undefined,
          holdings: accountHoldingOptions[account.id] ?? [],
        };
      }),
  };
}

/**
 * Converts primary-currency dividend sleeve quotas to CNY minor units for the
 * CNY-denominated dividend stock and fund workbenches, returning undefined when
 * FX conversion is unavailable so persisted CNY budgets are never overwritten with wrong-currency amounts.
 */
export function resolveDividendSleeveBudgetsInCny(
  status: Pick<PlanStatus, 'base' | 'items' | 'targetTotal' | 'unavailableValuationCount'> | null | undefined,
  primaryCurrency: string,
  primaryToCnyRate?: number | PlanRational,
): { stockBudgetMinor?: number; fundBudgetMinor?: number } {
  if (!status || status.base <= 0) return {};
  const baseComplete = (status.unavailableValuationCount ?? 0) === 0 || status.targetTotal != null;
  if (!baseComplete) return {};
  const divItems = status.items.filter(it => it.planMode === 'dividend');
  if (divItems.length === 0) return {};
  let rateRational: PlanRational | undefined;
  if (primaryCurrency === 'CNY') {
    rateRational = { num: 1n, den: 1n };
  } else if (typeof primaryToCnyRate === 'number') {
    rateRational = Number.isFinite(primaryToCnyRate) && primaryToCnyRate > 0
      ? decimalToRational(primaryToCnyRate)
      : undefined;
  } else if (primaryToCnyRate && primaryToCnyRate.num > 0n && primaryToCnyRate.den > 0n) {
    rateRational = primaryToCnyRate;
  }
  if (!rateRational) return {};
  const toCnyMinor = (primaryAmount: number): number => {
    if (primaryAmount <= 0) return 0;
    return primaryCurrency === 'CNY'
      ? majorToMinor(primaryAmount)
      : roundRationalToMinor(mulRational(decimalToRational(primaryAmount), rateRational));
  };
  let fundOwnerItem: PlanItemStatus | undefined;
  let fundTarget: PlanTargetStatus | undefined;
  let stockOwnerItem: PlanItemStatus | undefined;
  let stockTarget: PlanTargetStatus | undefined;
  for (const item of divItems) {
    if (!fundTarget) {
      const match = item.targets.find(tg => tg.role === 'dividend_fund');
      if (match) {
        fundOwnerItem = item;
        fundTarget = match;
      }
    }
    if (!stockTarget) {
      const match = item.targets.find(tg => tg.role === 'dividend_stock');
      if (match) {
        stockOwnerItem = item;
        stockTarget = match;
      }
    }
  }
  const firstDivItem = divItems[0];
  const stockBudgetPrimary = stockTarget
    ? stockTarget.targetAmount
    : fundTarget && fundOwnerItem
      ? Math.max(0, exactDecimalSum([fundOwnerItem.targetValue, -fundTarget.targetAmount]))
      : firstDivItem.targetValue;
  const stockBudgetMinor = toCnyMinor(stockBudgetPrimary);
  const fundBudgetMinor = fundTarget
    ? toCnyMinor(fundTarget.targetAmount)
    : stockTarget && stockOwnerItem
      ? toCnyMinor(Math.max(0, exactDecimalSum([stockOwnerItem.targetValue, -stockTarget.targetAmount])))
      : undefined;
  return { stockBudgetMinor, fundBudgetMinor };
}

export async function refreshDividendFundYields(
  funds: NonNullable<Settings['dividendFundPlan']>['funds'],
  options?: { force?: boolean },
): Promise<{ updated: number; failed: number }> {
  const res = await refreshDividendFundMarketData(funds, options);
  if (res.updated > 0 || res.failed > 0) {
    requestPortableSnapshot('dividend-fund-yields-refreshed');
  }
  return res;
}

export async function syncDividendSleeveBudgetsFromPlan(
  loadedStatus?: PlanStatus | null,
  loadedSettings?: Settings | null,
): Promise<boolean> {
  const [st, settingsRow] = await Promise.all([
    loadedStatus ? Promise.resolve(loadedStatus) : getPlanStatus().catch(() => null),
    loadedSettings ? Promise.resolve(loadedSettings) : initializeSettings().catch(() => null),
  ]);
  if (!st || !settingsRow) return false;
  const primary = settingsRow.primaryCurrency;
  const primaryToCnyRational = await getPrimaryToCnyRateRational(primary);
  const { stockBudgetMinor, fundBudgetMinor } = resolveDividendSleeveBudgetsInCny(st, primary, primaryToCnyRational);
  let changed = false;
  if (
    stockBudgetMinor !== undefined
    && Number.isSafeInteger(stockBudgetMinor)
    && stockBudgetMinor >= 0
    && (settingsRow.dividendBudgetMinor ?? -1) !== stockBudgetMinor
  ) {
    await saveDividendBudget(stockBudgetMinor).catch(() => {});
    changed = true;
  }
  const currentPlan = settingsRow.dividendFundPlan;
  if (
    currentPlan
    && fundBudgetMinor !== undefined
    && Number.isSafeInteger(fundBudgetMinor)
    && fundBudgetMinor >= 0
    && (currentPlan.budgetMinor ?? -1) !== fundBudgetMinor
  ) {
    await saveDividendFundConfig({ ...currentPlan, budgetMinor: fundBudgetMinor }).catch(() => {});
    changed = true;
  }
  return changed;
}

/**
 * Automatically fetches live quotes for 6-digit mainland ETFs/stocks/indices configured
 * on plan ladders and stock cards, persisting updated quotes onto the plan items.
 */
export async function refreshPlanQuotes(): Promise<{ updated: number; failed: number }> {
  const items = await db.planItems.toArray();
  const codeSet = new Set<string>();
  for (const item of items) {
    const ladderSym = item.ladderConfig?.symbol?.trim();
    if (ladderSym && item.ladderConfig?.kind !== 'yield' && /^\d{6}$/.test(ladderSym)) codeSet.add(ladderSym);
    for (const card of item.stockCards ?? []) {
      const sym = card.symbol?.trim();
      if (sym && /^\d{6}$/.test(sym)) codeSet.add(sym);
    }
  }
  const codes = [...codeSet];
  if (codes.length === 0) return { updated: 0, failed: 0 };
  const { quotes, failed } = await fetchDividendMarketQuotes(codes);
  const failedSet = new Set(failed);
  const failedAt = Date.now();

  let updated = 0;
  let stateChangedCount = 0;
  await db.transaction('rw', db.planItems, async () => {
    const currentItems = await db.planItems.toArray();
    for (const item of currentItems) {
      let itemChanged = false;
      let quoteSucceededAndChanged = false;
      let nextLadder = item.ladderConfig;
      const ladderSym = nextLadder?.symbol?.trim();
      // A yield ladder prices by dividend yield; a market quote must not replace it.
      if (nextLadder && nextLadder.kind !== 'yield' && ladderSym && /^\d{6}$/.test(ladderSym)) {
        if (quotes.has(ladderSym)) {
          const q = quotes.get(ladderSym)!;
          const price = Math.round((q.priceMicros / 1_000_000) * 10000) / 10000;
          if (price > 0 && (nextLadder.currentQuote !== price || nextLadder.quoteDate !== q.date || nextLadder.quoteFailedAt !== undefined)) {
            const { quoteFailedAt: _cleared, ...cleanLadder } = nextLadder;
            void _cleared;
            nextLadder = { ...cleanLadder, currentQuote: price, quoteDate: q.date };
            itemChanged = true;
            quoteSucceededAndChanged = true;
          }
        } else if (failedSet.has(ladderSym) && nextLadder.quoteFailedAt === undefined) {
          nextLadder = { ...nextLadder, quoteFailedAt: failedAt };
          itemChanged = true;
        }
      }
      let nextCards = item.stockCards;
      if (nextCards && nextCards.length > 0) {
        nextCards = nextCards.map(card => {
          const sym = card.symbol?.trim();
          if (!sym || !quotes.has(sym)) return card;
          const q = quotes.get(sym)!;
          const price = Math.round((q.priceMicros / 1_000_000) * 10000) / 10000;
          if (price > 0 && card.currentPrice !== price) {
            itemChanged = true;
            quoteSucceededAndChanged = true;
            return { ...card, currentPrice: price };
          }
          return card;
        });
      }
      if (itemChanged) {
        stateChangedCount += 1;
        if (quoteSucceededAndChanged) updated += 1;
        await db.planItems.update(item.id, {
          ...(nextLadder ? { ladderConfig: nextLadder } : {}),
          ...(nextCards ? { stockCards: nextCards } : {}),
        });
      }
    }
  });
  if (stateChangedCount > 0) requestPortableSnapshot('plan-quotes-refreshed');
  return { updated, failed: failed.length };
}
