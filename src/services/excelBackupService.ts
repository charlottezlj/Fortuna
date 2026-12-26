import i18n from '../i18n';
import { isValidHoldingTxnTime } from '../lib/holdingTxnTime';
import {
  CURRENT_ONBOARDING_VERSION,
  LEGACY_SNAPSHOT_FOCUS_KEY,
  createDefaultSettings,
  db,
  getLegacySnapshotFocusIds,
  materializeHoldingTxnFees,
  readBackupTables,
  type Account,
  type AccountRecord,
  type CategoryDef,
  type ExchangeRate,
  type Holding,
  type HoldingTxn,
  type PlanItem,
  type PlanResourceAllocation,
  type PlanTarget,
  type ProductEntry,
  type Settings,
} from '../db';
import {
  getTargetRefKeys,
  isPlanLadderConfig,
  isPlanManagementMode,
  isPlanStockCardArray,
} from '../lib/allocationPlan';
import { getBalanceFlowActionKey, getBalanceFlowConfig } from '../lib/balanceFlow';
import { isDividendFundPlan, type DividendFundPlan } from '../lib/dividendFundPlan';
import { isDividendManualInputsMap, type DividendManualInputs } from '../lib/dividendManualInputs.ts';
import { isDividendPricingMethod, type DividendPricingMethod } from '../lib/dividendPricing';
import { isDividendSelectionPrinciples, type DividendSelectionPrinciples } from '../lib/dividendResearch';
import { isDividendStock, type DividendStock } from '../lib/dividendWorkbench';
import {
  describeExcelBackupError,
  normalizeExcelBackupNumber,
  type ExcelBackupFailure,
  type ExcelBackupFailureCode,
  type ExcelBackupValidationReason,
} from '../lib/excelBackup';
import {
  analyzeHoldingPosition,
  isValidCommissionRatePercent,
  isValidMinCommission,
  resolveHoldingFeeTerms,
  type HoldingPositionAnalysis,
} from '../lib/holdingPosition';
import { normalizeLocalTime } from '../lib/localDate';
import { isPriceMonitor, type PriceMonitor } from '../lib/priceMonitor';
import { getHoldingMode } from '../lib/productPortfolio';
import { getHoldingContractMultiplier } from '../lib/usOption';

