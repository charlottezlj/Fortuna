import {
  addRational, buildPresetLadderConfig, decimalToRational, exactDecimalProduct, exactDecimalSum,
  majorToMinor, mulRational, normalizeRational, resolveActiveLadderTier, roundRationalToMinor,
  targetAmountMinorFromPercent, type PlanLadderConfig, type PlanRational,
} from './allocationPlan.ts';
import { dividendFundAllocation, type DividendFundPlan } from './dividendFundPlan.ts';
import { resolveFundYieldSnapshot } from './dividendFundYield.ts';
import { isExchangeTradedFundCode } from './dividendQuote.ts';
import { dividendQuoteUsability } from './dividendQuoteUsability.ts';
import { dateInChina, mainlandCode, type DividendStock } from './dividendWorkbench.ts';
import type { HoldingMode } from './productPortfolio.ts';
import type { DividendFundYieldCacheSnapshot } from '../services/dividendFundYieldService.ts';
import type { ClassicGridTierRow } from './dividendClassicStrategy.ts';
import type { DividendStockBoardRow } from '../services/dividendPlanBoardService.ts';

const DIVIDEND_FUND_ACCOUNT_CATEGORIES = new Set(['场外基金', '股票/ETF', '股票']);
const OTC_FUND_NAME_HINT_RE = /(?:基金|ETF|LOF|FOF|REIT|联接|混合|指数|债|货币|[A-EH]类)/i;

export function isEligibleDividendFundAccountCategory(category: string): boolean {
  return DIVIDEND_FUND_ACCOUNT_CATEGORIES.has(category);
}

/** Extracts a 6-digit mainland fund code from raw or exchange/OTC-tagged symbols (e.g. SH512890, 512890.SH, 007467.OF). */
export function normalizeDividendFundCode(symbol?: string): string | null {
  if (!symbol) return null;
  const raw = symbol.trim().toUpperCase();
  const ofMatch = raw.match(/^(?:OF[.:]?)(\d{6})$|^(\d{6})\.OF$/);
  if (ofMatch) return ofMatch[1] ?? ofMatch[2] ?? null;
  const exchMatch = raw.match(/^(?:(SH|SZ)[.:]?)(\d{6})$|^(\d{6})\.(SH|SZ)$/);
  if (exchMatch) {
    const exch = exchMatch[1] ?? exchMatch[4];
    const code = exchMatch[2] ?? exchMatch[3];
    if (!code || !isExchangeTradedFundCode(code)) return null;
    if (exch === 'SH' && !code.startsWith('5')) return null;
    if (exch === 'SZ' && !code.startsWith('1')) return null;
    return code;
  }
  return /^\d{6}$/.test(raw) ? raw : null;
}

/**
 * Classifies a CNY holding or account as a mainland dividend fund code, distinguishing
 * exchange-traded funds (15/16/18/5x) from OTC funds and preventing plain or exchange-tagged
 * A-share stock holdings (e.g. 000001.SZ / 000001 平安银行) from colliding with OTC fund codes.
 */
export function classifyDividendFundResource(candidate: {
  accountCategory: string;
  accountCurrency: string;
  accountPortfolio: boolean;
  symbol?: string;
  name?: string;
  market?: string;
  instrumentType?: string;
  holdingMode?: HoldingMode;
  securityFeeKind?: 'stock' | 'etf';
  configuredFundNamesByCode?: ReadonlyMap<string, string>;
  configuredStockNamesByCode?: ReadonlyMap<string, string>;
}): string | null {
  if (candidate.accountCurrency !== 'CNY' || candidate.instrumentType) return null;
  if (!isEligibleDividendFundAccountCategory(candidate.accountCategory)) return null;
  if (/美|港|US|HK/i.test(candidate.market ?? '')) return null;
  const raw = candidate.symbol?.trim().toUpperCase();
  if (!raw) return null;
  if (/^(?:OF[.:]?\d{6}|\d{6}\.OF)$/.test(raw)) {
    return normalizeDividendFundCode(raw);
  }
  const code = normalizeDividendFundCode(raw);
  if (!code) return null;
  if (isExchangeTradedFundCode(code)) return code;
  if (candidate.accountCategory === '场外基金') return code;
  if (candidate.holdingMode === 'balance') return code;
  if (candidate.securityFeeKind === 'etf') return code;
  if (candidate.securityFeeKind === 'stock') return null;
  const trimmedName = candidate.name?.trim() ?? '';
  const configuredName = candidate.configuredFundNamesByCode?.get(code)?.trim();
  if (configuredName && trimmedName && trimmedName === configuredName) return code;
  const configuredStockName = candidate.configuredStockNamesByCode?.get(code)?.trim();
  if (configuredStockName && trimmedName && trimmedName.startsWith(configuredStockName)) return null;
  if (trimmedName && OTC_FUND_NAME_HINT_RE.test(trimmedName)) return code;
  return null;
}

