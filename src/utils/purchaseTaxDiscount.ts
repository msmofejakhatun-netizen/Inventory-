/**
 * Unified GST & Discount Calculation Engine for STOQO
 *
 * Single source of truth shared across:
 * 1. Purchase Order (Create, Edit Draft, Add More Items)
 * 2. Receive Order (PO Values vs Actual Supplier Invoice Values + Reconciliation)
 * 3. Supplier Bill Received
 * 4. Purchase Inward
 * 5. Bill Records & Post-Receiving Bill Corrections
 * 6. Backend Validation & API Routes (`server/procurementCore.ts`)
 *
 * NOTE: Keep zero extensionless runtime relative imports so this file executes
 * identically under Vite/TS and native Node.js ESM on Vercel.
 */

export type GstSupplyType = 'INTRA_STATE' | 'INTER_STATE';
export type DiscountType = 'PERCENT' | 'FIXED';
export type RoundOffMode = 'AUTO' | 'MANUAL' | 'NONE';
export type ReceiveInvoicePricingMode = 'USE_PO_VALUES' | 'ACTUAL_SUPPLIER_INVOICE';

export const GST_QUICK_RATES = [0, 2.5, 3, 5, 12, 18, 28] as const;

export interface TaxDiscountLineInput {
  quantity: number;
  rate: number;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  hsnSac?: string;
  supplyType?: GstSupplyType;
}

export interface ComputedTaxDiscountLine {
  quantity: number;
  rate: number;
  grossAmount: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  discountAmount: number;
  taxableAmount: number;
  gstEnabled: boolean;
  gstPercent: number;
  supplyType: GstSupplyType;
  cgstPercent: number;
  sgstPercent: number;
  igstPercent: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  gstAmount: number;
  finalAmount: number;
  taxableUnitCost: number;
  effectiveUnitCost: number;
  hsnSac: string;
}

export interface DocumentTotalsOptions {
  supplyType?: GstSupplyType;
  roundOffMode?: RoundOffMode;
  manualRoundOff?: number;
}

export interface ComputedDocumentTotals {
  supplyType: GstSupplyType;
  totalQuantity: number;
  grossSubtotal: number;
  totalDiscount: number;
  taxableValue: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  totalGst: number;
  exactTotalBeforeRoundOff: number;
  roundOffMode: RoundOffMode;
  roundOff: number;
  finalTotal: number;
}

export interface PoVsInvoiceReconciliation {
  poEstimatedTotal: number;
  actualInvoiceGrossSubtotal: number;
  actualInvoiceTotalDiscount: number;
  actualInvoiceTaxableValue: number;
  actualInvoiceCgstTotal: number;
  actualInvoiceSgstTotal: number;
  actualInvoiceIgstTotal: number;
  actualInvoiceTotalGst: number;
  actualInvoiceRoundOff: number;
  actualInvoiceFinalTotal: number;
  poVsActualDifference: number;
  poVsActualDifferenceAbs: number;
  hasPoVsActualDifference: boolean;
  enteredVendorInvoiceTotal: number;
  vendorTotalVsComputedDifference: number;
  vendorTotalVsComputedDifferenceAbs: number;
  vendorTotalMatchesComputed: boolean;
}

/**
 * Deterministic 2-decimal currency rounding that avoids IEEE-754 half-cent drift
 * (e.g. 1.005 -> 1.01, -0.355 -> -0.36).
 */
export function roundCurrency(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || Object.is(num, -0)) return 0;
  const epsilon = num >= 0 ? 1e-9 : -1e-9;
  const rounded = Math.round((num + epsilon) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Sanitize optional HSN/SAC code to alphanumeric/dash/space up to 20 chars.
 */
export function sanitizeHsnSac(raw?: string | null): string {
  if (!raw) return '';
  return String(raw).trim().replace(/[^a-zA-Z0-9\-/\s]/g, '').slice(0, 20);
}

/**
 * Normalize GstSupplyType with safe Intra-State default.
 */
export function normalizeSupplyType(raw?: string | null): GstSupplyType {
  return String(raw || '').trim().toUpperCase() === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';
}

/**
 * Normalize DiscountType with safe PERCENT default.
 */
export function normalizeDiscountType(raw?: string | null): DiscountType {
  const upper = String(raw || '').trim().toUpperCase();
  return upper === 'FIXED' || upper === 'AMOUNT' || upper === 'FLAT' ? 'FIXED' : 'PERCENT';
}

/**
 * Normalize RoundOffMode.
 */
export function normalizeRoundOffMode(raw?: string | null): RoundOffMode {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'MANUAL') return 'MANUAL';
  if (upper === 'NONE') return 'NONE';
  return 'AUTO';
}

