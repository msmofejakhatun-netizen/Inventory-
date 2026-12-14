import {
  GstSupplyType,
  Item,
  Purchase,
  PurchaseBillSource,
  PurchaseItemRow,
  PurchaseStockTreatment,
} from '../types';
import {
  formatDateKeyReadable,
  getLocalDateKey,
  isValidCalendarDateKey,
  resolveSafeTimeZone,
  shiftDateKey,
} from './issueManagement';
import {
  normalizeSupplyType,
  resolveLegacySafeLineTaxDiscount,
} from './purchaseTaxDiscount';

export type BillDatePreset =
  | 'ALL'
  | 'TODAY'
  | 'YESTERDAY'
  | 'LAST_7_DAYS'
  | 'THIS_MONTH'
  | 'CUSTOM';

export type BillSourceFilter = 'ALL' | PurchaseBillSource;

export type BillTreatmentFilter = 'ALL' | 'STOCK_ONLY' | 'NON_STOCK_ONLY' | 'MIXED';

export interface BillDateRange {
  preset: BillDatePreset;
  startDateKey: string | null; // YYYY-MM-DD inclusive
  endDateKey: string | null; // YYYY-MM-DD inclusive
  label: string;
}

export interface BillFinancialBreakdown {
  stockSubtotal: number;
  nonStockSubtotal: number;
  itemsSubtotal: number;
  grossSubtotal: number;
  totalDiscount: number;
  taxableValue: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  totalGst: number;
  roundOff: number;
  supplyType: GstSupplyType;
  hasUnifiedTaxDiscount: boolean;
  taxAmount: number;
  grandTotal: number;
  stockItemsCount: number;
  nonStockItemsCount: number;
  customItemsCount: number;
  treatmentKind: 'STOCK_ONLY' | 'NON_STOCK_ONLY' | 'MIXED';
  poEstimatedTotal?: number;
  poVsActualDifference?: number;
}

export interface BillRecordsDashboardSummary {
  totalBills: number;
  totalPurchaseAmount: number;
  totalVendors: number;
  thisMonthBillsCount: number;
  thisMonthTotalAmount: number;
  stockPurchasesTotal: number;
  nonStockPurchasesTotal: number;
  overallPurchaseTotal: number;
  taxRecordedTotal: number;
  totalDiscountRecorded: number;
  totalGstRecorded: number;
  poBillsCount: number;
  inwardBillsCount: number;
}

export const COMMON_INWARD_UNITS: readonly string[] = [
  'Kg',
  'g',
  'Ltr',
  'ml',
  'Pcs',
  'Box',
  'Pack',
  'Bottle',
  'Tin',
  'Dozen',
  'Jar',
  'Bag',
  'Tray',
];

function roundCurrency(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(2));
}

export function normalizeItemNameForMatch(name: string | null | undefined): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Checks whether a candidate custom item name matches any existing inventory item (case-insensitive).
 * Prioritizes active items first, then archived/inactive items so duplicates are never silently created.
 */
export function findMatchingInventoryItemByName(
  candidateName: string,
  items: Item[]
): Item | null {
  const normalizedTarget = normalizeItemNameForMatch(candidateName);
  if (!normalizedTarget) return null;

  let inactiveMatch: Item | null = null;
  for (const item of items) {
    if (!item?.id) continue;
    if (normalizeItemNameForMatch(item.name) === normalizedTarget) {
      const isInactive = String(item.status ?? 'active').trim().toLowerCase() === 'inactive';
      if (!isInactive) {
        return item;
      }
      if (!inactiveMatch) {
        inactiveMatch = item;
      }
    }
  }
  return inactiveMatch;
}

/**
 * Resolves the canonical stock treatment for a purchase line item.
 * Defaults legacy line items (recorded before this enhancement) to 'ADD_TO_INVENTORY'.
 */
export function getBillItemStockTreatment(
  item: Pick<PurchaseItemRow, 'stockTreatment'> | null | undefined
): PurchaseStockTreatment {
  return item?.stockTreatment === 'BILL_RECORD_ONLY'
    ? 'BILL_RECORD_ONLY'
    : 'ADD_TO_INVENTORY';
}

/**
 * Resolves whether a bill originated from a Purchase Order or direct Purchase Inward.
 * Safe across all legacy and new records.
 */