export interface DividendSleeveOwner {
  itemId: string;
  targetId: string;
}

export interface DividendAutoMatchCandidate {
  refKey: string;
  kind: 'holding' | 'account';
  accountCategory: string;
  accountCurrency: string;
  accountPortfolio: boolean;
  symbol?: string;
  name?: string;
  market?: string;
  instrumentType?: string;
  holdingMode?: HoldingMode;
  securityFeeKind?: 'stock' | 'etf';
}

export interface DividendAutoMatch {
  itemId: string;
  targetId: string;
  role: 'dividend_fund' | 'dividend_stock';
  code: string;
}

export function collectConfiguredDividendCodes(
  fundPlan: DividendFundPlan | undefined,
  stocks: readonly (Pick<DividendStock, 'code' | 'shareMode'> & { name?: string })[],
): {
  fundCodes: Set<string>;
  fundNamesByCode: Map<string, string>;
  stockCodes: Set<string>;
  stockNamesByCode: Map<string, string>;
} {
  const fundCodes = new Set<string>();
  const fundNamesByCode = new Map<string, string>();
  for (const fund of fundPlan?.funds ?? []) {
    const code = normalizeDividendFundCode(fund.code);
    if (code) {
      fundCodes.add(code);
      fundNamesByCode.set(code, fund.name);
    }
  }
  const stockCodes = new Set<string>();
  const stockNamesByCode = new Map<string, string>();
  for (const stock of stocks) {
    const code = mainlandCode(stock.code);
    if (!code) continue;
    if (stock.name?.trim()) stockNamesByCode.set(code, stock.name.trim());
    if (stock.shareMode === 'manual') continue;
    stockCodes.add(code);
  }
  return { fundCodes, fundNamesByCode, stockCodes, stockNamesByCode };
}

/**
 * Matches an active CNY security resource to a configured dividend stock or dividend fund sleeve.
 * Stock matching mirrors linkedDividendPositions (portfolio unit holdings in 股票/ETF or 股票 with shareMode !== 'manual')
 * so board share counts and target current values always inspect the same positions.
 */
export function matchDividendSleeveResource(
  candidate: DividendAutoMatchCandidate,
  options: {
    fundOwner?: DividendSleeveOwner;
    stockOwner?: DividendSleeveOwner;
    fundCodes: ReadonlySet<string>;
    fundNamesByCode?: ReadonlyMap<string, string>;
    stockCodes: ReadonlySet<string>;
    stockNamesByCode?: ReadonlyMap<string, string>;
  },
): DividendAutoMatch | null {
  if (candidate.accountCurrency !== 'CNY' || candidate.instrumentType) return null;
  if (/美|港|US|HK/i.test(candidate.market ?? '')) return null;

  const fundCode = (
    isEligibleDividendFundAccountCategory(candidate.accountCategory)
    && (candidate.kind === 'holding' || !candidate.accountPortfolio)
  )
    ? classifyDividendFundResource({
        ...candidate,
        configuredFundNamesByCode: options.fundNamesByCode,
        configuredStockNamesByCode: options.stockNamesByCode,
      })
    : null;
  if (fundCode) {
    if (options.fundOwner && options.fundCodes.has(fundCode)) {
      return {
        itemId: options.fundOwner.itemId,
        targetId: options.fundOwner.targetId,
        role: 'dividend_fund',
        code: fundCode,
      };
    }
    return null;
  }

  if (
    candidate.kind === 'holding'
    && candidate.accountPortfolio
    && (candidate.accountCategory === '股票/ETF' || candidate.accountCategory === '股票')
    && candidate.holdingMode === 'unit'
  ) {
    const stockCode = mainlandCode(candidate.symbol ?? '');
    if (options.stockOwner && stockCode && options.stockCodes.has(stockCode)) {
      return {
        itemId: options.stockOwner.itemId,
        targetId: options.stockOwner.targetId,
        role: 'dividend_stock',
        code: stockCode,
      };
    }
  }

  return null;
}

/** Snap IEEE-754 share split artifacts (e.g. 399.99999999999994 -> 400) while preserving fractional shares. */
export function normalizeAttributedShares(shares: number): number {
  if (!Number.isFinite(shares) || shares <= 0) return 0;
  const roundedInt = Math.round(shares);
  if (Math.abs(shares - roundedInt) <= 1e-6) return roundedInt;
  return Number(shares.toFixed(8));
}

