import { isDividendManualInputsMap, type DividendManualInputs } from './lib/dividendManualInputs.ts';
import { isPriceMonitor, type PriceMonitor } from './lib/priceMonitor';
import { isDividendStock, type DividendStock } from './lib/dividendWorkbench';
import { isDividendSelectionPrinciples, type DividendSelectionPrinciples } from './lib/dividendResearch';
import { isDividendPricingMethod, type DividendPricingMethod } from './lib/dividendPricing';
import { isDividendFundPlan, type DividendFundPlan, type DividendStrategy } from './lib/dividendFundPlan';
import Dexie, { type Table } from 'dexie';
import { getHoldingMode, type HoldingMode } from './lib/productPortfolio';
import type {
  PlanLadderConfig,
  PlanManagementMode,
  PlanStockCard,
} from './lib/allocationPlan';
import { getHoldingContractMultiplier, type UsOptionRight } from './lib/usOption';
import { CURRENT_AUTOMATIC_SNAPSHOT_SCHEMA_VERSION } from './lib/snapshotSchema';
import type { ExcelBackupFailure } from './lib/excelBackup';
import { isValidHoldingTxnTime } from './lib/holdingTxnTime';
import { normalizeLocalTime } from './lib/localDate';
import {
  calculateAutoTxnFee,
  calculateHoldingTxnFee,
  DEFAULT_COMMISSION_RATE_PERCENT,
  DEFAULT_STAMP_DUTY_RATE_PERCENT,
  isValidCommissionRatePercent,
  isValidMinCommission,
  resolveHoldingFeeTerms,
  type SecurityFeeKind,
} from './lib/holdingPosition';

export { CURRENT_AUTOMATIC_SNAPSHOT_SCHEMA_VERSION } from './lib/snapshotSchema';
export { COLOR_THEMES, getTheme, type ColorTheme } from './lib/colorThemes';
export { DEFAULT_COMMISSION_RATE_PERCENT } from './lib/holdingPosition';

export interface Account {
  id: string;
  name: string;
  category: string;
  type: 'asset' | 'liability';
  currency: string;
  icon?: string;
  createdAt: number;
  sortOrder: number;
  metalType?: string;      // XAU, XAG, XPT, XPD — only for 贵金属
  unit?: 'currency' | 'gram'; // gram for precious metals
  institution?: string;
  productData?: Record<string, string>;
  portfolio?: boolean;     // platform-managed equity account: holdings live in `holdings`/`holdingTxns`
  cashBalance?: number;    // portfolio accounts: idle cash on the platform (account currency)
  cashCalculationMode?: 'manual' | 'initial-minus-holdings';
  cashInitialAmountMinor?: number; // reverse cash calculation anchor, in account-currency minor units
  archivedAt?: number;     // archived accounts are hidden from active totals but keep all history
  includeInTotals?: boolean; // false = keep tracking, but exclude from asset/liability/net-worth totals
  hidden?: boolean;        // presentation-only: hidden from regular overviews/charts until restored in Settings
}

export interface AccountRecord {
  id: string;
  accountId: string;
  date: string;
  amount: number;          // grams if unit=gram (remaining holding after this txn), else currency amount
  note?: string;
  createdAt: number;
  // --- Precious-metal transactional fields ---
  kind?: 'buy' | 'sell';   // metals: a buy(+) or sell(-) transaction
  deltaGrams?: number;     // metals: grams traded in this txn (always a positive magnitude)
  pricePerGram?: number;   // metals: cost price (buy) or sale price (sell) per gram, in account currency
  deltaAmount?: number;    // debt/principal ledgers: amount added or repaid in this record
  balanceAdjustment?: boolean; // debt/principal ledgers: direct balance snapshot, excluded from principal-flow totals
}

export interface ExchangeRate {
  id: string; base: string; quote: string; rate: number; date: string; updatedAt: number;
}

export interface CustomField {
  key: string;
  label: string;
  placeholder?: string;
  options?: string[];
}

export interface CategoryDef {
  name: string; type: 'asset' | 'liability'; icon: string;
  fields?: CustomField[];
}