export async function exportToExcelImpl(): Promise<string> {
  const XLSX = await import('xlsx');
  const { accounts, records, exchangeRates, settings: settingsRows, products, planItems, planTargets, holdings, holdingTxns, dividendStocks, priceMonitors } = await readBackupTables();
  const settingsExport = settingsRows.map(row => {
    const publicRow = { ...row } as Record<string, unknown>;
    delete publicRow[LEGACY_SNAPSHOT_FOCUS_KEY];
    return {
      ...publicRow,
      categories: JSON.stringify(row.categories),
      currencies: JSON.stringify(row.currencies),
      snapshotFocusAccountIds: JSON.stringify(row.snapshotFocusAccountIds ?? []),
      chartNavAccountIds: row.chartNavAccountIds === undefined ? '' : JSON.stringify(row.chartNavAccountIds),
      dividendHomeCollapsedCodes: row.dividendHomeCollapsedCodes === undefined ? '' : JSON.stringify(row.dividendHomeCollapsedCodes),
      dividendFundPlan: row.dividendFundPlan === undefined ? '' : JSON.stringify(row.dividendFundPlan),
      dividendSelectionPrinciples: row.dividendSelectionPrinciples === undefined ? '' : JSON.stringify(row.dividendSelectionPrinciples),
      dividendPricingMethod: row.dividendPricingMethod === undefined ? '' : JSON.stringify(row.dividendPricingMethod),
      dividendManualInputs: row.dividendManualInputs === undefined ? '' : JSON.stringify(row.dividendManualInputs),
    };
  });
  const metadataExport = [{
    format: 'Fortuna Excel Backup',
    version: 6,
    exportedAt: new Date().toISOString(),
  }];

  const accountsExport = accounts.map(acct => {
    const acctRecords = records.filter(r => r.accountId === acct.id).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    const { productData, ...rest } = acct;
    return {
      ...rest,
      productData: productData ? JSON.stringify(productData) : '',
      latestBalance: acctRecords.length > 0 ? acctRecords[0].amount : 0,
    };
  });

  // Flatten products data for excel export
  const productsExport = products.map(p => ({
    id: p.id,
    sectionId: p.sectionId,
    sortOrder: p.sortOrder,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    ...p.data,
  }));

  // Category names are user-defined and may contain the legacy "|" separator.
  const planExport = planItems.map(p => ({
    ...p,
    categories: JSON.stringify(p.categories),
    allocations: JSON.stringify(p.allocations ?? []),
    ...(p.ladderConfig ? { ladderConfig: JSON.stringify(p.ladderConfig) } : {}),
    ...(p.stockCards ? { stockCards: JSON.stringify(p.stockCards) } : {}),
  }));
  const planTargetsExport = planTargets.map(target => ({
    ...target,
    refKeys: getTargetRefKeys(target).join('|'),
    allocations: JSON.stringify(target.allocations ?? []),
  }));
  const holdingsExport = holdings.map(holding => ({
    ...holding,
    productData: holding.productData ? JSON.stringify(holding.productData) : '',
  }));

  // Human-readable trade history of portfolio holdings (names joined in, localized headers).
  // Read-only companion sheet — import still uses the raw HoldingTxns sheet.
  const t = i18n.t.bind(i18n);
  const acctById = new Map(accounts.map(a => [a.id, a]));
  const holdingById = new Map(holdings.map(h => [h.id, h]));
  const txnsByHoldingId = new Map<string, HoldingTxn[]>();
  for (const tx of holdingTxns) {
    const list = txnsByHoldingId.get(tx.holdingId) ?? [];
    list.push(tx);
    txnsByHoldingId.set(tx.holdingId, list);
  }
  const analysisByHoldingId = new Map<string, HoldingPositionAnalysis>();
  for (const h of holdings) {
    const acct = acctById.get(h.accountId);
    if (acct && getHoldingMode(acct.category, h) === 'balance') continue;
    analysisByHoldingId.set(
      h.id,
      analyzeHoldingPosition(txnsByHoldingId.get(h.id) ?? [], getHoldingContractMultiplier(h), resolveHoldingFeeTerms(h, settingsRows[0], acct?.category)),
    );
  }
  const historyExport = holdingTxns
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt)
    .map(tx => {
      const acct = acctById.get(tx.accountId);
      const h = holdingById.get(tx.holdingId);
      const multiplier = h ? getHoldingContractMultiplier(h) : 1;
      const balanceFlow = acct && h && getHoldingMode(acct.category, h) === 'balance'
        ? getBalanceFlowConfig(acct.category, acct.type)
        : null;
      const isBalanceAdjustment = tx.balanceSnapshot != null;
      const isPositionAdjustment = tx.quantitySnapshot != null;
      const analysis = analysisByHoldingId.get(tx.holdingId);
      const resolvedFee = analysis?.txnFees[tx.id];
      const dayTrade = analysis?.txnDayTrades[tx.id];
      return {
        [t('xh_date')]: tx.date,
        [t('xh_account')]: acct?.name ?? tx.accountId,
        [t('xh_category')]: acct ? t(acct.category) : '',
        [t('xh_name')]: h?.name ?? tx.holdingId,
        [t('xh_symbol')]: h?.symbol ?? '',
        [t('xh_market')]: h?.market ?? '',
        [t('xh_action')]: isPositionAdjustment
          ? t('holding_position_adjustment')
          : isBalanceAdjustment
          ? t('balance_adjustment')
          : balanceFlow
          ? t(getBalanceFlowActionKey(balanceFlow, tx.kind))
          : (tx.kind === 'buy' ? t('xh_buy') : t('xh_sell')),
        [t('xh_day_trade')]: dayTrade ? 'T' : '',
        [t('xh_shares')]: isPositionAdjustment ? tx.quantitySnapshot : isBalanceAdjustment ? '' : tx.shares,
        [t('xh_price')]: isBalanceAdjustment || isPositionAdjustment ? '' : tx.price,
        [t('holding_cost_price')]: isPositionAdjustment ? tx.costPriceSnapshot ?? '' : '',
        [t('xh_amount')]: isPositionAdjustment ? '' : isBalanceAdjustment
          ? tx.balanceSnapshot
          : Math.round(tx.shares * tx.price * multiplier * 100) / 100,
        [t('xh_fee')]: isBalanceAdjustment || isPositionAdjustment || balanceFlow ? '' : (resolvedFee ?? 0),
        [t('xh_currency')]: acct?.currency ?? '',
        [t('xh_note')]: tx.note ?? '',
      };
    });

  const wb = XLSX.utils.book_new();
  const wsAccounts = XLSX.utils.json_to_sheet(accountsExport);
  const wsRecords = XLSX.utils.json_to_sheet(records);
  const wsMetadata = XLSX.utils.json_to_sheet(metadataExport);
  const wsSettings = XLSX.utils.json_to_sheet(settingsExport);
  const wsExchangeRates = XLSX.utils.json_to_sheet(exchangeRates);
  const wsProducts = XLSX.utils.json_to_sheet(productsExport);
  const wsPlan = XLSX.utils.json_to_sheet(planExport);
  const wsPlanTargets = XLSX.utils.json_to_sheet(planTargetsExport);
  const wsHoldings = XLSX.utils.json_to_sheet(holdingsExport);
  const wsHoldingTxns = XLSX.utils.json_to_sheet(holdingTxns);
  const wsHistory = XLSX.utils.json_to_sheet(historyExport);

  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dividendStocks.map(s => ({ code: s.code, data: JSON.stringify(s) }))), 'DividendStocks');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(priceMonitors.map(plan => ({ id: plan.id, data: JSON.stringify(plan) }))), 'PriceMonitors');
  XLSX.utils.book_append_sheet(wb, wsMetadata, 'BackupInfo');
  XLSX.utils.book_append_sheet(wb, wsSettings, 'Settings');
  XLSX.utils.book_append_sheet(wb, wsExchangeRates, 'ExchangeRates');
  XLSX.utils.book_append_sheet(wb, wsAccounts, 'Accounts');
  XLSX.utils.book_append_sheet(wb, wsRecords, 'Records');
  XLSX.utils.book_append_sheet(wb, wsProducts, 'Products');
  XLSX.utils.book_append_sheet(wb, wsPlan, 'Plan');
  XLSX.utils.book_append_sheet(wb, wsPlanTargets, 'PlanTargets');
  XLSX.utils.book_append_sheet(wb, wsHoldings, 'Holdings');
  XLSX.utils.book_append_sheet(wb, wsHoldingTxns, 'HoldingTxns');
  XLSX.utils.book_append_sheet(wb, wsHistory, t('xh_sheet_history'));

  return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
}