/** Distribute rounded minor units across reconciled stocks so their sum equals majorToMinor(totalMajor). */
export function reconcileRoundedMinors(rawMajorByCode: ReadonlyMap<string, number>): Map<string, number> {
  const entries: { code: string; floored: number; frac: number }[] = [];
  const majors: number[] = [];
  let sumFloored = 0;
  for (const [code, value] of rawMajorByCode) {
    const safe = Number.isFinite(value) && value > 0 ? value : 0;
    majors.push(safe);
    const rawMinor = exactDecimalProduct(safe, 100);
    const floored = Math.floor(rawMinor);
    sumFloored += floored;
    entries.push({ code, floored, frac: rawMinor - floored });
  }
  const targetTotalMinor = majorToMinor(exactDecimalSum(majors));
  let remainder = targetTotalMinor - sumFloored;
  entries.sort((a, b) => b.frac - a.frac || a.code.localeCompare(b.code));
  const out = new Map<string, number>();
  for (const entry of entries) {
    const bump = remainder > 0 && entry.frac > 0 ? 1 : 0;
    if (bump) remainder -= 1;
    out.set(entry.code, entry.floored + bump);
  }
  if (remainder !== 0 && entries.length > 0) {
    const targetCode = remainder > 0 ? entries[0].code : entries[entries.length - 1].code;
    out.set(targetCode, Math.max(0, (out.get(targetCode) ?? 0) + remainder));
  }
  return out;
}

export interface GridSubtotal {
  targetMinor: number;
  pending: boolean;
  actualMissing?: boolean;
}

export function sumGridTargets(amounts: (number | null)[], actualMissing = false): GridSubtotal {
  return {
    targetMinor: amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0),
    pending: amounts.includes(null),
    ...(actualMissing ? { actualMissing: true } : {}),
  };
}

/** The plan card and its total use the same allocations, yields and active rows. */
export function buildFundGrids(
  plan: DividendFundPlan,
  budgetMinor: number,
  ladder: PlanLadderConfig | undefined,
  cache: DividendFundYieldCacheSnapshot,
  holdings: Record<string, { lastPrice: number; primaryValue: number; actualMissing?: boolean }>,
  options?: { asOf?: string; now?: number },
) {
  const asOf = options?.asOf ?? dateInChina();
  const now = options?.now ?? Date.now();
  const sectorLadder = ladder?.kind === 'yield' && ladder.rows.length
    ? ladder : buildPresetLadderConfig('dividend_yield');
  const sortedRows = [...sectorLadder.rows].sort(
    (a, b) => b.triggerValue - a.triggerValue || b.positionPercent - a.positionPercent,
  );
  const { amounts } = dividendFundAllocation({ ...plan, budgetMinor });
  return plan.funds.map(fund => {
    const rawFundCode = fund.code?.trim().toUpperCase();
    const fundCode = normalizeDividendFundCode(rawFundCode) ?? rawFundCode;
    const holding = (fundCode ? holdings[fundCode] : undefined)
      ?? (rawFundCode ? holdings[rawFundCode] : undefined);
    const cacheEntry = (rawFundCode ? cache.byFundCode[rawFundCode] : undefined)
      ?? (fundCode ? cache.byFundCode[fundCode] : undefined);
    const isEtf = isExchangeTradedFundCode(fundCode);
    const hasQuoteAttempt = fund.quote !== undefined || fund.quoteFailedAt !== undefined;
    const quoteCurrent = isEtf && fund.quote !== undefined
      ? dividendQuoteUsability({ quote: fund.quote, failedAt: fund.quoteFailedAt, asOf, now }).status === 'current'
      : false;
    const quoteFailedOrStale = isEtf && hasQuoteAttempt && !quoteCurrent;
    const effectiveFund = isEtf && !quoteCurrent && fund.quote !== undefined
      ? { ...fund, quote: undefined }
      : fund;
    const holdingPriceMicros = !quoteFailedOrStale && holding?.lastPrice
      ? Math.round(holding.lastPrice * 1_000_000)
      : undefined;
    const rawResolvedYield = resolveFundYieldSnapshot(
      effectiveFund, cacheEntry, cache.byIndexCode,
      holdingPriceMicros,
    );
    const gridDependsOnQuote = Boolean(rawResolvedYield.anchorPriceMicros);
    const resolvedIdxCode = rawResolvedYield.indexCode?.toUpperCase();
    const indexEntry = resolvedIdxCode ? cache.byIndexCode[resolvedIdxCode] : undefined;
    const csindexRefreshFailed = Boolean(
      (cacheEntry?.indexYieldFailedAt !== undefined || indexEntry?.indexYieldFailedAt !== undefined)
      && (rawResolvedYield.indexYield?.sourceKind === 'csindex' || !rawResolvedYield.indexYield),
    );
    const navUsedAsCurrentPrice = !quoteCurrent && cacheEntry?.navMicros !== undefined;
    const navUsedAsAnchorPrice = rawResolvedYield.indexYield?.sourceKind === 'csindex' && !fund.reference?.priceMicros;
    const navRefreshFailed = Boolean(
      cacheEntry?.navFailedAt !== undefined
      && gridDependsOnQuote
      && (!isEtf || navUsedAsCurrentPrice || navUsedAsAnchorPrice),
    );
    const priceBlocked = (quoteFailedOrStale && gridDependsOnQuote) || navRefreshFailed;
    const quoteBlocked = priceBlocked || csindexRefreshFailed;
    const resolvedYield = priceBlocked
      ? { ...rawResolvedYield, priceMicros: undefined, liveEstimatedYieldBps: undefined, payoutYieldBps: undefined }
      : rawResolvedYield;
    const liveYieldPct = quoteBlocked
      ? 0
      : (resolvedYield.liveEstimatedYieldBps ?? resolvedYield.indexYield?.yieldBps ?? 0) / 100;
    // Passing undefined would silently fall back to the parent's unrelated quote.
    const resolved = quoteBlocked
      ? null
      : resolveActiveLadderTier(sectorLadder, liveYieldPct);
    const quotaMinor = amounts.get(fund.id) ?? 0;
    const hasHeldOrPendingActual = (holding?.primaryValue ?? 0) > 0 || Boolean(holding?.actualMissing);
    const targetMinor = resolved
      ? targetAmountMinorFromPercent(quotaMinor / 100, resolved.activeRow.positionPercent)
      : (quotaMinor > 0 || hasHeldOrPendingActual) ? null : 0;
    return {
      fund, fundCode, resolvedYield, liveYieldPct, resolved, sortedRows, quotaMinor, targetMinor,
      fundActual: holding?.primaryValue ?? 0,
      actualMissing: Boolean(holding?.actualMissing),
    };
  });
}