export interface ProductEntry {
  id: string;
  sectionId: string;   // 'bank_deposit' | 'financial_product' | 'fund_exchange' | 'fund_otc' | 'us_stock' | 'gold' | 'insurance' | 'debt' | 'cashflow'
  data: Record<string, string>;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface PlanResourceAllocation {
  refKey: string;          // 'h:<holdingId>' | 'c:<accountId>' | 'a:<accountId>'
  amountMinor?: number;    // source-currency amount × 100; omitted = use remaining value
}

// A bucket of the user's target asset allocation. Each entry of `categories` is a scope:
// a whole category ('银行存款'), a market slice ('股票/ETF@us'), one account ('acct:<id>'),
// one holding ('hold:<id>') or one portfolio cash pool ('cash:<accountId>').
export interface PlanItem {
  id: string;
  name: string;
  targetPercent: number;   // 0–100
  plannedPurchases?: string; // user's purchase intentions, independent of existing holdings
  categories: string[];    // scopes covered by this bucket
  allocations?: PlanResourceAllocation[]; // explicit shares for exact holding/cash/account scopes
  planMode?: PlanManagementMode; // 'simple' | 'ladder' | 'dividend' | 'stocks'
  ladderConfig?: PlanLadderConfig;
  stockCards?: PlanStockCard[];
  sortOrder: number;
  createdAt: number;
}

// A second-level allocation subcategory inside a PlanItem. Products are third-level
// links whose current values roll up into this target; they never replace its label.
export type PlanTargetRole = 'dividend_fund' | 'dividend_stock';
export interface PlanTarget {
  id: string;
  planItemId: string;
  label: string;           // subcategory name, independent from linked product names
  role?: PlanTargetRole;   // optional link to a dividend sleeve (fund plan / stock workbench)
  refKeys?: string[];      // linked resources: holding 'h:', cash 'c:' or account 'a:'
  allocations?: PlanResourceAllocation[]; // amount assigned from each linked resource
  refKey?: string;         // legacy single-product link; normalized into refKeys on read
  targetPercent?: number;  // 0–100, share of the plan base (optional only for legacy records)
  targetAmount?: number;   // legacy fixed amount; read only to migrate older on-device records
  currency?: string;       // legacy fixed-amount currency; new derived amounts use the primary currency
  sortOrder: number;
  createdAt: number;
}

// One security held inside a portfolio (platform-managed) account.
export interface Holding {
  id: string;
  accountId: string;
  name: string;
  symbol?: string;         // ticker / fund code
  market?: string;         // A股 / 美股 / 港股 ...
  instrumentType?: 'us_option'; // undefined = regular security / legacy holding
  optionUnderlying?: string;
  optionExpiration?: string; // YYYY-MM-DD
  optionRight?: UsOptionRight;
  optionStrikeMilli?: number; // strike × 1000 (OSI precision)
  contractMultiplier?: number; // normally 100 for US equity options
  mode?: HoldingMode;      // unit = quantity × price, balance = current balance tracked by amount deltas
  securityFeeKind?: SecurityFeeKind; // optional override: 'stock' or 'etf' (undefined = auto-detect)
  commissionRatePercent?: number; // optional per-holding commission rate override (%)
  stampDutyRatePercent?: number; // optional stamp duty on sells (%); omitted = none (ETFs, funds)
  productData?: Record<string, string>; // per-product metadata, e.g. deposit rate and maturity
  lastPrice: number;       // latest quote, manually maintained (account currency)
  priceDate?: string;
  sortOrder: number;
  createdAt: number;
}

export interface HoldingTxn {
  id: string;
  accountId: string;
  holdingId: string;
  date: string;
  kind: 'buy' | 'sell';
  shares: number;          // positive magnitude
  price: number;           // per share, account currency
  fee?: number;            // fee charged on this fill, in account currency; stored when the fill is recorded
  feeSource?: 'auto' | 'manual'; // auto = priced from the fee terms at the time; manual = typed by the user
  balanceSnapshot?: number; // balance-mode holdings: direct balance anchor, excluded from principal-flow totals
  quantitySnapshot?: number; // unit holdings: direct quantity anchor, never a synthetic buy/sell
  costPriceSnapshot?: number; // optional average buy cost per share at the quantity anchor
  marketPriceSnapshot?: number; // optional market price per share at the quantity anchor, used to value history
  executionTime?: string; // optional local wall-clock execution time 'HH:MM:SS' for same-day ordering
  brokerRef?: string; // optional broker fill/reference ID, scoped to this holding for import deduplication
  note?: string;
  createdAt: number;
}

export interface Settings {
  id: string;
  primaryCurrency: string;
  categories: CategoryDef[];
  currencies: string[];
  colorTheme: string;        // theme id
  pnlColorScheme?: 'green-up' | 'red-up'; // gain/loss colours, independent of the account palette
  amountVisible: boolean;    // false = masked by default
  showArchivedAccounts?: boolean; // whether archived accounts are expanded on the asset overview
  chartNavAccountIds?: string[]; // explicit opt-in for named portfolio-account NAV statistics
  themeMode?: 'light' | 'dark' | 'auto';
  fontSize?: 'small' | 'normal' | 'large';
  language?: 'auto' | 'zh' | 'en';
  goldPriceSource?: GoldPriceSource;  // which gold price convention to value precious metals with
  defaultCommissionRatePercent?: number; // default stock trading commission rate (%) e.g. 0.01 = 0.01% (万1)
  defaultEtfCommissionRatePercent?: number; // default ETF trading commission rate (%); undefined = fall back to stock rate
  minCommission?: number;             // smallest stock commission per fill in account currency; 0 = no minimum
  etfMinCommission?: number;          // smallest ETF commission per fill in account currency; undefined = fall back to stock minimum
  defaultStampDutyRatePercent?: number; // rate offered when stamp duty is switched on for a holding (%)
  txnFeesMaterialized?: boolean;      // every fill written before stored fees has had its fee stored
  metalTxnMigrated?: boolean;         // legacy metal snapshot records converted to buy/sell deltas
  dividendBudgetMinor?: number; // CNY cents
  dividendWorkbenchInitialized?: boolean;
  dividendHomeCollapsedCodes?: string[];
  dividendStrategy?: DividendStrategy;
  dividendFundPlan?: DividendFundPlan;
  dividendSelectionPrinciples?: DividendSelectionPrinciples;
  dividendPricingMethod?: DividendPricingMethod;
  dividendManualInputs?: Record<string, DividendManualInputs>;
  planTargetTotal?: number;           // optional target total assets for the allocation plan (primary currency)
  onboardingVersion?: number;         // 0 = show first-install guide; current version = completed/skipped
  snapshotFocusAccountIds?: string[]; // optional focus labels in the portable automatic snapshot
  automaticSnapshotSchemaVersion?: number; // last portable snapshot schema successfully handled on this install
}

// Keep reading the former private-build field without exposing it in the public schema.
export const LEGACY_SNAPSHOT_FOCUS_KEY = ['imper', 'iumSyncAccountIds'].join('');

export function getLegacySnapshotFocusIds(value: object): string[] | undefined {
  const candidate = (value as Record<string, unknown>)[LEGACY_SNAPSHOT_FOCUS_KEY];
  return Array.isArray(candidate) && candidate.every(item => typeof item === 'string')
    ? candidate as string[]
    : undefined;
}

export const CURRENT_ONBOARDING_VERSION = 1;

// Both persisted modes use global spot. 'domestic' keeps the legacy CNY-per-gram
// conversion path for compatibility; it is not a Shanghai Gold Exchange quote.
export type GoldPriceSource = 'international' | 'domestic';

// ---- Precious Metals ----
export const METAL_TYPES = [
  { code: 'XAU', name: '黄金', icon: '🥇' },
  { code: 'XAG', name: '白银', icon: '🥈' },
  { code: 'XPT', name: '铂金', icon: '⬜' },
  { code: 'XPD', name: '钯金', icon: '🔘' },
];
export const TROY_OZ_TO_GRAM = 31.1035;

// ---- Default Data ----
export const DEFAULT_CATEGORIES: CategoryDef[] = [
  { name: '银行存款', type: 'asset', icon: '🏦' },
  { name: '现金', type: 'asset', icon: '💵' },
  { name: '股票/ETF', type: 'asset', icon: '📈' },
  { name: '场外基金', type: 'asset', icon: '📊' },
  { name: '债券', type: 'asset', icon: '📃' },
  { name: '理财产品', type: 'asset', icon: '💹' },
  { name: '贵金属', type: 'asset', icon: '🥇' },
  { name: '债权', type: 'asset', icon: '📜' },
  { name: '房产', type: 'asset', icon: '🏠' },
  { name: '数字货币', type: 'asset', icon: '₿' },
  { name: '其他资产', type: 'asset', icon: '💎' },
  { name: '信用卡', type: 'liability', icon: '💳' },
  { name: '房贷', type: 'liability', icon: '🏗️' },
  { name: '车贷', type: 'liability', icon: '🚗' },
  { name: '消费贷', type: 'liability', icon: '📋' },
  { name: '其他负债', type: 'liability', icon: '⚠️' },
];

export const DEFAULT_CURRENCIES = ['CNY', 'USD', 'EUR', 'GBP', 'JPY', 'HKD', 'SGD', 'AUD', 'CAD', 'CHF'];

const LOCALE_CURRENCY: Record<string, string> = {
  AT: 'EUR', AU: 'AUD', BE: 'EUR', BR: 'BRL', CA: 'CAD', CH: 'CHF', CN: 'CNY',
  CY: 'EUR', CZ: 'CZK', DE: 'EUR', DK: 'DKK', EE: 'EUR', ES: 'EUR', FI: 'EUR',
  FR: 'EUR', GB: 'GBP', GR: 'EUR', HK: 'HKD', HR: 'EUR', HU: 'HUF', ID: 'IDR',
  IE: 'EUR', IL: 'ILS', IN: 'INR', IT: 'EUR', JP: 'JPY', KR: 'KRW', LT: 'EUR',
  LU: 'EUR', LV: 'EUR', MT: 'EUR', MX: 'MXN', MY: 'MYR', NL: 'EUR', NO: 'NOK',
  NZ: 'NZD', PH: 'PHP', PL: 'PLN', PT: 'EUR', RU: 'RUB', SE: 'SEK', SG: 'SGD',
  SI: 'EUR', SK: 'EUR', TH: 'THB', TR: 'TRY', TW: 'TWD', US: 'USD', ZA: 'ZAR',
};

function getDefaultCurrency(): string {
  if (typeof navigator === 'undefined') return 'CNY';
  const locale = navigator.language || '';
  const region = locale.match(/[-_]([A-Za-z]{2})$/)?.[1]?.toUpperCase();
  if (region && LOCALE_CURRENCY[region]) return LOCALE_CURRENCY[region];
  if (locale.toLowerCase().startsWith('zh')) return 'CNY';
  return 'USD';
}

export const CURRENCY_NAMES: Record<string, string> = {
  CNY: '人民币', USD: '美元', EUR: '欧元', GBP: '英镑', JPY: '日元',
  HKD: '港币', SGD: '新加坡元', AUD: '澳元', CAD: '加拿大元', CHF: '瑞士法郎',
  KRW: '韩元', TWD: '新台币', THB: '泰铢', MYR: '马来西亚林吉特', INR: '印度卢比',
  NZD: '新西兰元', SEK: '瑞典克朗', NOK: '挪威克朗', DKK: '丹麦克朗', RUB: '俄罗斯卢布',
  BRL: '巴西雷亚尔', ZAR: '南非兰特', MXN: '墨西哥比索', PHP: '菲律宾比索',
  IDR: '印尼盾', PLN: '波兰兹罗提', CZK: '捷克克朗', HUF: '匈牙利福林',
  TRY: '土耳其里拉', ILS: '以色列谢克尔',
};

// ---- Database ----
class AssetManagerDB extends Dexie {
  accounts!: Table<Account>;
  records!: Table<AccountRecord>;
  exchangeRates!: Table<ExchangeRate>;
  settings!: Table<Settings>;
  products!: Table<ProductEntry>;
  planItems!: Table<PlanItem>;
  planTargets!: Table<PlanTarget>;
  holdings!: Table<Holding>;
  holdingTxns!: Table<HoldingTxn>;
  dividendStocks!: Table<DividendStock>;
  priceMonitors!: Table<PriceMonitor>;