export async function importFromExcelImpl(
  data: string | ArrayBuffer | Uint8Array,
  onFailure?: (failure: ExcelBackupFailure) => void,
): Promise<boolean> {
  let stage: ExcelBackupFailureCode = 'unreadable_workbook';
  let sheet: string | undefined;
  const fail = (code: ExcelBackupFailureCode, sheetName?: string, issue?: Pick<ExcelBackupFailure, 'row' | 'field' | 'reason'>): false => {
    onFailure?.({ code, sheet: sheetName, ...issue });
    return false;
  };
  try {
    const xlsxModule = await import('xlsx');
    const XLSX = xlsxModule.default ?? xlsxModule;
    const wb = XLSX.read(data, { type: typeof data === 'string' ? 'base64' : 'array' });
    stage = 'invalid_data';
    const wsAccounts = wb.Sheets['Accounts'];
    const wsRecords = wb.Sheets['Records'];
    const wsProducts = wb.Sheets['Products'];
    const wsPlan = wb.Sheets['Plan'];
    const wsPlanTargets = wb.Sheets['PlanTargets'];
    const wsHoldings = wb.Sheets['Holdings'];
    const wsHoldingTxns = wb.Sheets['HoldingTxns'];
    const wsSettings = wb.Sheets['Settings'];
    const wsExchangeRates = wb.Sheets['ExchangeRates'];
    const wsMetadata = wb.Sheets['BackupInfo'];
    if (!wsAccounts || !wsRecords) return fail('not_backup');
    sheet = 'DividendStocks';
    const dividendStocks: DividendStock[] = wb.Sheets.DividendStocks
      ? XLSX.utils.sheet_to_json<{ data: string }>(wb.Sheets.DividendStocks).map(row => JSON.parse(row.data)) : [];
    if (!dividendStocks.every(isDividendStock) || new Set(dividendStocks.map(s => s.code)).size !== dividendStocks.length) return fail('invalid_data', sheet);
    sheet = 'PriceMonitors';
    const priceMonitors: PriceMonitor[] = wb.Sheets.PriceMonitors
      ? XLSX.utils.sheet_to_json<{ data: string }>(wb.Sheets.PriceMonitors).map(row => JSON.parse(row.data)) : [];
    if (!priceMonitors.every(isPriceMonitor) || new Set(priceMonitors.map(plan => plan.id)).size !== priceMonitors.length) return fail('invalid_data', sheet);
    sheet = 'BackupInfo';
    const metadataRows = wsMetadata ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsMetadata) : [];
    const metadata = metadataRows[0];
    const recognizedBackup = metadata?.format === 'Fortuna Excel Backup';
    const backupVersion = typeof metadata?.version === 'number' ? metadata.version : 0;
    if (recognizedBackup && backupVersion > 6) return fail('unsupported_version');
    // Legacy ledgers predate settings, rates and dividend sheets.
    if (!wsMetadata && (wsSettings || wsExchangeRates || wb.Sheets.DividendStocks || wb.Sheets.PriceMonitors)) {
      return fail('invalid_data', 'BackupInfo');
    }
    if (wsMetadata && (metadataRows.length !== 1 || !recognizedBackup || !Number.isSafeInteger(backupVersion) || backupVersion < 2)) {
      return fail('invalid_data', 'BackupInfo');
    }
    // Empty sheets are valid. Missing sheets must never become empty replacement tables.
    const requiredSheets = backupVersion >= 2
      ? ['Settings', 'ExchangeRates', 'Products', 'Plan', 'PlanTargets', 'Holdings', 'HoldingTxns']
      : [];
    if (backupVersion >= 4) requiredSheets.push('DividendStocks');
    if (backupVersion >= 6) requiredSheets.push('PriceMonitors');
    if (wsHoldings && !wsHoldingTxns) return fail('invalid_data', 'HoldingTxns');
    for (const name of requiredSheets) {
      if (!wb.Sheets[name]) return fail('invalid_data', name);
    }
    const needsLegacyMetalMigration = !recognizedBackup;

    const parseBoolean = (value: unknown, fallback: boolean): boolean => {
      if (value === undefined || value === null || value === '') return fallback;
      return value === true || value === 1 || String(value).toLowerCase() === 'true';
    };
    sheet = 'Accounts';
    const rawAccounts = XLSX.utils.sheet_to_json<Record<string, unknown>>(wsAccounts);
    const accounts: Account[] = rawAccounts.map((row) => {
      const { productData, latestBalance: _latestBalance, ...rest } = row;
      void _latestBalance;
      return {
        ...rest,
        ...(rest.cashInitialAmountMinor !== undefined ? { cashInitialAmountMinor: normalizeExcelBackupNumber(rest.cashInitialAmountMinor) } : {}),
        includeInTotals: parseBoolean(rest.includeInTotals, true),
        hidden: parseBoolean(rest.hidden, false),
        productData: typeof productData === 'string' ? (() => { try { return JSON.parse(productData) as Record<string, string>; } catch { return undefined; } })() : undefined,
      } as Account;
    });
    sheet = 'Records';
    const records = XLSX.utils.sheet_to_json<AccountRecord>(wsRecords);
    sheet = 'Products';
    const productsRaw = wsProducts ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsProducts) : [];

    // Reconstruct nested data object for products
    const products: ProductEntry[] = productsRaw.map(p => {
      const { id, sectionId, sortOrder, createdAt, updatedAt, ...restData } = p;
      return {
        id: String(id),
        sectionId: String(sectionId),
        sortOrder: Number(sortOrder),
        createdAt: Number(createdAt),
        updatedAt: Number(updatedAt),
        data: Object.fromEntries(
          Object.entries(restData)
            .filter(([, value]) => value !== undefined && value !== null && value !== '')
            .map(([key, value]) => [key, String(value)]),
        ),
      };
    });

    sheet = 'Plan';
    const planRaw = wsPlan ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsPlan) : [];
    const parsePlanCategories = (value: unknown): string[] => {
      if (!recognizedBackup || backupVersion < 5) {
        return typeof value === 'string' && value ? value.split('|') : [];
      }
      const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : undefined;
      if (!Array.isArray(parsed) || !parsed.every(category => typeof category === 'string')) {
        throw new Error('Invalid plan categories');
      }
      return parsed;
    };
    const parseAllocations = (value: unknown): PlanResourceAllocation[] => {
      if (typeof value !== 'string' || !value) return [];
      try {
        const parsed = JSON.parse(value) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.flatMap(allocation => {
          if (!allocation || typeof allocation !== 'object') return [];
          const row = allocation as Record<string, unknown>;
          if (typeof row.refKey !== 'string' || !row.refKey) return [];
          const amountMinor = row.amountMinor === undefined || row.amountMinor === null || row.amountMinor === ''
            ? undefined
            : Number(row.amountMinor);
          return [{ refKey: row.refKey, amountMinor: Number.isFinite(amountMinor) ? amountMinor : undefined }];
        });
      } catch {
        return [];
      }
    };
    const planItems: PlanItem[] = planRaw.map(p => {
      const parsedLadder = typeof p.ladderConfig === 'string' && p.ladderConfig
        ? (() => { try { const v: unknown = JSON.parse(p.ladderConfig); return isPlanLadderConfig(v) ? v : undefined; } catch { return undefined; } })()
        : undefined;
      const parsedStocks = typeof p.stockCards === 'string' && p.stockCards
        ? (() => { try { const v: unknown = JSON.parse(p.stockCards); return isPlanStockCardArray(v) ? v : undefined; } catch { return undefined; } })()
        : undefined;
      return {
        id: String(p.id),
        name: String(p.name ?? ''),
        targetPercent: Number(p.targetPercent) || 0,
        plannedPurchases: typeof p.plannedPurchases === 'string' ? p.plannedPurchases : undefined,
        categories: parsePlanCategories(p.categories),
        allocations: parseAllocations(p.allocations),
        ...(isPlanManagementMode(p.planMode) ? { planMode: p.planMode } : {}),
        ...(parsedLadder ? { ladderConfig: parsedLadder } : {}),
        ...(parsedStocks ? { stockCards: parsedStocks } : {}),
        sortOrder: Number(p.sortOrder) || 0,
        createdAt: Number(p.createdAt) || Date.now(),
      };
    });
    sheet = 'PlanTargets';
    const planTargetRaw = wsPlanTargets ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsPlanTargets) : [];
    const planTargets: PlanTarget[] = planTargetRaw.map(target => {
      const legacyRefKey = typeof target.refKey === 'string' && target.refKey ? target.refKey : undefined;
      const refKeys = typeof target.refKeys === 'string' && target.refKeys
        ? String(target.refKeys).split('|').filter(Boolean)
        : legacyRefKey ? [legacyRefKey] : [];
      const rawPercent = target.targetPercent;
      const rawAmount = target.targetAmount;
      return {
        id: String(target.id),
        planItemId: String(target.planItemId),
        label: String(target.label ?? ''),
        role: target.role === 'dividend_fund' || target.role === 'dividend_stock' ? target.role : undefined,
        refKeys,
        allocations: parseAllocations(target.allocations),
        refKey: legacyRefKey,
        targetPercent: rawPercent === undefined || rawPercent === null || rawPercent === ''
          ? undefined
          : Number(rawPercent),
        targetAmount: rawAmount === undefined || rawAmount === null || rawAmount === ''
          ? undefined
          : Number(rawAmount),
        currency: typeof target.currency === 'string' && target.currency ? target.currency : undefined,
        sortOrder: Number(target.sortOrder) || 0,
        createdAt: Number(target.createdAt) || Date.now(),
      };
    });
    sheet = 'Holdings';
    const holdings = wsHoldings
      ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsHoldings).map(row => {
          const { productData, commissionRatePercent, stampDutyRatePercent, securityFeeKind, ...rest } = row;
          const hasValue = (value: unknown) => value != null && !(typeof value === 'string' && value.trim() === '');
          const parsedSecurityFeeKind = !hasValue(securityFeeKind)
            ? undefined
            : typeof securityFeeKind === 'string'
              ? securityFeeKind.trim()
              : securityFeeKind;
          return {
            ...rest,
            ...(parsedSecurityFeeKind !== undefined ? { securityFeeKind: parsedSecurityFeeKind } : {}),
            ...(hasValue(commissionRatePercent) ? { commissionRatePercent: normalizeExcelBackupNumber(commissionRatePercent) } : {}),
            ...(hasValue(stampDutyRatePercent) ? { stampDutyRatePercent: normalizeExcelBackupNumber(stampDutyRatePercent) } : {}),
            productData: typeof productData === 'string'
              ? (() => { try { return JSON.parse(productData) as Record<string, string>; } catch { return undefined; } })()
              : undefined,
          } as Holding;
        })
      : [];
    sheet = 'HoldingTxns';
    const holdingTxnRows = wsHoldingTxns ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsHoldingTxns) : [];
    const holdingTxns = holdingTxnRows.map(row => {
      const normalized = { ...row };
      for (const field of ['shares', 'price', 'createdAt']) normalized[field] = normalizeExcelBackupNumber(row[field]);
      for (const field of ['balanceSnapshot', 'quantitySnapshot', 'costPriceSnapshot', 'marketPriceSnapshot', 'fee']) {
        const value = row[field];
        // Edited workbooks can write empty strings where an exported optional cell was absent.
        if (value == null || (typeof value === 'string' && value.trim() === '')) delete normalized[field];
        else normalized[field] = normalizeExcelBackupNumber(value);
      }
      if (row.feeSource == null || (typeof row.feeSource === 'string' && row.feeSource.trim() === '')) delete normalized.feeSource;
      if (typeof row.date === 'number' && Number.isInteger(row.date)) {
        const date = XLSX.SSF.parse_date_code(row.date, { date1904: parseBoolean(wb.Workbook?.WBProps?.date1904, false) });
        if (date) normalized.date = `${String(date.y).padStart(4, '0')}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`;
      } else if (typeof row.date === 'string') {
        const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(row.date.trim());
        if (date) normalized.date = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`;
      }
      if (row.executionTime == null || (typeof row.executionTime === 'string' && row.executionTime.trim() === '')) {
        delete normalized.executionTime;
      } else if (typeof row.executionTime === 'number' && Number.isFinite(row.executionTime) && row.executionTime >= 0 && row.executionTime < 1) {
        const totalSeconds = Math.min(86399, Math.round(row.executionTime * 86400));
        const h = Math.floor(totalSeconds / 3600);
        const m = Math.floor((totalSeconds % 3600) / 60);
        const s = totalSeconds % 60;
        normalized.executionTime = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      } else if (typeof row.executionTime === 'string') {
        normalized.executionTime = normalizeLocalTime(row.executionTime) || row.executionTime;
      }
      return normalized as unknown as HoldingTxn;
    });

    const parseJson = <T,>(value: unknown, fallback: T): T => {
      if (typeof value !== 'string' || !value) return fallback;
      try { return JSON.parse(value) as T; } catch { return fallback; }
    };
    sheet = 'Settings';
    const settingsRaw = wsSettings ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wsSettings) : [];
    if (!settingsRaw.every(row => {
      if (row.dividendHomeCollapsedCodes === undefined || row.dividendHomeCollapsedCodes === '') return true;
      if (typeof row.dividendHomeCollapsedCodes !== 'string') return false;
      const codes: unknown = JSON.parse(row.dividendHomeCollapsedCodes);
      return Array.isArray(codes) && codes.every(code => typeof code === 'string');
    })) return fail('invalid_data', sheet);
    if (!settingsRaw.every(row => (row.dividendManualInputs === undefined || row.dividendManualInputs === '' || typeof row.dividendManualInputs === 'string' && isDividendManualInputsMap(JSON.parse(row.dividendManualInputs))) && (row.dividendPricingMethod === undefined || row.dividendPricingMethod === '' || (typeof row.dividendPricingMethod === 'string' && isDividendPricingMethod(JSON.parse(row.dividendPricingMethod)))) && (row.dividendSelectionPrinciples === undefined || row.dividendSelectionPrinciples === '' || (typeof row.dividendSelectionPrinciples === 'string' && isDividendSelectionPrinciples(JSON.parse(row.dividendSelectionPrinciples)))) && (row.dividendFundPlan === undefined || row.dividendFundPlan === '' || (typeof row.dividendFundPlan === 'string' && isDividendFundPlan(JSON.parse(row.dividendFundPlan)))) && (row.dividendStrategy === undefined || ['stocks', 'funds'].includes(String(row.dividendStrategy))))) return fail('invalid_data', sheet);
    const restoredSettings: Settings[] = settingsRaw.flatMap(row => {
      const categories = parseJson<CategoryDef[]>(row.categories, []);
      const currencies = parseJson<string[]>(row.currencies, []);
      if (categories.length === 0 || currencies.length === 0) return [];
      const restored: Settings = {
        id: String(row.id || 'main'),
        primaryCurrency: String(row.primaryCurrency || 'CNY'),
        categories,
        currencies,
        colorTheme: String(row.colorTheme || 'emerald-rose'),
        amountVisible: parseBoolean(row.amountVisible, true),
        showArchivedAccounts: parseBoolean(row.showArchivedAccounts, true),
        themeMode: (row.themeMode === 'light' || row.themeMode === 'dark' ? row.themeMode : 'auto'),
        fontSize: (row.fontSize === 'small' || row.fontSize === 'large' ? row.fontSize : 'normal'),
        language: (row.language === 'zh' || row.language === 'en' ? row.language : 'auto'),
        goldPriceSource: row.goldPriceSource === 'domestic' ? 'domestic' : 'international',
        metalTxnMigrated: needsLegacyMetalMigration ? false : parseBoolean(row.metalTxnMigrated, true),
        onboardingVersion: Number(row.onboardingVersion) || CURRENT_ONBOARDING_VERSION,
        chartNavAccountIds: parseJson<string[] | undefined>(row.chartNavAccountIds, undefined)?.filter(id => typeof id === 'string'),
        snapshotFocusAccountIds: parseJson<string[]>(
          row.snapshotFocusAccountIds ?? getLegacySnapshotFocusIds(row),
          [],
        ),
        automaticSnapshotSchemaVersion: Number(row.automaticSnapshotSchemaVersion) || 0,
        dividendWorkbenchInitialized: parseBoolean(row.dividendWorkbenchInitialized, false),
        dividendHomeCollapsedCodes: parseJson<string[] | undefined>(row.dividendHomeCollapsedCodes, undefined),
        dividendBudgetMinor: Number.isSafeInteger(Number(row.dividendBudgetMinor)) && Number(row.dividendBudgetMinor) >= 0 ? Number(row.dividendBudgetMinor) : undefined,
        dividendStrategy: row.dividendStrategy === 'funds' ? 'funds' : 'stocks',
        dividendFundPlan: parseJson<DividendFundPlan | undefined>(row.dividendFundPlan, undefined),
        dividendSelectionPrinciples: parseJson<DividendSelectionPrinciples | undefined>(row.dividendSelectionPrinciples, undefined),
        dividendPricingMethod: parseJson<DividendPricingMethod | undefined>(row.dividendPricingMethod, undefined),
        dividendManualInputs: parseJson<Record<string, DividendManualInputs> | undefined>(row.dividendManualInputs, undefined),
      };
      const targetTotal = Number(row.planTargetTotal);
      if (Number.isFinite(targetTotal) && targetTotal > 0) restored.planTargetTotal = targetTotal;
      if (row.defaultCommissionRatePercent !== undefined && row.defaultCommissionRatePercent !== null && row.defaultCommissionRatePercent !== '') {
        const parsedRate = normalizeExcelBackupNumber(row.defaultCommissionRatePercent);
        if (!isValidCommissionRatePercent(parsedRate)) return [];
        restored.defaultCommissionRatePercent = parsedRate;
      }
      if (row.defaultEtfCommissionRatePercent !== undefined && row.defaultEtfCommissionRatePercent !== null && row.defaultEtfCommissionRatePercent !== '') {
        const parsedEtfRate = normalizeExcelBackupNumber(row.defaultEtfCommissionRatePercent);
        if (!isValidCommissionRatePercent(parsedEtfRate)) return [];
        restored.defaultEtfCommissionRatePercent = parsedEtfRate;
      }
      if (row.minCommission !== undefined && row.minCommission !== null && row.minCommission !== '') {
        const parsedMinimum = normalizeExcelBackupNumber(row.minCommission);
        if (!isValidMinCommission(parsedMinimum)) return [];
        restored.minCommission = parsedMinimum;
      }
      if (row.etfMinCommission !== undefined && row.etfMinCommission !== null && row.etfMinCommission !== '') {
        const parsedEtfMinimum = normalizeExcelBackupNumber(row.etfMinCommission);
        if (!isValidMinCommission(parsedEtfMinimum)) return [];
        restored.etfMinCommission = parsedEtfMinimum;
      }
      if (row.defaultStampDutyRatePercent !== undefined && row.defaultStampDutyRatePercent !== null && row.defaultStampDutyRatePercent !== '') {
        const parsedStampDuty = normalizeExcelBackupNumber(row.defaultStampDutyRatePercent);
        if (!isValidCommissionRatePercent(parsedStampDuty)) return [];
        restored.defaultStampDutyRatePercent = parsedStampDuty;
      }
      if (parseBoolean(row.txnFeesMaterialized, false)) restored.txnFeesMaterialized = true;
      return [restored];
    });
    if (restoredSettings.length !== settingsRaw.length) return fail('invalid_data', 'Settings');
    sheet = 'ExchangeRates';
    const exchangeRates = wsExchangeRates
      ? XLSX.utils.sheet_to_json<ExchangeRate>(wsExchangeRates)
      : [];

    const validId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
    const uniqueIds = (rows: { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;
    const accountIds = new Set(accounts.map(account => account.id));
    const holdingsById = new Map(holdings.map(holding => [holding.id, holding]));
    if (!recognizedBackup && accounts.length === 0 && records.length === 0) return fail('not_backup');
    if (!uniqueIds(accounts) || !accounts.every(account => (
      validId(account.id)
      && validId(account.name)
      && validId(account.category)
      && (account.type === 'asset' || account.type === 'liability')
      && validId(account.currency)
      && Number.isFinite(account.createdAt)
      && Number.isFinite(account.sortOrder)
      && (account.cashCalculationMode === undefined || account.cashCalculationMode === 'manual' || account.cashCalculationMode === 'initial-minus-holdings')
      && (account.cashInitialAmountMinor === undefined || (Number.isSafeInteger(account.cashInitialAmountMinor) && account.cashInitialAmountMinor >= 0))
      && (account.cashCalculationMode !== 'initial-minus-holdings'
        || (account.portfolio === true && ['股票/ETF', '股票'].includes(account.category) && account.cashInitialAmountMinor !== undefined))
    ))) return fail('invalid_data', 'Accounts');
    if (!uniqueIds(records) || !records.every(record => (
      validId(record.id)
      && validId(record.accountId)
      && accountIds.has(record.accountId)
      && validId(record.date)
      && Number.isFinite(record.amount)
      && Number.isFinite(record.createdAt)
    ))) return fail('invalid_data', 'Records');
    if (!uniqueIds(holdings) || !holdings.every(holding => (
      validId(holding.id)
      && accountIds.has(holding.accountId)
      && validId(holding.name)
      && Number.isFinite(holding.lastPrice)
      && Number.isFinite(holding.createdAt)
      && Number.isFinite(holding.sortOrder)
      && (holding.securityFeeKind === undefined || holding.securityFeeKind === 'stock' || holding.securityFeeKind === 'etf')
      && (holding.commissionRatePercent === undefined || isValidCommissionRatePercent(holding.commissionRatePercent))
      && (holding.stampDutyRatePercent === undefined || isValidCommissionRatePercent(holding.stampDutyRatePercent))
    ))) return fail('invalid_data', 'Holdings');
    const transactionIds = new Set<string>();
    for (const [index, transaction] of holdingTxns.entries()) {
      const failTransaction = (field: keyof HoldingTxn, reason: ExcelBackupValidationReason) => fail('invalid_data', 'HoldingTxns', {
        row: Number(holdingTxnRows[index].__rowNum__) + 1,
        field,
        reason,
      });
      if (!validId(transaction.id)) return failTransaction('id', 'missing_value');
      if (transactionIds.has(transaction.id)) return failTransaction('id', 'duplicate_id');
      transactionIds.add(transaction.id);
      if (!accountIds.has(transaction.accountId)) return failTransaction('accountId', 'missing_account');
      const holding = holdingsById.get(transaction.holdingId);
      if (!holding) return failTransaction('holdingId', 'missing_holding');
      if (holding.accountId !== transaction.accountId) return failTransaction('accountId', 'holding_account_mismatch');
      const date = typeof transaction.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(transaction.date)
        ? new Date(`${transaction.date}T00:00:00Z`) : undefined;
      if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== transaction.date) return failTransaction('date', 'invalid_date');
      if (transaction.kind !== 'buy' && transaction.kind !== 'sell') return failTransaction('kind', 'invalid_kind');
      for (const field of ['shares', 'price', 'createdAt', 'quantitySnapshot', 'costPriceSnapshot', 'marketPriceSnapshot', 'balanceSnapshot', 'fee'] as const) {
        const value = transaction[field];
        if (value === undefined && ['quantitySnapshot', 'costPriceSnapshot', 'marketPriceSnapshot', 'balanceSnapshot', 'fee'].includes(field)) continue;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return failTransaction(field, 'invalid_number');
      }
      if (!isValidHoldingTxnTime(transaction.createdAt)) return failTransaction('createdAt', 'invalid_number');
      if (transaction.feeSource !== undefined && transaction.feeSource !== 'auto' && transaction.feeSource !== 'manual') return failTransaction('feeSource', 'invalid_kind');
      if (transaction.executionTime !== undefined && !normalizeLocalTime(transaction.executionTime)) return failTransaction('executionTime', 'invalid_date');
      if (transaction.costPriceSnapshot !== undefined && transaction.quantitySnapshot === undefined) return failTransaction('costPriceSnapshot', 'requires_quantity_snapshot');
      if (transaction.marketPriceSnapshot !== undefined && transaction.quantitySnapshot === undefined) return failTransaction('marketPriceSnapshot', 'requires_quantity_snapshot');
    }
    if (!uniqueIds(products)) return fail('invalid_data', 'Products');
    if (!uniqueIds(planItems)) return fail('invalid_data', 'Plan');
    if (!uniqueIds(planTargets)) return fail('invalid_data', 'PlanTargets');
    if (!uniqueIds(restoredSettings) || !restoredSettings.every(row => validId(row.id))) return fail('invalid_data', 'Settings');
    if (!uniqueIds(exchangeRates) || !exchangeRates.every(rate => (
      validId(rate.id)
      && validId(rate.base)
      && validId(rate.quote)
      && Number.isFinite(rate.rate)
      && rate.rate > 0
      && Number.isFinite(rate.updatedAt)
    ))) return fail('invalid_data', 'ExchangeRates');

    stage = 'restore_failed';
    sheet = undefined;
    await db.transaction('rw', [db.accounts, db.records, db.exchangeRates, db.settings, db.products, db.planItems, db.planTargets, db.holdings, db.holdingTxns, db.dividendStocks, db.priceMonitors], async () => {
      await db.accounts.clear();
      await db.records.clear();
      await db.products.clear();
      await db.planItems.clear();
      await db.planTargets.clear();
      await db.holdings.clear();
      await db.holdingTxns.clear();
      await db.dividendStocks.clear();
      await db.priceMonitors.clear();
      await db.settings.clear();
      await db.exchangeRates.clear();
      if (accounts.length > 0) await db.accounts.bulkAdd(accounts);
      if (records.length > 0) await db.records.bulkAdd(records);
      if (products.length > 0) await db.products.bulkAdd(products);
      if (planItems.length > 0) await db.planItems.bulkAdd(planItems);
      if (planTargets.length > 0) await db.planTargets.bulkAdd(planTargets);
      if (holdings.length > 0) await db.holdings.bulkAdd(holdings);
      if (holdingTxns.length > 0) await db.holdingTxns.bulkAdd(holdingTxns);
      if (dividendStocks.length) await db.dividendStocks.bulkAdd(dividendStocks);
      if (priceMonitors.length) await db.priceMonitors.bulkAdd(priceMonitors);
      if (restoredSettings.length > 0) await db.settings.bulkAdd(restoredSettings);
      else {
        await db.settings.add({
          ...createDefaultSettings(),
          onboardingVersion: CURRENT_ONBOARDING_VERSION,
          dividendWorkbenchInitialized: dividendStocks.length > 0,
          dividendStrategy: 'stocks',
          metalTxnMigrated: !needsLegacyMetalMigration,
        });
      }
      if (exchangeRates.length > 0) await db.exchangeRates.bulkAdd(exchangeRates);
      // Backups written before stored fees carry none; price them from the restored terms.
      if ((await db.settings.get('main'))?.txnFeesMaterialized !== true) await materializeHoldingTxnFees();
    });
    return true;
  } catch (e) {
    console.error('Excel Import failed', e);
    onFailure?.({ code: stage, sheet, detail: describeExcelBackupError(e) });
    return false;
  }
}