export function resolveBillSource(
  bill: Pick<Purchase, 'source' | 'poId' | 'poNumber'> | null | undefined
): PurchaseBillSource {
  if (!bill) return 'PURCHASE_INWARD';
  if (bill.source === 'PURCHASE_ORDER' || Boolean(bill.poId || bill.poNumber)) {
    return 'PURCHASE_ORDER';
  }
  return 'PURCHASE_INWARD';
}

/**
 * Normalizes a bill's Invoice Date (`billDate`) to `YYYY-MM-DD`.
 * Falls back cleanly to `createdAt` in restaurant timezone only if `billDate` is missing/invalid.
 */
export function normalizeBillDateKey(
  bill: Pick<Purchase, 'billDate' | 'createdAt'> | null | undefined,
  timeZone?: string | null
): string {
  const tz = resolveSafeTimeZone(timeZone);
  const raw = String(bill?.billDate || '').trim();
  if (isValidCalendarDateKey(raw)) {
    return raw;
  }
  // Support ISO timestamps accidentally stored in billDate
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw) && isValidCalendarDateKey(raw.slice(0, 10))) {
    return raw.slice(0, 10);
  }
  if (bill?.createdAt) {
    return getLocalDateKey(bill.createdAt, tz);
  }
  return getLocalDateKey(new Date(), tz);
}

/**
 * Deduplicates Purchase documents strictly so every bill is displayed once even across
 * multiple Firestore listeners, legacy fields, or reopened POs.
 */