  constructor() {
    super('AssetManagerDB');
    this.version(3).stores({
      accounts: 'id, name, category, type, currency, sortOrder',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
    });
    this.version(4).stores({
      accounts: 'id, name, category, type, currency, sortOrder',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
    });
    this.version(5).stores({
      accounts: 'id, name, category, type, currency, sortOrder, institution',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
    });
    this.version(6).stores({
      accounts: 'id, name, category, type, currency, sortOrder, institution',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
      planItems: 'id, sortOrder',
      holdings: 'id, accountId, sortOrder',
      holdingTxns: 'id, accountId, holdingId, date, createdAt',
    });
    this.version(7).stores({
      accounts: 'id, name, category, type, currency, sortOrder, institution',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
      planItems: 'id, sortOrder',
      planTargets: 'id, planItemId, sortOrder',
      holdings: 'id, accountId, sortOrder',
      holdingTxns: 'id, accountId, holdingId, date, createdAt',
    });
    this.version(8).stores({
      accounts: 'id, name, category, type, currency, sortOrder, institution, archivedAt',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
      planItems: 'id, sortOrder',
      planTargets: 'id, planItemId, sortOrder',
      holdings: 'id, accountId, sortOrder',
      holdingTxns: 'id, accountId, holdingId, date, createdAt',
    });
    this.version(9).stores({
      accounts: 'id, name, category, type, currency, sortOrder, institution, archivedAt',
      records: 'id, accountId, date, createdAt',
      exchangeRates: 'id, base, quote',
      settings: 'id',
      products: 'id, sectionId, sortOrder, createdAt',
      planItems: 'id, sortOrder',
      planTargets: 'id, planItemId, sortOrder',
      holdings: 'id, accountId, sortOrder',
      holdingTxns: 'id, accountId, holdingId, date, createdAt',
    });
    this.version(10).stores({ dividendStocks: 'code, group' });
    this.version(11).stores({ priceMonitors: 'id, kind, status, accountId, createdAt' });
  }
}

export const db = new AssetManagerDB();

let settingsInitialization: Promise<Settings> | null = null;

export async function initializeSettings(): Promise<Settings> {
  if (!settingsInitialization) settingsInitialization = initializeSettingsOnce();
  try {
    return await settingsInitialization;
  } finally {
    settingsInitialization = null;
  }
}

/** Persist only edited fields so stale page state cannot replace newer budgets or preferences. */
export async function updateSettings(updates: Partial<Omit<Settings, 'id'>>): Promise<Settings> {
  await initializeSettings();
  return db.transaction('rw', db.settings, async () => {
    await db.settings.update('main', updates);
    const settings = await db.settings.get('main');
    if (!settings) throw new Error('SETTINGS_NOT_FOUND');
    return settings;
  });
}

export function createDefaultSettings(): Settings {
  const primaryCurrency = getDefaultCurrency();
  const currencies = DEFAULT_CURRENCIES.includes(primaryCurrency)
    ? [...DEFAULT_CURRENCIES]
    : [primaryCurrency, ...DEFAULT_CURRENCIES];
  return {
    id: 'main', primaryCurrency,
    categories: [...DEFAULT_CATEGORIES], currencies,
    colorTheme: 'emerald-rose', pnlColorScheme: 'green-up', amountVisible: false,
    showArchivedAccounts: true,
    themeMode: 'auto', fontSize: 'normal',
    language: 'auto',
    goldPriceSource: primaryCurrency === 'CNY' ? 'domestic' : 'international',
    defaultCommissionRatePercent: DEFAULT_COMMISSION_RATE_PERCENT,
    minCommission: 0,
    defaultStampDutyRatePercent: DEFAULT_STAMP_DUTY_RATE_PERCENT,
    onboardingVersion: 0,
    snapshotFocusAccountIds: [],
    automaticSnapshotSchemaVersion: CURRENT_AUTOMATIC_SNAPSHOT_SCHEMA_VERSION,
  };
}

async function initializeSettingsOnce(): Promise<Settings> {
  let settings = await db.settings.get('main');
  const isNewInstall = !settings;
  if (!settings) {
    settings = createDefaultSettings();
    await db.settings.put(settings);
  }
  // Migrate old settings missing new fields
  let updated = false;
  if (settings.colorTheme === undefined) {
    settings.colorTheme = 'emerald-rose';
    settings.amountVisible = true;
    updated = true;
  }
  if (settings.themeMode === undefined) {
    settings.themeMode = 'auto';
    settings.fontSize = 'normal';
    updated = true;
  }
  if (settings.showArchivedAccounts === undefined) {
    settings.showArchivedAccounts = true;
    updated = true;
  }
  if (settings.language === undefined) {
    settings.language = 'auto';
    updated = true;
  }
  if (settings.goldPriceSource === undefined) {
    // CNY users default to the legacy CNY-per-gram conversion; others use direct account-currency conversion.
    settings.goldPriceSource = settings.primaryCurrency === 'CNY' ? 'domestic' : 'international';
    updated = true;
  }
  if (settings.defaultCommissionRatePercent === undefined) {
    settings.defaultCommissionRatePercent = DEFAULT_COMMISSION_RATE_PERCENT;
    updated = true;
  }
  if (settings.minCommission === undefined) {
    settings.minCommission = 0;
    updated = true;
  }
  if (settings.defaultStampDutyRatePercent === undefined) {
    settings.defaultStampDutyRatePercent = DEFAULT_STAMP_DUTY_RATE_PERCENT;
    updated = true;
  }
  if (settings.onboardingVersion === undefined) {
    // Existing installations should not be interrupted by an upgrade-only onboarding modal.
    settings.onboardingVersion = isNewInstall ? 0 : CURRENT_ONBOARDING_VERSION;
    updated = true;
  }
  if (settings.snapshotFocusAccountIds === undefined) {
    settings.snapshotFocusAccountIds = getLegacySnapshotFocusIds(settings) ?? [];
    updated = true;
  }
  if (settings.automaticSnapshotSchemaVersion === undefined) {
    // Existing installs may have a configured on-disk snapshot that needs one idle rewrite.
    settings.automaticSnapshotSchemaVersion = isNewInstall ? CURRENT_AUTOMATIC_SNAPSHOT_SCHEMA_VERSION : 0;
    updated = true;
  }
  if (LEGACY_SNAPSHOT_FOCUS_KEY in (settings as unknown as Record<string, unknown>)) {
    delete (settings as unknown as Record<string, unknown>)[LEGACY_SNAPSHOT_FOCUS_KEY];
    updated = true;
  }
  // Migrate old "股票" category → "股票/ETF"
  const oldStockIdx = settings.categories.findIndex(c => c.name === '股票');
  if (oldStockIdx >= 0) {
    settings.categories[oldStockIdx].name = '股票/ETF';
    updated = true;
    // Also update existing accounts that reference the old name
    const oldAccounts = await db.accounts.where('category').equals('股票').toArray();
    for (const a of oldAccounts) {
      await db.accounts.update(a.id!, { category: '股票/ETF' });
    }
  }
  if (updated) {
    await db.settings.put(settings);
  }
  // One-time conversion of legacy metal "snapshot" records into buy/sell deltas
  if (!settings.metalTxnMigrated) {
    try {
      await migrateMetalRecords();
    } catch (e) {
      console.warn('Metal record migration failed', e);
    }
    settings.metalTxnMigrated = true;
    await db.settings.put(settings);
  }
  // One-time: fees used to be derived from the current rate on every read. A failure leaves
  // that fallback in place and the next start retries.
  if (settings.txnFeesMaterialized !== true && !Dexie.currentTransaction) {
    try {
      await materializeHoldingTxnFees();
      settings.txnFeesMaterialized = true;
    } catch (e) {
      console.warn('Trading fee migration failed', e);
    }
  }
  return settings;
}

/**
 * Legacy precious-metal records stored `amount` as the running total grams (a snapshot).
 * The new model keeps that snapshot but also records each transaction as a buy/sell delta.
 * This backfills kind/deltaGrams from consecutive snapshot diffs so edits/recompute work.
 */
async function migrateMetalRecords(): Promise<void> {
  const metalAccounts = await db.accounts.filter(a => a.unit === 'gram').toArray();
  for (const acct of metalAccounts) {
    const recs = (await db.records.where('accountId').equals(acct.id).toArray())
      .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
    const seedCost = acct.productData?.avg_cost ? parseFloat(acct.productData.avg_cost.replace(/[^\d.]/g, '')) : NaN;
    let prev = 0;
    for (const r of recs) {
      if (r.kind || r.deltaGrams != null) { prev = r.amount; continue; }  // already transactional
      const delta = r.amount - prev;
      const kind: 'buy' | 'sell' = delta >= 0 ? 'buy' : 'sell';
      const update: Partial<AccountRecord> = { kind, deltaGrams: Math.abs(delta) };
      if (kind === 'buy' && !isNaN(seedCost) && seedCost > 0) update.pricePerGram = seedCost;
      await db.records.update(r.id, update);
      prev = r.amount;
    }
  }
}

/**
 * Store a fee on every fill that has none recorded, so later rate changes cannot rewrite
 * history. Typed fees are kept and marked manual; the rest get the automatic fee at the
 * current terms, which is exactly what was derived on every read before. Safe to repeat.
 */
export async function materializeHoldingTxnFees(): Promise<number> {
  return db.transaction('rw', [db.settings, db.accounts, db.holdings, db.holdingTxns], async () => {
    const [settings, accounts, holdings, txns] = await Promise.all([
      db.settings.get('main'), db.accounts.toArray(), db.holdings.toArray(), db.holdingTxns.toArray(),
    ]);
    const categoryByAccountId = new Map(accounts.map(account => [account.id, account.category]));
    const holdingById = new Map(holdings.map(holding => [holding.id, holding]));
    const stamped: HoldingTxn[] = [];
    for (const tx of txns) {
      if (tx.feeSource !== undefined || tx.quantitySnapshot != null || tx.balanceSnapshot != null) continue;
      const holding = holdingById.get(tx.holdingId);
      if (!holding) continue;
      const typed = typeof tx.fee === 'number' && Number.isFinite(tx.fee) && tx.fee >= 0;
      const multiplier = getHoldingContractMultiplier(holding);
      stamped.push({
        ...tx,
        fee: typed
          ? calculateHoldingTxnFee(tx, multiplier)
          : calculateAutoTxnFee(tx, multiplier, resolveHoldingFeeTerms(holding, settings, categoryByAccountId.get(holding.accountId))),
        feeSource: typed ? 'manual' : 'auto',
      });
    }
    if (stamped.length > 0) await db.holdingTxns.bulkPut(stamped);
    if (settings && settings.txnFeesMaterialized !== true) await db.settings.update('main', { txnFeesMaterialized: true });
    return stamped.length;
  });
}
// ---- Data Import / Export ----
export async function hasLedgerData(): Promise<boolean> {
  const tables = [db.accounts, db.records, db.products, db.planItems, db.planTargets, db.holdings, db.holdingTxns, db.dividendStocks, db.priceMonitors];
  return db.transaction('r', tables, async () => (await Promise.all(tables.map(table => table.count()))).some(count => count > 0));
}

export async function readBackupTables() {
  // Keep all tables at the same point in time; concurrent writes wait until this
  // read transaction ends, so exports cannot contain orphan records/holdings.
  return db.transaction('r', [db.accounts, db.records, db.exchangeRates, db.settings, db.products, db.planItems, db.planTargets, db.holdings, db.holdingTxns, db.dividendStocks, db.priceMonitors], async () => {
    const [accounts, records, exchangeRates, settings, products, planItems, planTargets, holdings, holdingTxns, dividendStocks, priceMonitors] = await Promise.all([
      db.accounts.toArray(), db.records.toArray(), db.exchangeRates.toArray(), db.settings.toArray(), db.products.toArray(),
      db.planItems.toArray(), db.planTargets.toArray(), db.holdings.toArray(), db.holdingTxns.toArray(), db.dividendStocks.toArray(), db.priceMonitors.toArray(),
    ]);
    return { accounts, records, exchangeRates, settings, products, planItems, planTargets, holdings, holdingTxns, dividendStocks, priceMonitors };
  });
}

export async function exportData(): Promise<string> {
  const data = { version: 14, timestamp: Date.now(), ...await readBackupTables() };
  return JSON.stringify(data);
}

export async function importData(jsonData: string): Promise<boolean> {
  try {
    const data = JSON.parse(jsonData);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (!Array.isArray(data.accounts) || !Array.isArray(data.records) || !Array.isArray(data.settings)) return false;

    const validId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
    const validIsoDate = (value: unknown): value is string => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00Z`);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };
    const uniqueIds = (rows: { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;

    const accounts = data.accounts as Account[];
    if (!accounts.every(account => (
      Boolean(account) && typeof account === 'object'
      && validId(account.id)
      && validId(account.name)
      && validId(account.category)
      && (account.type === 'asset' || account.type === 'liability')
      && validId(account.currency)
      && Number.isFinite(account.createdAt)
      && Number.isFinite(account.sortOrder)
      && (account.cashBalance === undefined || (typeof account.cashBalance === 'number' && Number.isFinite(account.cashBalance)))
      && (account.archivedAt === undefined || (typeof account.archivedAt === 'number' && Number.isFinite(account.archivedAt)))
      && (account.cashCalculationMode === undefined || account.cashCalculationMode === 'manual' || account.cashCalculationMode === 'initial-minus-holdings')
      && (account.cashInitialAmountMinor === undefined || (Number.isSafeInteger(account.cashInitialAmountMinor) && account.cashInitialAmountMinor >= 0))
      && (account.cashCalculationMode !== 'initial-minus-holdings'
        || (account.portfolio === true && ['股票/ETF', '股票'].includes(account.category) && account.cashInitialAmountMinor !== undefined))
    )) || !uniqueIds(accounts)) return false;

    const accountsById = new Map(accounts.map(account => [account.id, account]));
    const accountIds = new Set(accountsById.keys());
    const records = data.records as AccountRecord[];
    if (!records.every(record => (
      Boolean(record) && typeof record === 'object'
      && validId(record.id)
      && validId(record.accountId)
      && accountIds.has(record.accountId)
      && validIsoDate(record.date)
      && Number.isFinite(record.amount)
      && Number.isFinite(record.createdAt)
      && (record.kind === undefined || record.kind === 'buy' || record.kind === 'sell')
      && (record.deltaGrams === undefined || (typeof record.deltaGrams === 'number' && Number.isFinite(record.deltaGrams) && record.deltaGrams >= 0))
      && (record.pricePerGram === undefined || (typeof record.pricePerGram === 'number' && Number.isFinite(record.pricePerGram) && record.pricePerGram >= 0))
      && (record.deltaAmount === undefined || (typeof record.deltaAmount === 'number' && Number.isFinite(record.deltaAmount) && record.deltaAmount >= 0))
    )) || !uniqueIds(records)) return false;

    if (!data.settings.every((row: Settings) => row && typeof row === 'object' && validId(row.id) && (row.defaultCommissionRatePercent === undefined || isValidCommissionRatePercent(row.defaultCommissionRatePercent)) && (row.defaultEtfCommissionRatePercent === undefined || isValidCommissionRatePercent(row.defaultEtfCommissionRatePercent)) && (row.minCommission === undefined || isValidMinCommission(row.minCommission)) && (row.etfMinCommission === undefined || isValidMinCommission(row.etfMinCommission)) && (row.defaultStampDutyRatePercent === undefined || isValidCommissionRatePercent(row.defaultStampDutyRatePercent)) && (row.dividendManualInputs === undefined || isDividendManualInputsMap(row.dividendManualInputs)) && (row.dividendPricingMethod === undefined || isDividendPricingMethod(row.dividendPricingMethod)) && (row.dividendSelectionPrinciples === undefined || isDividendSelectionPrinciples(row.dividendSelectionPrinciples)) && (row.dividendFundPlan === undefined || isDividendFundPlan(row.dividendFundPlan)) && (row.dividendStrategy === undefined || ['stocks', 'funds'].includes(row.dividendStrategy))) || !uniqueIds(data.settings as Settings[])) return false;

    for (const optionalKey of ['exchangeRates', 'products', 'planItems', 'planTargets'] as const) {
      const tableRows = data[optionalKey];
      if (tableRows === undefined) continue;
      if (!Array.isArray(tableRows) || !tableRows.every((row: { id?: unknown }) => Boolean(row) && typeof row === 'object' && validId(row.id)) || !uniqueIds(tableRows as { id: string }[])) return false;
    }

    if (data.exchangeRates !== undefined) {
      const rates = data.exchangeRates as ExchangeRate[];
      const metalCodes = new Set(['XAU', 'XAG', 'XPT', 'XPD']);
      const goldSources = new Set(['international', 'domestic']);
      const validRateRow = (rate: ExchangeRate) => {
        if (!validId(rate.base) || !validId(rate.quote)) return false;
        if (typeof rate.rate !== 'number' || !Number.isFinite(rate.rate) || rate.rate <= 0) return false;
        if (typeof rate.updatedAt !== 'number' || !Number.isFinite(rate.updatedAt)) return false;
        if (rate.date !== undefined && !validIsoDate(rate.date)) return false;
        if (rate.id.startsWith('metal_')) {
          const parts = rate.id.split('_');
          if (parts.length === 4) {
            return goldSources.has(parts[1]) && metalCodes.has(parts[2])
              && parts[2] === rate.base && parts[3] === rate.quote;
          }
          if (parts.length === 3) {
            return metalCodes.has(parts[1]) && parts[1] === rate.base && parts[2] === rate.quote;
          }
          return false;
        }
        return rate.id === `${rate.base}_${rate.quote}`;
      };
      if (!rates.every(validRateRow)) return false;
    }

    const planItemIds = new Set(Array.isArray(data.planItems) ? (data.planItems as PlanItem[]).map(item => item.id) : []);
    if (data.planTargets !== undefined) {
      const targets = data.planTargets as PlanTarget[];
      if (!targets.every(target => validId(target.planItemId) && planItemIds.has(target.planItemId))) return false;
    }

    const holdingsById = new Map<string, Holding>();
    if (data.holdings !== undefined) {
      if (!Array.isArray(data.holdings)) return false;
      const holdings = data.holdings as Holding[];
      if (!holdings.every(row => (
        Boolean(row) && typeof row === 'object'
        && validId(row.id)
        && accountIds.has(row.accountId)
        && validId(row.name)
        && Number.isFinite(row.lastPrice)
        && Number.isFinite(row.createdAt)
        && Number.isFinite(row.sortOrder)
        && (row.mode === undefined || row.mode === 'unit' || row.mode === 'balance')
        && (row.securityFeeKind === undefined || row.securityFeeKind === 'stock' || row.securityFeeKind === 'etf')
        && (row.commissionRatePercent === undefined || isValidCommissionRatePercent(row.commissionRatePercent))
        && (row.stampDutyRatePercent === undefined || isValidCommissionRatePercent(row.stampDutyRatePercent))
      )) || !uniqueIds(holdings)) return false;
      for (const holding of holdings) holdingsById.set(holding.id, holding);
    }

    if (data.holdingTxns !== undefined) {
      if (!Array.isArray(data.holdingTxns)) return false;
      const txns = data.holdingTxns as HoldingTxn[];
      if (!txns.every(row => {
        if (!row || typeof row !== 'object') return false;
        if (!validId(row.id) || !accountIds.has(row.accountId)) return false;
        const holding = holdingsById.get(row.holdingId);
        if (!holding || holding.accountId !== row.accountId) return false;
        if (!validIsoDate(row.date)) return false;
        if (row.kind !== 'buy' && row.kind !== 'sell') return false;
        for (const field of ['shares', 'price', 'createdAt', 'quantitySnapshot', 'costPriceSnapshot', 'marketPriceSnapshot', 'balanceSnapshot', 'fee'] as const) {
          const value = row[field];
          if (value === undefined && ['quantitySnapshot', 'costPriceSnapshot', 'marketPriceSnapshot', 'balanceSnapshot', 'fee'].includes(field)) continue;
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false;
        }
        if (!isValidHoldingTxnTime(row.createdAt)) return false;
        if (row.feeSource !== undefined && row.feeSource !== 'auto' && row.feeSource !== 'manual') return false;
        if (row.executionTime !== undefined && !normalizeLocalTime(row.executionTime)) return false;
        if (row.costPriceSnapshot !== undefined && row.quantitySnapshot === undefined) return false;
        if (row.marketPriceSnapshot !== undefined && row.quantitySnapshot === undefined) return false;
        if (row.balanceSnapshot !== undefined && (row.quantitySnapshot !== undefined || row.costPriceSnapshot !== undefined || row.marketPriceSnapshot !== undefined)) return false;
        const mode = getHoldingMode(accountsById.get(row.accountId)?.category ?? '', holding);
        if (mode === 'unit' && row.balanceSnapshot !== undefined) return false;
        if (mode === 'balance' && row.quantitySnapshot !== undefined) return false;
        return true;
      }) || !uniqueIds(txns)) return false;
    }

    if (data.dividendStocks !== undefined && (!Array.isArray(data.dividendStocks) || !data.dividendStocks.every(isDividendStock))) return false;

    if (data.priceMonitors !== undefined) {
      if (!Array.isArray(data.priceMonitors) || !data.priceMonitors.every(isPriceMonitor) || new Set(data.priceMonitors.map((plan: PriceMonitor) => plan.id)).size !== data.priceMonitors.length) {
        return false;
      }
      const monitors = data.priceMonitors as PriceMonitor[];
      const validParents = monitors.every(monitor => {
        if (monitor.accountId !== undefined && !accountIds.has(monitor.accountId)) return false;
        if (monitor.holdingId !== undefined) {
          const holding = holdingsById.get(monitor.holdingId);
          if (!holding) return false;
          if (monitor.accountId !== undefined && holding.accountId !== monitor.accountId) return false;
        }
        return true;
      });
      if (!validParents) return false;
    }

    await db.transaction('rw', [db.accounts, db.records, db.exchangeRates, db.settings, db.products, db.planItems, db.planTargets, db.holdings, db.holdingTxns, db.dividendStocks, db.priceMonitors], async () => {
      await db.accounts.clear();
      await db.records.clear();
      await db.settings.clear();
      if (Array.isArray(data.exchangeRates)) await db.exchangeRates.clear();
      await db.products.clear();
      await db.planItems.clear();
      await db.planTargets.clear();
      await db.holdings.clear();
      await db.holdingTxns.clear();
      await db.dividendStocks.clear();
      await db.priceMonitors.clear();

      if (data.accounts.length > 0) await db.accounts.bulkAdd(data.accounts);
      if (data.records.length > 0) await db.records.bulkAdd(data.records);
      if (data.settings.length > 0) await db.settings.bulkAdd(data.settings);
      if (Array.isArray(data.exchangeRates) && data.exchangeRates.length > 0) await db.exchangeRates.bulkAdd(data.exchangeRates);
      if (data.products && data.products.length > 0) await db.products.bulkAdd(data.products);
      if (data.planItems && data.planItems.length > 0) await db.planItems.bulkAdd(data.planItems);
      if (data.planTargets && data.planTargets.length > 0) await db.planTargets.bulkAdd(data.planTargets);
      if (data.holdings && data.holdings.length > 0) await db.holdings.bulkAdd(data.holdings);
      if (data.holdingTxns && data.holdingTxns.length > 0) await db.holdingTxns.bulkAdd(data.holdingTxns);
      if (data.dividendStocks?.length) await db.dividendStocks.bulkAdd(data.dividendStocks);
      if (data.priceMonitors?.length) await db.priceMonitors.bulkAdd(data.priceMonitors);
      // Backups written before stored fees carry none; price them from the restored terms.
      if ((await db.settings.get('main'))?.txnFeesMaterialized !== true) await materializeHoldingTxnFees();
    });
    return true;
  } catch (e) {
    console.error('Import failed', e);
    return false;
  }
}

export async function exportToExcel(): Promise<string> {
  const { exportToExcelImpl } = await import('./services/excelBackupService');
  return exportToExcelImpl();
}

export async function importFromExcel(
  data: string | ArrayBuffer | Uint8Array,
  onFailure?: (failure: ExcelBackupFailure) => void,
): Promise<boolean> {
  const { importFromExcelImpl } = await import('./services/excelBackupService');
  return importFromExcelImpl(data, onFailure);
}