export type DividendFundGrid = ReturnType<typeof buildFundGrids>[number];

export function stockBuyTargetMinor(budgetMinor: number, row: ClassicGridTierRow): number {
  return targetAmountMinorFromPercent(budgetMinor / 100, row.cumulativePortionBps / 100);
}

export function visibleStockGrid({ plan, shareAttributionPending }: DividendStockBoardRow): boolean {
  return plan.group !== 'hidden' || plan.shares > 0 || Boolean(shareAttributionPending);
}

/** Distribute rounded minor units across rational primary-currency targets so their sum equals roundRationalToMinor(total). */
export function reconcileRationalMinors(rationalsByCode: ReadonlyMap<string, PlanRational>): Map<string, number> {
  const entries: { code: string; floored: number; remNum: bigint; remDen: bigint }[] = [];
  let total: PlanRational = { num: 0n, den: 1n };
  let sumFloored = 0;
  for (const [code, rat] of rationalsByCode) {
    const safe = rat.num > 0n && rat.den > 0n ? rat : { num: 0n, den: 1n };
    total = addRational(total, safe);
    const minorNum = safe.num * 100n;
    const flooredBig = minorNum / safe.den;
    const floored = Number(flooredBig);
    sumFloored += floored;
    entries.push({ code, floored, remNum: minorNum % safe.den, remDen: safe.den });
  }
  const targetTotalMinor = roundRationalToMinor(total);
  let remainder = targetTotalMinor - sumFloored;
  entries.sort((a, b) => {
    const diff = b.remNum * a.remDen - a.remNum * b.remDen;
    if (diff !== 0n) return diff > 0n ? 1 : -1;
    return a.code.localeCompare(b.code);
  });
  const out = new Map<string, number>();
  for (const entry of entries) {
    const bump = remainder > 0 && entry.remNum > 0n ? 1 : 0;
    if (bump) remainder -= 1;
    out.set(entry.code, entry.floored + bump);
  }
  if (remainder !== 0 && entries.length > 0) {
    const targetCode = remainder > 0 ? entries[0].code : entries[entries.length - 1].code;
    out.set(targetCode, Math.max(0, (out.get(targetCode) ?? 0) + remainder));
  }
  return out;
}