export function deduplicateBills(
  bills: Purchase[],
  timeZone?: string | null
): Purchase[] {
  const byId = new Map<string, Purchase>();
  const seenReceiveSubmissionKeys = new Set<string>();

  for (const bill of bills) {
    if (!bill || !bill.id) continue;

    // Guard against duplicate PO receive submission IDs if ever present
    if (bill.poId && bill.receiveSubmissionId) {
      const recKey = `${bill.poId}::${bill.receiveSubmissionId}`;
      if (seenReceiveSubmissionKeys.has(recKey) && !byId.has(bill.id)) {
        continue;
      }
      seenReceiveSubmissionKeys.add(recKey);
    }

    const existing = byId.get(bill.id);
    if (!existing) {
      byId.set(bill.id, bill);
    } else {
      const existingUpdated = existing.updatedAt || existing.createdAt || '';
      const nextUpdated = bill.updatedAt || bill.createdAt || '';
      if (nextUpdated >= existingUpdated) {
        byId.set(bill.id, bill);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const dateA = normalizeBillDateKey(a, timeZone);
    const dateB = normalizeBillDateKey(b, timeZone);
    const dateCmp = dateB.localeCompare(dateA);
    if (dateCmp !== 0) return dateCmp;
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  });
}

/**
 * Computes stock vs non-stock breakdown, unified GST & discount figures, round-off,
 * and final total while faithfully preserving all legacy historical bills untouched.
 */
export function computeBillFinancialBreakdown(bill: Purchase): BillFinancialBreakdown {
  const items = Array.isArray(bill.items) ? bill.items : [];
  const supplyType = normalizeSupplyType(bill.supplyType);

  const hasUnifiedTaxDiscount =
    bill.grossSubtotal !== undefined ||
    bill.totalDiscount !== undefined ||
    bill.taxableValue !== undefined ||
    bill.totalGst !== undefined ||
    bill.cgstTotal !== undefined ||
    bill.sgstTotal !== undefined ||
    bill.igstTotal !== undefined ||
    bill.roundOff !== undefined ||
    items.some(
      (r) =>
        r.finalAmount !== undefined ||
        r.gstEnabled !== undefined ||
        r.discountEnabled !== undefined ||
        r.taxableAmount !== undefined
    );

  let stockSubtotal = 0;
  let nonStockSubtotal = 0;
  let grossSubtotal = 0;
  let totalDiscount = 0;
  let taxableValue = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let igstTotal = 0;
  let totalGst = 0;
  let stockItemsCount = 0;
  let nonStockItemsCount = 0;
  let customItemsCount = 0;

  if (items.length > 0) {
    for (const row of items) {
      if (row.isCustomItem) {
        customItemsCount += 1;
      }

      if (hasUnifiedTaxDiscount) {
        const calc = resolveLegacySafeLineTaxDiscount(row, supplyType);
        grossSubtotal = roundCurrency(grossSubtotal + calc.grossAmount);
        totalDiscount = roundCurrency(totalDiscount + calc.discountAmount);
        taxableValue = roundCurrency(taxableValue + calc.taxableAmount);
        cgstTotal = roundCurrency(cgstTotal + calc.cgstAmount);
        sgstTotal = roundCurrency(sgstTotal + calc.sgstAmount);
        igstTotal = roundCurrency(igstTotal + calc.igstAmount);
        totalGst = roundCurrency(totalGst + calc.gstAmount);

        if (getBillItemStockTreatment(row) === 'BILL_RECORD_ONLY') {
          nonStockSubtotal = roundCurrency(nonStockSubtotal + calc.finalAmount);
          nonStockItemsCount += 1;
        } else {
          stockSubtotal = roundCurrency(stockSubtotal + calc.finalAmount);
          stockItemsCount += 1;
        }
      } else {
        const qty = Number(row.quantity) || 0;
        const rate = Number(row.purchaseRate ?? row.rate ?? 0) || 0;
        const computedLine = roundCurrency(qty * rate);
        const lineTotal =
          row.total !== undefined && row.total !== null && Number.isFinite(Number(row.total))
            ? roundCurrency(Number(row.total))
            : row.amount !== undefined && row.amount !== null && Number.isFinite(Number(row.amount))
            ? roundCurrency(Number(row.amount))
            : computedLine;

        grossSubtotal = roundCurrency(grossSubtotal + lineTotal);
        taxableValue = roundCurrency(taxableValue + lineTotal);

        if (getBillItemStockTreatment(row) === 'BILL_RECORD_ONLY') {
          nonStockSubtotal = roundCurrency(nonStockSubtotal + lineTotal);
          nonStockItemsCount += 1;
        } else {
          stockSubtotal = roundCurrency(stockSubtotal + lineTotal);
          stockItemsCount += 1;
        }
      }
    }
  } else {
    // Legacy header-only bill fallback
    const savedStock = Number(bill.stockPurchaseSubtotal);
    const savedNonStock = Number(bill.nonStockPurchaseSubtotal);
    if (Number.isFinite(savedStock) || Number.isFinite(savedNonStock)) {
      stockSubtotal = Number.isFinite(savedStock) ? roundCurrency(savedStock) : 0;
      nonStockSubtotal = Number.isFinite(savedNonStock) ? roundCurrency(savedNonStock) : 0;
    } else {
      stockSubtotal = roundCurrency(
        Number(bill.subtotalAmount ?? bill.totalAmount ?? bill.netAmount ?? 0)
      );
    }
    grossSubtotal = roundCurrency(
      bill.grossSubtotal !== undefined ? Number(bill.grossSubtotal) : stockSubtotal + nonStockSubtotal
    );
    totalDiscount = roundCurrency(Number(bill.totalDiscount) || 0);
    taxableValue = roundCurrency(
      bill.taxableValue !== undefined ? Number(bill.taxableValue) : grossSubtotal - totalDiscount
    );
    cgstTotal = roundCurrency(Number(bill.cgstTotal) || 0);
    sgstTotal = roundCurrency(Number(bill.sgstTotal) || 0);
    igstTotal = roundCurrency(Number(bill.igstTotal) || 0);
    totalGst = roundCurrency(
      bill.totalGst !== undefined ? Number(bill.totalGst) : Number(bill.taxAmount) || 0
    );
  }

  const itemsSubtotal = roundCurrency(stockSubtotal + nonStockSubtotal);

  if (hasUnifiedTaxDiscount) {
    if (bill.grossSubtotal !== undefined && Number.isFinite(Number(bill.grossSubtotal))) {
      grossSubtotal = roundCurrency(Number(bill.grossSubtotal));
    }
    if (bill.totalDiscount !== undefined && Number.isFinite(Number(bill.totalDiscount))) {
      totalDiscount = roundCurrency(Number(bill.totalDiscount));
    }
    if (bill.taxableValue !== undefined && Number.isFinite(Number(bill.taxableValue))) {
      taxableValue = roundCurrency(Number(bill.taxableValue));
    }
    if (bill.cgstTotal !== undefined && Number.isFinite(Number(bill.cgstTotal))) {
      cgstTotal = roundCurrency(Number(bill.cgstTotal));
    }
    if (bill.sgstTotal !== undefined && Number.isFinite(Number(bill.sgstTotal))) {
      sgstTotal = roundCurrency(Number(bill.sgstTotal));
    }
    if (bill.igstTotal !== undefined && Number.isFinite(Number(bill.igstTotal))) {
      igstTotal = roundCurrency(Number(bill.igstTotal));
    }
    if (bill.totalGst !== undefined && Number.isFinite(Number(bill.totalGst))) {
      totalGst = roundCurrency(Number(bill.totalGst));
    }
  } else {
    const legacyTax = Math.max(0, roundCurrency(Number(bill.taxAmount) || 0));
    totalGst = legacyTax;
    if (legacyTax > 0) {
      if (supplyType === 'INTER_STATE') {
        igstTotal = legacyTax;
        cgstTotal = 0;
        sgstTotal = 0;
      } else {
        cgstTotal = roundCurrency(legacyTax / 2);
        sgstTotal = roundCurrency(legacyTax - cgstTotal);
        igstTotal = 0;
      }
    }
  }

  const taxAmount = Math.max(0, roundCurrency(totalGst));
  const roundOff =
    bill.roundOff !== undefined && Number.isFinite(Number(bill.roundOff))
      ? roundCurrency(Number(bill.roundOff))
      : 0;

  // Preserve historical netAmount/totalAmount when present (e.g. legacy tax-inclusive bills or rounded totals)
  const rawNet = Number(bill.netAmount);
  const rawTotal = Number(bill.totalAmount);
  const computedFinal = hasUnifiedTaxDiscount
    ? roundCurrency(taxableValue + totalGst + roundOff)
    : roundCurrency(itemsSubtotal + taxAmount);

  const grandTotal =
    Number.isFinite(rawNet) && rawNet > 0
      ? roundCurrency(rawNet)
      : Number.isFinite(rawTotal) && rawTotal > 0
      ? roundCurrency(rawTotal)
      : computedFinal;

  const treatmentKind: BillFinancialBreakdown['treatmentKind'] =
    nonStockItemsCount > 0 && stockItemsCount > 0
      ? 'MIXED'
      : nonStockItemsCount > 0 || (stockSubtotal === 0 && nonStockSubtotal > 0)
      ? 'NON_STOCK_ONLY'
      : 'STOCK_ONLY';

  const poEstimatedTotal =
    bill.poEstimatedTotal !== undefined && Number.isFinite(Number(bill.poEstimatedTotal))
      ? roundCurrency(Number(bill.poEstimatedTotal))
      : undefined;
  const poVsActualDifference =
    bill.poVsActualDifference !== undefined && Number.isFinite(Number(bill.poVsActualDifference))
      ? roundCurrency(Number(bill.poVsActualDifference))
      : poEstimatedTotal !== undefined
      ? roundCurrency(grandTotal - poEstimatedTotal)
      : undefined;

  return {
    stockSubtotal,
    nonStockSubtotal,
    itemsSubtotal,
    grossSubtotal,
    totalDiscount,
    taxableValue,
    cgstTotal,
    sgstTotal,
    igstTotal,
    totalGst,
    roundOff,
    supplyType,
    hasUnifiedTaxDiscount,
    taxAmount,
    grandTotal,
    stockItemsCount,
    nonStockItemsCount,
    customItemsCount,
    treatmentKind,
    poEstimatedTotal,
    poVsActualDifference,
  };
}

/**
 * Resolves inclusive YYYY-MM-DD bounds for Bill Records date filters.
 */
export function getBillDateRangeBounds(
  preset: BillDatePreset,
  timeZone?: string | null,
  customFrom?: string,
  customTo?: string,
  referenceDate: Date = new Date()
): BillDateRange {
  const tz = resolveSafeTimeZone(timeZone);
  const todayKey = getLocalDateKey(referenceDate, tz);

  if (preset === 'ALL') {
    return {
      preset: 'ALL',
      startDateKey: null,
      endDateKey: null,
      label: 'All Bills (All Dates)',
    };
  }

  if (preset === 'TODAY') {
    return {
      preset: 'TODAY',
      startDateKey: todayKey,
      endDateKey: todayKey,
      label: `Today (${formatDateKeyReadable(todayKey)})`,
    };
  }

  if (preset === 'YESTERDAY') {
    const yesterdayKey = shiftDateKey(todayKey, -1);
    return {
      preset: 'YESTERDAY',
      startDateKey: yesterdayKey,
      endDateKey: yesterdayKey,
      label: `Yesterday (${formatDateKeyReadable(yesterdayKey)})`,
    };
  }

  if (preset === 'LAST_7_DAYS') {
    const startKey = shiftDateKey(todayKey, -6);
    return {
      preset: 'LAST_7_DAYS',
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `Last 7 Days (${formatDateKeyReadable(startKey)} – ${formatDateKeyReadable(todayKey)})`,
    };
  }

  if (preset === 'THIS_MONTH') {
    const monthStart = `${todayKey.slice(0, 7)}-01`;
    return {
      preset: 'THIS_MONTH',
      startDateKey: monthStart,
      endDateKey: todayKey,
      label: `This Month (${formatDateKeyReadable(monthStart)} – ${formatDateKeyReadable(todayKey)})`,
    };
  }

  // CUSTOM
  const cleanFrom = (customFrom || '').trim();
  const cleanTo = (customTo || '').trim();
  const validFrom = isValidCalendarDateKey(cleanFrom) ? cleanFrom : null;
  const validTo = isValidCalendarDateKey(cleanTo) ? cleanTo : null;

  if (validFrom && validTo) {
    const startDateKey = validFrom <= validTo ? validFrom : validTo;
    const endDateKey = validFrom <= validTo ? validTo : validFrom;
    return {
      preset: 'CUSTOM',
      startDateKey,
      endDateKey,
      label:
        startDateKey === endDateKey
          ? formatDateKeyReadable(startDateKey)
          : `${formatDateKeyReadable(startDateKey)} – ${formatDateKeyReadable(endDateKey)}`,
    };
  }

  if (validFrom) {
    return {
      preset: 'CUSTOM',
      startDateKey: validFrom,
      endDateKey: null,
      label: `From ${formatDateKeyReadable(validFrom)}`,
    };
  }

  if (validTo) {
    return {
      preset: 'CUSTOM',
      startDateKey: null,
      endDateKey: validTo,
      label: `Up to ${formatDateKeyReadable(validTo)}`,
    };
  }

  return {
    preset: 'CUSTOM',
    startDateKey: null,
    endDateKey: null,
    label: 'Custom Date Range',
  };
}

/**
 * Filters bills by Invoice Date range, source, stock treatment, and text search
 * (matches Bill Number, PO Number, Vendor Name, or any Item Name on the bill).
 */
export function filterBills(params: {
  bills: Purchase[];
  searchQuery?: string;
  sourceFilter?: BillSourceFilter;
  treatmentFilter?: BillTreatmentFilter;
  dateRange?: BillDateRange;
  timeZone?: string | null;
}): Purchase[] {
  const {
    bills,
    searchQuery = '',
    sourceFilter = 'ALL',
    treatmentFilter = 'ALL',
    dateRange,
    timeZone,
  } = params;

  const q = searchQuery.trim().toLowerCase();

  return bills.filter((bill) => {
    if (sourceFilter !== 'ALL' && resolveBillSource(bill) !== sourceFilter) {
      return false;
    }

    if (treatmentFilter !== 'ALL') {
      const breakdown = computeBillFinancialBreakdown(bill);
      if (breakdown.treatmentKind !== treatmentFilter) {
        return false;
      }
    }

    if (dateRange && (dateRange.startDateKey || dateRange.endDateKey)) {
      const billDateKey = normalizeBillDateKey(bill, timeZone);
      if (dateRange.startDateKey && billDateKey < dateRange.startDateKey) {
        return false;
      }
      if (dateRange.endDateKey && billDateKey > dateRange.endDateKey) {
        return false;
      }
    }

    if (q) {
      const billNoMatch = (bill.billNumber || '').toLowerCase().includes(q);
      const poNoMatch = (bill.poNumber || '').toLowerCase().includes(q);
      const vendorMatch = (bill.vendorName || '').toLowerCase().includes(q);
      const itemMatch = Array.isArray(bill.items)
        ? bill.items.some((it) => (it.itemName || '').toLowerCase().includes(q))
        : false;
      if (!billNoMatch && !poNoMatch && !vendorMatch && !itemMatch) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Computes dashboard KPI metrics and monthly/filtered Stock vs Non-Stock totals
 * with zero double-counting.
 */
export function computeBillRecordsDashboardSummary(params: {
  allBills: Purchase[];
  filteredBills: Purchase[];
  timeZone?: string | null;
  referenceDate?: Date;
}): BillRecordsDashboardSummary {
  const { allBills, filteredBills, timeZone, referenceDate = new Date() } = params;
  const tz = resolveSafeTimeZone(timeZone);
  const currentMonthPrefix = getLocalDateKey(referenceDate, tz).slice(0, 7); // YYYY-MM

  let totalPurchaseAmount = 0;
  let stockPurchasesTotal = 0;
  let nonStockPurchasesTotal = 0;
  let taxRecordedTotal = 0;
  let totalDiscountRecorded = 0;
  let totalGstRecorded = 0;
  let poBillsCount = 0;
  let inwardBillsCount = 0;
  const vendorKeys = new Set<string>();

  for (const bill of filteredBills) {
    const breakdown = computeBillFinancialBreakdown(bill);
    totalPurchaseAmount = roundCurrency(totalPurchaseAmount + breakdown.grandTotal);
    taxRecordedTotal = roundCurrency(taxRecordedTotal + breakdown.taxAmount);
    totalDiscountRecorded = roundCurrency(totalDiscountRecorded + breakdown.totalDiscount);
    totalGstRecorded = roundCurrency(totalGstRecorded + breakdown.totalGst);

    if (breakdown.itemsSubtotal > 0) {
      // Allocate cleanly against grandTotal when historical tax or round-off was present
      if (Math.abs(breakdown.grandTotal - breakdown.itemsSubtotal) <= 0.02) {
        stockPurchasesTotal = roundCurrency(stockPurchasesTotal + breakdown.stockSubtotal);
        nonStockPurchasesTotal = roundCurrency(nonStockPurchasesTotal + breakdown.nonStockSubtotal);
      } else {
        const stockShare = breakdown.stockSubtotal / breakdown.itemsSubtotal;
        const allocatedStock = roundCurrency(breakdown.grandTotal * stockShare);
        const allocatedNonStock = roundCurrency(breakdown.grandTotal - allocatedStock);
        stockPurchasesTotal = roundCurrency(stockPurchasesTotal + allocatedStock);
        nonStockPurchasesTotal = roundCurrency(nonStockPurchasesTotal + allocatedNonStock);
      }
    } else {
      if (breakdown.treatmentKind === 'NON_STOCK_ONLY') {
        nonStockPurchasesTotal = roundCurrency(nonStockPurchasesTotal + breakdown.grandTotal);
      } else {
        stockPurchasesTotal = roundCurrency(stockPurchasesTotal + breakdown.grandTotal);
      }
    }

    if (resolveBillSource(bill) === 'PURCHASE_ORDER') {
      poBillsCount += 1;
    } else {
      inwardBillsCount += 1;
    }

    const vKey =
      (bill.vendorId || '').trim() ||
      (bill.vendorName || '').trim().toLowerCase();
    if (vKey) {
      vendorKeys.add(vKey);
    }
  }

  let thisMonthBillsCount = 0;
  let thisMonthTotalAmount = 0;
  for (const bill of allBills) {
    const dateKey = normalizeBillDateKey(bill, tz);
    if (dateKey.startsWith(currentMonthPrefix)) {
      thisMonthBillsCount += 1;
      const breakdown = computeBillFinancialBreakdown(bill);
      thisMonthTotalAmount = roundCurrency(thisMonthTotalAmount + breakdown.grandTotal);
    }
  }

  return {
    totalBills: filteredBills.length,
    totalPurchaseAmount,
    totalVendors: vendorKeys.size,
    thisMonthBillsCount,
    thisMonthTotalAmount,
    stockPurchasesTotal,
    nonStockPurchasesTotal,
    overallPurchaseTotal: roundCurrency(stockPurchasesTotal + nonStockPurchasesTotal),
    taxRecordedTotal,
    totalDiscountRecorded,
    totalGstRecorded,
    poBillsCount,
    inwardBillsCount,
  };
}