/**
 * Validate line inputs before calculation (shared by frontend & backend).
 */
export function validatePurchaseLineTaxDiscountInput(
  input: TaxDiscountLineInput,
  itemLabel = 'Item'
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const qty = Number(input.quantity);
  const rate = Number(input.rate);

  if (!Number.isFinite(qty) || qty < 0) {
    errors.push(`${itemLabel}: Quantity cannot be negative.`);
  }
  if (!Number.isFinite(rate) || rate < 0) {
    errors.push(`${itemLabel}: Rate cannot be negative.`);
  }

  const grossAmount = Number.isFinite(qty) && Number.isFinite(rate) && qty >= 0 && rate >= 0
    ? roundCurrency(qty * rate)
    : 0;

  if (input.discountEnabled) {
    const discountType = normalizeDiscountType(input.discountType);
    const dVal = Number(input.discountValue ?? 0);
    if (!Number.isFinite(dVal) || dVal < 0) {
      errors.push(`${itemLabel}: Discount value cannot be negative.`);
    } else if (discountType === 'PERCENT' && dVal > 100) {
      errors.push(`${itemLabel}: Discount percentage cannot exceed 100%.`);
    } else if (discountType === 'FIXED' && dVal > grossAmount + 0.005) {
      errors.push(`${itemLabel}: Fixed discount (${dVal.toFixed(2)}) cannot exceed gross amount (${grossAmount.toFixed(2)}).`);
    }
  }

  if (input.gstEnabled) {
    const gPct = Number(input.gstPercent ?? 0);
    if (!Number.isFinite(gPct) || gPct < 0 || gPct > 100) {
      errors.push(`${itemLabel}: GST percentage must be between 0% and 100%.`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Core single-line GST & Discount computation:
 *   Gross Amount   = Qty × Rate
 *   Discount       = DiscountEnabled ? (PERCENT ? Gross × Val / 100 : min(Gross, Val)) : 0
 *   Taxable Amount = Gross - Discount
 *   GST Amount     = GstEnabled ? (Intra: CGST(gst/2) + SGST(gst/2) | Inter: IGST(gst)) : 0
 *   Final Amount   = Taxable Amount + GST Amount
 *
 * Guarantees GST is never applied twice and amounts stay non-negative with 2-decimal precision.
 */
export function computePurchaseLineTaxDiscount(
  input: TaxDiscountLineInput
): ComputedTaxDiscountLine {
  const quantity = Math.max(0, Number.isFinite(Number(input.quantity)) ? Number(input.quantity) : 0);
  const rate = Math.max(0, Number.isFinite(Number(input.rate)) ? Number(input.rate) : 0);
  const supplyType = normalizeSupplyType(input.supplyType);
  const hsnSac = sanitizeHsnSac(input.hsnSac);

  const grossAmount = roundCurrency(quantity * rate);

  const discountEnabled = Boolean(input.discountEnabled);
  const discountType = normalizeDiscountType(input.discountType);
  const rawDiscountVal = Number.isFinite(Number(input.discountValue))
    ? Math.max(0, Number(input.discountValue))
    : 0;

  let discountValue = 0;
  let discountAmount = 0;

  if (discountEnabled && rawDiscountVal > 0 && grossAmount > 0) {
    if (discountType === 'PERCENT') {
      discountValue = Math.min(100, rawDiscountVal);
      discountAmount = roundCurrency((grossAmount * discountValue) / 100);
    } else {
      discountValue = Math.min(grossAmount, rawDiscountVal);
      discountAmount = roundCurrency(discountValue);
    }
    if (discountAmount > grossAmount) {
      discountAmount = grossAmount;
    }
  } else if (discountEnabled) {
    discountValue = discountType === 'PERCENT' ? Math.min(100, rawDiscountVal) : rawDiscountVal;
    discountAmount = 0;
  }

  const taxableAmount = roundCurrency(Math.max(0, grossAmount - discountAmount));

  const gstEnabled = Boolean(input.gstEnabled);
  const rawGstPct = Number.isFinite(Number(input.gstPercent))
    ? Math.max(0, Math.min(100, Number(input.gstPercent)))
    : 0;
  const gstPercent = gstEnabled ? rawGstPct : 0;

  let cgstPercent = 0;
  let sgstPercent = 0;
  let igstPercent = 0;
  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;
  let gstAmount = 0;

  if (gstEnabled && gstPercent > 0 && taxableAmount > 0) {
    if (supplyType === 'INTER_STATE') {
      igstPercent = gstPercent;
      igstAmount = roundCurrency((taxableAmount * igstPercent) / 100);
      gstAmount = igstAmount;
    } else {
      const halfRate = Number((gstPercent / 2).toFixed(4));
      cgstPercent = halfRate;
      sgstPercent = halfRate;
      cgstAmount = roundCurrency((taxableAmount * halfRate) / 100);
      sgstAmount = roundCurrency((taxableAmount * halfRate) / 100);
      gstAmount = roundCurrency(cgstAmount + sgstAmount);
    }
  }

  const finalAmount = roundCurrency(taxableAmount + gstAmount);
  const taxableUnitCost = quantity > 0 ? roundCurrency(taxableAmount / quantity) : roundCurrency(rate);
  const effectiveUnitCost = quantity > 0 ? roundCurrency(finalAmount / quantity) : roundCurrency(rate);

  return {
    quantity,
    rate,
    grossAmount,
    discountEnabled,
    discountType,
    discountValue,
    discountAmount,
    taxableAmount,
    gstEnabled,
    gstPercent,
    supplyType,
    cgstPercent,
    sgstPercent,
    igstPercent,
    cgstAmount,
    sgstAmount,
    igstAmount,
    gstAmount,
    finalAmount,
    taxableUnitCost,
    effectiveUnitCost,
    hsnSac,
  };
}

/**
 * Compute document-level totals across all lines (PO, Receive Order, Supplier Bill, Purchase Inward).
 */
export function computePurchaseDocumentTotals(
  lines: ComputedTaxDiscountLine[],
  options: DocumentTotalsOptions = {}
): ComputedDocumentTotals {
  const supplyType = normalizeSupplyType(options.supplyType);
  const roundOffMode = normalizeRoundOffMode(options.roundOffMode);

  let totalQuantity = 0;
  let grossSubtotal = 0;
  let totalDiscount = 0;
  let taxableValue = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let igstTotal = 0;
  let totalGst = 0;

  for (const line of lines) {
    totalQuantity += Number(line.quantity) || 0;
    grossSubtotal += Number(line.grossAmount) || 0;
    totalDiscount += Number(line.discountAmount) || 0;
    taxableValue += Number(line.taxableAmount) || 0;
    cgstTotal += Number(line.cgstAmount) || 0;
    sgstTotal += Number(line.sgstAmount) || 0;
    igstTotal += Number(line.igstAmount) || 0;
    totalGst += Number(line.gstAmount) || 0;
  }

  totalQuantity = roundCurrency(totalQuantity);
  grossSubtotal = roundCurrency(grossSubtotal);
  totalDiscount = roundCurrency(totalDiscount);
  taxableValue = roundCurrency(taxableValue);
  cgstTotal = roundCurrency(cgstTotal);
  sgstTotal = roundCurrency(sgstTotal);
  igstTotal = roundCurrency(igstTotal);
  totalGst = roundCurrency(cgstTotal + sgstTotal + igstTotal);

  const exactTotalBeforeRoundOff = roundCurrency(taxableValue + totalGst);

  let roundOff = 0;
  let finalTotal = exactTotalBeforeRoundOff;

  if (roundOffMode === 'AUTO') {
    const nearestRupee = Math.round(exactTotalBeforeRoundOff);
    roundOff = roundCurrency(nearestRupee - exactTotalBeforeRoundOff);
    finalTotal = roundCurrency(exactTotalBeforeRoundOff + roundOff);
  } else if (roundOffMode === 'MANUAL') {
    const manualVal = Number(options.manualRoundOff ?? 0);
    roundOff = Number.isFinite(manualVal)
      ? roundCurrency(Math.max(-100, Math.min(100, manualVal)))
      : 0;
    finalTotal = roundCurrency(Math.max(0, exactTotalBeforeRoundOff + roundOff));
  }

  return {
    supplyType,
    totalQuantity,
    grossSubtotal,
    totalDiscount,
    taxableValue,
    cgstTotal,
    sgstTotal,
    igstTotal,
    totalGst,
    exactTotalBeforeRoundOff,
    roundOffMode,
    roundOff,
    finalTotal,
  };
}

/**
 * Convenience helper to compute both lines and totals from raw inputs in one pass.
 */
export function computePurchaseDocumentFromInputs(
  rawLines: TaxDiscountLineInput[],
  options: DocumentTotalsOptions = {}
): { lines: ComputedTaxDiscountLine[]; totals: ComputedDocumentTotals } {
  const supplyType = normalizeSupplyType(options.supplyType);
  const lines = rawLines.map((item) =>
    computePurchaseLineTaxDiscount({
      ...item,
      supplyType: item.supplyType ? normalizeSupplyType(item.supplyType) : supplyType,
    })
  );
  const totals = computePurchaseDocumentTotals(lines, { ...options, supplyType });
  return { lines, totals };
}

/**
 * Deterministic 3-decimal quantity rounding for weight/volume units (Kg, Ltr, etc.).
 */
export function roundQuantity(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || Object.is(num, -0)) return 0;
  const epsilon = num >= 0 ? 1e-9 : -1e-9;
  const rounded = Math.round((num + epsilon) * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export interface ComputedLineWithOverallDiscount extends ComputedTaxDiscountLine {
  overallDiscountShare: number;
}

export interface DocumentTotalsWithOverallDiscountResult {
  lines: ComputedLineWithOverallDiscount[];
  totals: ComputedDocumentTotals;
  itemDiscountTotal: number;
  appliedOverallDiscount: number;
  preOverallTaxableSubtotal: number;
}

/**
 * Computes bill line totals and document totals when an optional overall bill-level
 * discount is applied proportionally across taxable lines BEFORE GST.
 *
 * Keeps each line's `discountAmount` strictly equal to its own item-level discount
 * while recording the distributed bill-level portion in `overallDiscountShare`.
 * Re-opening an edited bill therefore never double-counts the overall discount.
 */
export function computeDocumentTotalsWithOverallDiscount(
  rawLines: TaxDiscountLineInput[],
  options: DocumentTotalsOptions & { overallDiscountAmount?: number } = {}
): DocumentTotalsWithOverallDiscountResult {
  const supplyType = normalizeSupplyType(options.supplyType);
  const roundOffMode = normalizeRoundOffMode(options.roundOffMode);
  const requestedOverallDiscount = roundCurrency(
    Math.max(0, Number.isFinite(Number(options.overallDiscountAmount)) ? Number(options.overallDiscountAmount) : 0)
  );

  // Pass 1: compute baseline lines (item-level discount only, before overall bill discount)
  const baseLines = rawLines.map((item) =>
    computePurchaseLineTaxDiscount({
      ...item,
      supplyType: item.supplyType ? normalizeSupplyType(item.supplyType) : supplyType,
    })
  );

  const preOverallBases = baseLines.map((l) => l.taxableAmount);
  const preOverallTaxableSubtotal = roundCurrency(
    preOverallBases.reduce((sum, val) => sum + val, 0)
  );
  const itemDiscountTotal = roundCurrency(
    baseLines.reduce((sum, l) => sum + l.discountAmount, 0)
  );

  const appliedOverallDiscount =
    requestedOverallDiscount > 0 && preOverallTaxableSubtotal > 0
      ? roundCurrency(Math.min(requestedOverallDiscount, preOverallTaxableSubtotal))
      : 0;

  // Distribute overall discount proportionally; largest base absorbs rounding remainder
  const shares: number[] = baseLines.map(() => 0);
  if (appliedOverallDiscount > 0 && preOverallTaxableSubtotal > 0) {
    let largestIdx = 0;
    for (let i = 1; i < preOverallBases.length; i += 1) {
      if (preOverallBases[i] > preOverallBases[largestIdx]) largestIdx = i;
    }
    let remaining = appliedOverallDiscount;
    for (let i = 0; i < preOverallBases.length; i += 1) {
      if (i === largestIdx) continue;
      const share = Math.min(
        preOverallBases[i],
        roundCurrency((preOverallBases[i] / preOverallTaxableSubtotal) * appliedOverallDiscount)
      );
      shares[i] = share;
      remaining = roundCurrency(remaining - share);
    }
    shares[largestIdx] = Math.min(preOverallBases[largestIdx], Math.max(0, roundCurrency(remaining)));
  }

  // Pass 2: compute GST and final amounts after overall discount share
  const lines: ComputedLineWithOverallDiscount[] = baseLines.map((base, idx) => {
    const share = shares[idx];
    if (share <= 0) {
      return { ...base, overallDiscountShare: 0 };
    }

    const taxableAmount = roundCurrency(Math.max(0, base.taxableAmount - share));
    let cgstAmount = 0;
    let sgstAmount = 0;
    let igstAmount = 0;
    let gstAmount = 0;

    if (base.gstEnabled && base.gstPercent > 0 && taxableAmount > 0) {
      if (supplyType === 'INTER_STATE') {
        igstAmount = roundCurrency((taxableAmount * base.gstPercent) / 100);
        gstAmount = igstAmount;
      } else {
        const halfRate = Number((base.gstPercent / 2).toFixed(4));
        cgstAmount = roundCurrency((taxableAmount * halfRate) / 100);
        sgstAmount = roundCurrency((taxableAmount * halfRate) / 100);
        gstAmount = roundCurrency(cgstAmount + sgstAmount);
      }
    }

    const finalAmount = roundCurrency(taxableAmount + gstAmount);
    const taxableUnitCost = base.quantity > 0 ? roundCurrency(taxableAmount / base.quantity) : roundCurrency(base.rate);
    const effectiveUnitCost = base.quantity > 0 ? roundCurrency(finalAmount / base.quantity) : roundCurrency(base.rate);

    return {
      ...base,
      overallDiscountShare: share,
      taxableAmount,
      cgstAmount,
      sgstAmount,
      igstAmount,
      gstAmount,
      finalAmount,
      taxableUnitCost,
      effectiveUnitCost,
    };
  });

  // Compute document totals cleanly (including appliedOverallDiscount inside totalDiscount)
  let totalQuantity = 0;
  let grossSubtotal = 0;
  let taxableValue = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let igstTotal = 0;

  for (const line of lines) {
    totalQuantity += Number(line.quantity) || 0;
    grossSubtotal += Number(line.grossAmount) || 0;
    taxableValue += Number(line.taxableAmount) || 0;
    cgstTotal += Number(line.cgstAmount) || 0;
    sgstTotal += Number(line.sgstAmount) || 0;
    igstTotal += Number(line.igstAmount) || 0;
  }

  totalQuantity = roundQuantity(totalQuantity);
  grossSubtotal = roundCurrency(grossSubtotal);
  const totalDiscount = roundCurrency(itemDiscountTotal + appliedOverallDiscount);
  taxableValue = roundCurrency(taxableValue);
  cgstTotal = roundCurrency(cgstTotal);
  sgstTotal = roundCurrency(sgstTotal);
  igstTotal = roundCurrency(igstTotal);
  const totalGst = roundCurrency(cgstTotal + sgstTotal + igstTotal);
  const exactTotalBeforeRoundOff = roundCurrency(taxableValue + totalGst);

  let roundOff = 0;
  let finalTotal = exactTotalBeforeRoundOff;
  if (roundOffMode === 'AUTO') {
    const nearestRupee = Math.round(exactTotalBeforeRoundOff);
    roundOff = roundCurrency(nearestRupee - exactTotalBeforeRoundOff);
    finalTotal = roundCurrency(exactTotalBeforeRoundOff + roundOff);
  } else if (roundOffMode === 'MANUAL') {
    const manualVal = Number(options.manualRoundOff ?? 0);
    roundOff = Number.isFinite(manualVal)
      ? roundCurrency(Math.max(-100, Math.min(100, manualVal)))
      : 0;
    finalTotal = roundCurrency(Math.max(0, exactTotalBeforeRoundOff + roundOff));
  }

  return {
    lines,
    totals: {
      supplyType,
      totalQuantity,
      grossSubtotal,
      totalDiscount,
      taxableValue,
      cgstTotal,
      sgstTotal,
      igstTotal,
      totalGst,
      exactTotalBeforeRoundOff,
      roundOffMode,
      roundOff,
      finalTotal,
    },
    itemDiscountTotal,
    appliedOverallDiscount,
    preOverallTaxableSubtotal,
  };
}

/**
 * Compute Receive Order PO vs Actual Supplier Invoice reconciliation summary.
 */
export function computePoVsInvoiceReconciliation(params: {
  poEstimatedTotal: number;
  invoiceTotals: ComputedDocumentTotals;
  enteredVendorInvoiceTotal?: number;
}): PoVsInvoiceReconciliation {
  const poEstimatedTotal = roundCurrency(Math.max(0, Number(params.poEstimatedTotal) || 0));
  const actualInvoiceFinalTotal = roundCurrency(params.invoiceTotals.finalTotal);
  const poVsActualDifference = roundCurrency(actualInvoiceFinalTotal - poEstimatedTotal);
  const poVsActualDifferenceAbs = roundCurrency(Math.abs(poVsActualDifference));

  const enteredVendorInvoiceTotal =
    params.enteredVendorInvoiceTotal !== undefined && Number.isFinite(Number(params.enteredVendorInvoiceTotal))
      ? roundCurrency(Number(params.enteredVendorInvoiceTotal))
      : actualInvoiceFinalTotal;
  const vendorTotalVsComputedDifference = roundCurrency(
    enteredVendorInvoiceTotal - actualInvoiceFinalTotal
  );
  const vendorTotalVsComputedDifferenceAbs = roundCurrency(
    Math.abs(vendorTotalVsComputedDifference)
  );

  return {
    poEstimatedTotal,
    actualInvoiceGrossSubtotal: params.invoiceTotals.grossSubtotal,
    actualInvoiceTotalDiscount: params.invoiceTotals.totalDiscount,
    actualInvoiceTaxableValue: params.invoiceTotals.taxableValue,
    actualInvoiceCgstTotal: params.invoiceTotals.cgstTotal,
    actualInvoiceSgstTotal: params.invoiceTotals.sgstTotal,
    actualInvoiceIgstTotal: params.invoiceTotals.igstTotal,
    actualInvoiceTotalGst: params.invoiceTotals.totalGst,
    actualInvoiceRoundOff: params.invoiceTotals.roundOff,
    actualInvoiceFinalTotal,
    poVsActualDifference,
    poVsActualDifferenceAbs,
    hasPoVsActualDifference: poVsActualDifferenceAbs > 0.01,
    enteredVendorInvoiceTotal,
    vendorTotalVsComputedDifference,
    vendorTotalVsComputedDifferenceAbs,
    vendorTotalMatchesComputed: vendorTotalVsComputedDifferenceAbs <= 0.05,
  };
}

/**
 * Extract legacy-safe tax & discount metadata from any existing historical PurchaseItemRow
 * or PurchaseOrderItem without altering historical totals when new fields are absent.
 */
export function resolveLegacySafeLineTaxDiscount(item: {
  quantity?: number;
  orderedQty?: number;
  receivedQty?: number;
  rate?: number;
  purchaseRate?: number;
  estimatedRate?: number;
  actualRate?: number;
  total?: number;
  amount?: number;
  estimatedAmount?: number;
  grossAmount?: number;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  taxableAmount?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  taxPercent?: number;
  cgstPercent?: number;
  sgstPercent?: number;
  igstPercent?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  igstAmount?: number;
  gstAmount?: number;
  finalAmount?: number;
  hsnSac?: string;
  supplyType?: GstSupplyType;
}, fallbackSupplyType: GstSupplyType = 'INTRA_STATE'): ComputedTaxDiscountLine {
  const qty = Number(item.quantity ?? item.receivedQty ?? item.orderedQty ?? 0) || 0;
  const rate = Number(item.purchaseRate ?? item.actualRate ?? item.rate ?? item.estimatedRate ?? 0) || 0;
  const supplyType = normalizeSupplyType(item.supplyType || fallbackSupplyType);

  const hasExplicitUnifiedFields =
    item.grossAmount !== undefined ||
    item.taxableAmount !== undefined ||
    item.gstEnabled !== undefined ||
    item.discountEnabled !== undefined ||
    item.finalAmount !== undefined;

  if (hasExplicitUnifiedFields) {
    const grossAmount = item.grossAmount !== undefined ? roundCurrency(item.grossAmount) : roundCurrency(qty * rate);
    const discountEnabled = Boolean(item.discountEnabled) || (Number(item.discountAmount) || 0) > 0;
    const discountType = normalizeDiscountType(item.discountType);
    const discountValue = Number(item.discountValue) || 0;
    const discountAmount = item.discountAmount !== undefined ? roundCurrency(item.discountAmount) : 0;
    const taxableAmount =
      item.taxableAmount !== undefined
        ? roundCurrency(item.taxableAmount)
        : roundCurrency(Math.max(0, grossAmount - discountAmount));
    const gstPercent = Number(item.gstPercent ?? item.taxPercent ?? 0) || 0;
    const gstEnabled = item.gstEnabled !== undefined ? Boolean(item.gstEnabled) : gstPercent > 0;

    const cgstAmount = item.cgstAmount !== undefined ? roundCurrency(item.cgstAmount) : 0;
    const sgstAmount = item.sgstAmount !== undefined ? roundCurrency(item.sgstAmount) : 0;
    const igstAmount = item.igstAmount !== undefined ? roundCurrency(item.igstAmount) : 0;
    const gstAmount =
      item.gstAmount !== undefined
        ? roundCurrency(item.gstAmount)
        : roundCurrency(cgstAmount + sgstAmount + igstAmount);
    const finalAmount =
      item.finalAmount !== undefined
        ? roundCurrency(item.finalAmount)
        : item.total !== undefined
        ? roundCurrency(item.total)
        : roundCurrency(taxableAmount + gstAmount);

    return {
      quantity: qty,
      rate,
      grossAmount,
      discountEnabled,
      discountType,
      discountValue,
      discountAmount,
      taxableAmount,
      gstEnabled,
      gstPercent,
      supplyType,
      cgstPercent: Number(item.cgstPercent) || (gstEnabled && supplyType === 'INTRA_STATE' ? Number((gstPercent / 2).toFixed(4)) : 0),
      sgstPercent: Number(item.sgstPercent) || (gstEnabled && supplyType === 'INTRA_STATE' ? Number((gstPercent / 2).toFixed(4)) : 0),
      igstPercent: Number(item.igstPercent) || (gstEnabled && supplyType === 'INTER_STATE' ? gstPercent : 0),
      cgstAmount,
      sgstAmount,
      igstAmount,
      gstAmount,
      finalAmount,
      taxableUnitCost: qty > 0 ? roundCurrency(taxableAmount / qty) : roundCurrency(rate),
      effectiveUnitCost: qty > 0 ? roundCurrency(finalAmount / qty) : roundCurrency(rate),
      hsnSac: sanitizeHsnSac(item.hsnSac),
    };
  }

  // Legacy bill / PO item compatibility (preserves exact historical recorded total)
  const legacyTaxPct = Number(item.taxPercent ?? item.gstPercent ?? 0) || 0;
  const computed = computePurchaseLineTaxDiscount({
    quantity: qty,
    rate,
    discountEnabled: false,
    gstEnabled: legacyTaxPct > 0,
    gstPercent: legacyTaxPct,
    hsnSac: item.hsnSac,
    supplyType,
  });

  const storedFinal =
    item.total !== undefined && Number.isFinite(Number(item.total))
      ? roundCurrency(Number(item.total))
      : item.amount !== undefined && Number.isFinite(Number(item.amount))
      ? roundCurrency(Number(item.amount))
      : item.estimatedAmount !== undefined && Number.isFinite(Number(item.estimatedAmount))
      ? roundCurrency(Number(item.estimatedAmount))
      : computed.finalAmount;

  return {
    ...computed,
    finalAmount: storedFinal,
    effectiveUnitCost: qty > 0 ? roundCurrency(storedFinal / qty) : roundCurrency(rate),
  };
}