/** Compute exact rational primary-currency target from source-currency (CNY) holding value
 * and share ratio BEFORE FX conversion, preventing intermediate float truncation on partial sales. */
export function stockGridTargetRational(
  { plan, facts }: Pick<DividendStockBoardRow, 'plan' | 'facts'>,
  cnyToPrimary: PlanRational | undefined,
  rawActualCny?: number | null,
  attributedSharesRational?: PlanRational,
): PlanRational | null {
  if (rawActualCny === null) return null;
  if (!plan.budgetMinor && !plan.shares) return { num: 0n, den: 1n };
  if (!facts.quoteCurrent || facts.status === 'no_base' || facts.status === 'reference_only' || plan.marketDeviation) return null;
  if (!cnyToPrimary || cnyToPrimary.num <= 0n || cnyToPrimary.den <= 0n) return null;

  let cnyTarget: PlanRational;
  if (facts.touchedBuyLevel && facts.status !== 'sell' && !plan.buyPaused && plan.budgetMinor) {
    if (rawActualCny !== undefined && facts.status !== 'buy') {
      cnyTarget = decimalToRational(rawActualCny);
    } else {
      const row = plan.buyRows[facts.touchedBuyLevel - 1];
      const tierTargetCnyMinor = stockBuyTargetMinor(plan.budgetMinor, row);
      if (rawActualCny !== undefined && plan.shares > 0) {
        if (!plan.quotePriceMinor) return null;
        const liveHeldCnyMinor = Math.round(plan.shares * plan.quotePriceMinor);
        const additionalBuyCnyMinor = Math.max(0, tierTargetCnyMinor - liveHeldCnyMinor);
        cnyTarget = addRational(
          decimalToRational(rawActualCny),
          normalizeRational(BigInt(additionalBuyCnyMinor), 100n),
        );
      } else {
        cnyTarget = normalizeRational(BigInt(tierTargetCnyMinor), 100n);
      }
    }
  } else {
    const soldShares = facts.status === 'sell' ? facts.shares : 0;
    const totalRat = attributedSharesRational && attributedSharesRational.num > 0n && attributedSharesRational.den > 0n
      ? attributedSharesRational
      : decimalToRational(plan.shares);
    const soldRat = decimalToRational(soldShares);
    const remRat = addRational(totalRat, { num: -soldRat.num, den: soldRat.den });
    if (remRat.num <= 0n) return { num: 0n, den: 1n };
    if (rawActualCny !== undefined && totalRat.num > 0n) {
      if (soldRat.num === 0n) {
        cnyTarget = decimalToRational(rawActualCny);
      } else {
        const shareRatio = normalizeRational(remRat.num * totalRat.den, remRat.den * totalRat.num);
        cnyTarget = mulRational(decimalToRational(rawActualCny), shareRatio);
      }
    } else {
      if (!plan.quotePriceMinor) return null;
      const remainingShares = plan.shares - soldShares;
      if (remainingShares <= 0) return { num: 0n, den: 1n };
      cnyTarget = normalizeRational(BigInt(Math.round(remainingShares * plan.quotePriceMinor)), 100n);
    }
  }
  return mulRational(cnyTarget, cnyToPrimary);
}

/** Buy rows already represent cumulative CNY targets. Sell rows show shares to remove.
 * Pass reconciledActualMinor in primary minor units (or null when unpriced) so remaining-share
 * and partial-buy targets reconcile on the exact same valuation basis as actual holdings,
 * converting CNY monetary grid deltas to primary currency at most once. */
export function stockGridTargetMinor(
  row: Pick<DividendStockBoardRow, 'plan' | 'facts'>,
  cnyRate: number | undefined,
  reconciledActualMinor?: number | null,
): number | null {
  if (reconciledActualMinor === null) return null;
  if (!row.plan.budgetMinor && !row.plan.shares) return 0;
  const rateRat = cnyRate !== undefined && cnyRate > 0 ? decimalToRational(cnyRate) : undefined;
  // When reconciledActualMinor is passed in primary minor units (cnyRate === 1 in unit tests, or pre-converted),
  // convert it back to source CNY rational if rateRat is known so share-ratio scaling runs in exact rational form.
  const rawActualCny = reconciledActualMinor === undefined
    ? undefined
    : cnyRate === 1
      ? reconciledActualMinor / 100
      : rateRat && rateRat.num > 0n
        ? Number(reconciledActualMinor) / (100 * cnyRate!)
        : undefined;
  const rat = stockGridTargetRational(row, rateRat, rawActualCny);
  return rat === null ? null : roundRationalToMinor(rat);
}
