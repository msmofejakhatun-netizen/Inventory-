import type {
  BillVerificationAuditAction,
  BillVerificationAuditEntry,
  PurchaseOrderItem,
  PurchaseOrderStatus,
  PurchaseStockTreatment,
} from '../types';
import {
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  normalizeDiscountType,
  normalizeSupplyType,
  sanitizeHsnSac,
  validatePurchaseLineTaxDiscountInput,
  type ComputedDocumentTotals,
  type ComputedTaxDiscountLine,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from './purchaseTaxDiscount.js';

export const BILL_VERIFICATION_REMOVAL_REASONS = [
  'Supplier did not deliver',
  'Not in actual supplier invoice',
  'Added by mistake',
  'Damaged / Rejected on delivery',
  'Other',
] as const;

export interface VerificationLineRow {
  rowKey: string;
  itemId: string;
  itemName: string;
  unit: string;
  category?: string;
  orderedQty: number;
  previouslyReceivedQty: number;
  newlyReceivedQty: number;
  estimatedRate: number;
  actualRate: number;
  // Original PO estimate reference values (never overwritten)
  poDiscountEnabled: boolean;
  poDiscountType: DiscountType;
  poDiscountValue: number;
  poGstEnabled: boolean;
  poGstPercent: number;
  poHsnSac: string;
  // Actual Supplier Invoice editable values
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
  // Verification Addition / Removal Metadata
  addedDuringBillVerification?: boolean;
  isCustomItem?: boolean;
  createInventoryMaster?: boolean;
  addedReason?: string;
  addedByUid?: string;
  addedByName?: string;
  addedAt?: string;
  removedFromBillVerification?: boolean;
  removalReason?: string;
  removedByUid?: string;
  removedByName?: string;
  removedAt?: string;
}

export interface VerificationComputationResult {
  activeItems: VerificationLineRow[];
  removedItems: VerificationLineRow[];
  addedActiveCount: number;
  removedPoCount: number;
  actualLineByRowKey: Record<string, ComputedTaxDiscountLine>;
  poEstimatedLineByRowKey: Record<string, ComputedTaxDiscountLine>;
  actualTotals: ComputedDocumentTotals;
  poEstimatedTotals: ComputedDocumentTotals;
}

function roundCurrency(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(2));
}

const ZERO_COMPUTED_LINE: ComputedTaxDiscountLine = {
  quantity: 0,
  rate: 0,
  grossAmount: 0,
  discountEnabled: false,
  discountType: 'PERCENT',
  discountValue: 0,
  discountAmount: 0,
  taxableAmount: 0,
  gstEnabled: false,
  gstPercent: 0,
  supplyType: 'INTRA_STATE',
  cgstPercent: 0,
  sgstPercent: 0,
  igstPercent: 0,
  cgstAmount: 0,
  sgstAmount: 0,
  igstAmount: 0,
  gstAmount: 0,
  finalAmount: 0,
  taxableUnitCost: 0,
  effectiveUnitCost: 0,
  hsnSac: '',
};

export function createBillVerificationAuditEntry(params: {
  action: BillVerificationAuditAction;
  itemId: string;
  itemName: string;
  unit: string;
  originalQty: number;
  updatedQty: number;
  reason: string;
  isPoItem: boolean;
  isAddedItem?: boolean;
  isCustomItem?: boolean;
  createInventoryMaster?: boolean;
  actorUid: string;
  actorName: string;
  timestamp?: string;
}): BillVerificationAuditEntry {
  const ts = params.timestamp || new Date().toISOString();
  return {
    id: `bva_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    action: params.action,
    itemId: params.itemId,
    itemName: params.itemName,
    unit: params.unit || 'Unit',
    originalQty: Number(params.originalQty) || 0,
    updatedQty: Number(params.updatedQty) || 0,
    reason: String(params.reason || '').trim(),
    isPoItem: Boolean(params.isPoItem),
    ...(params.isAddedItem !== undefined ? { isAddedItem: Boolean(params.isAddedItem) } : {}),
    ...(params.isCustomItem !== undefined ? { isCustomItem: Boolean(params.isCustomItem) } : {}),
    ...(params.createInventoryMaster !== undefined
      ? { createInventoryMaster: Boolean(params.createInventoryMaster) }
      : {}),
    actorUid: params.actorUid || 'system',
    actorName: params.actorName || 'Authorized User',
    timestamp: ts,
  };
}

/**
 * Resolves whether a verified invoice line posts stock to inventory.
 * Guarantees:
 * 1. Removed or zero-quantity lines NEVER post stock.
 * 2. New custom items only create an inventory master & add stock when explicitly confirmed.
 * 3. Existing inventory items post stock when newlyReceivedQty > 0 and not removed.
 */
export function resolveStockPostEligibility(params: {
  itemId: string;
  newlyReceivedQty: number;
  removedFromBillVerification?: boolean;
  isCustomItem?: boolean;
  createInventoryMaster?: boolean;
  existingStockTreatment?: PurchaseStockTreatment;
}): {
  shouldPostStock: boolean;
  stockTreatment: PurchaseStockTreatment;
  willCreateNewInventoryMaster: boolean;
} {
  const qty = Number(params.newlyReceivedQty) || 0;
  if (params.removedFromBillVerification || qty <= 0) {
    return {
      shouldPostStock: false,
      stockTreatment: 'BILL_RECORD_ONLY',
      willCreateNewInventoryMaster: false,
    };
  }

  const isCustom =
    Boolean(params.isCustomItem) || String(params.itemId || '').startsWith('custom_');

  if (isCustom) {
    if (params.createInventoryMaster === true) {
      return {
        shouldPostStock: true,
        stockTreatment: 'ADD_TO_INVENTORY',
        willCreateNewInventoryMaster: true,
      };
    }
    return {
      shouldPostStock: false,
      stockTreatment: 'BILL_RECORD_ONLY',
      willCreateNewInventoryMaster: false,
    };
  }

  if (params.existingStockTreatment === 'BILL_RECORD_ONLY') {
    return {
      shouldPostStock: false,
      stockTreatment: 'BILL_RECORD_ONLY',
      willCreateNewInventoryMaster: false,
    };
  }

  return {
    shouldPostStock: true,
    stockTreatment: 'ADD_TO_INVENTORY',
    willCreateNewInventoryMaster: false,
  };
}

/**
 * Computes active lines, removed items, per-line GST/Discount, and live Supplier Invoice totals
 * for Receive Order & Supplier Bill Verification.
 * Removed items are excluded from invoice totals and stock updates while PO estimates remain untouched.
 */
export function computeVerificationBreakdown(
  rows: VerificationLineRow[],
  options: {
    actualSupplyType: GstSupplyType;
    roundOffMode: RoundOffMode;
    manualRoundOff: number;
    poSupplyType: GstSupplyType;
    poRoundOffMode?: RoundOffMode;
    poManualRoundOff?: number;
  }
): VerificationComputationResult {
  const actualSupplyType = normalizeSupplyType(options.actualSupplyType);
  const poSupplyType = normalizeSupplyType(options.poSupplyType);

  const activeItems: VerificationLineRow[] = [];
  const removedItems: VerificationLineRow[] = [];
  const actualLineByRowKey: Record<string, ComputedTaxDiscountLine> = {};
  const poEstimatedLineByRowKey: Record<string, ComputedTaxDiscountLine> = {};
  const activeActualLines: ComputedTaxDiscountLine[] = [];
  const poEstimatedLines: ComputedTaxDiscountLine[] = [];

  for (const row of rows) {
    // Original PO Estimate calculation (excludes items added only during bill verification)
    if (row.addedDuringBillVerification) {
      poEstimatedLineByRowKey[row.rowKey] = {
        ...ZERO_COMPUTED_LINE,
        supplyType: poSupplyType,
      };
    } else {
      const poLine = computePurchaseLineTaxDiscount({
        quantity: row.orderedQty,
        rate: row.estimatedRate,
        supplyType: poSupplyType,
        discountEnabled: row.poDiscountEnabled,
        discountType: row.poDiscountType,
        discountValue: row.poDiscountValue,
        gstEnabled: row.poGstEnabled,
        gstPercent: row.poGstPercent,
        hsnSac: row.poHsnSac,
      });
      poEstimatedLineByRowKey[row.rowKey] = poLine;
      poEstimatedLines.push(poLine);
    }

    // Actual Supplier Invoice calculation (excludes removed items cleanly)
    if (row.removedFromBillVerification) {
      removedItems.push(row);
      actualLineByRowKey[row.rowKey] = {
        ...ZERO_COMPUTED_LINE,
        supplyType: actualSupplyType,
      };
    } else {
      activeItems.push(row);
      const actualLine = computePurchaseLineTaxDiscount({
        quantity: row.newlyReceivedQty,
        rate: row.actualRate,
        supplyType: actualSupplyType,
        discountEnabled: row.discountEnabled,
        discountType: row.discountType,
        discountValue: row.discountValue,
        gstEnabled: row.gstEnabled,
        gstPercent: row.gstPercent,
        hsnSac: row.hsnSac,
      });
      actualLineByRowKey[row.rowKey] = actualLine;
      activeActualLines.push(actualLine);
    }
  }

  const actualTotals = computePurchaseDocumentTotals(activeActualLines, {
    supplyType: actualSupplyType,
    roundOffMode: options.roundOffMode,
    manualRoundOff: options.manualRoundOff,
  });

  const poEstimatedTotals = computePurchaseDocumentTotals(poEstimatedLines, {
    supplyType: poSupplyType,
    roundOffMode: options.poRoundOffMode || 'AUTO',
    manualRoundOff: Number(options.poManualRoundOff || 0),
  });

  return {
    activeItems,
    removedItems,
    addedActiveCount: activeItems.filter((r) => Boolean(r.addedDuringBillVerification)).length,
    removedPoCount: removedItems.filter((r) => !r.addedDuringBillVerification).length,
    actualLineByRowKey,
    poEstimatedLineByRowKey,
    actualTotals,
    poEstimatedTotals,
  };
}

export function validateNewVerificationItemInput(params: {
  itemName: string;
  unit: string;
  quantity: number;
  actualRate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac?: string;
  supplyType: GstSupplyType;
}): { valid: boolean; error?: string } {
  if (!String(params.itemName || '').trim()) {
    return { valid: false, error: 'Please enter or select an item name.' };
  }
  if (!String(params.unit || '').trim()) {
    return { valid: false, error: 'Please enter the unit (e.g. Kg, Pcs, Ltr).' };
  }
  if (!Number.isFinite(Number(params.quantity)) || Number(params.quantity) <= 0) {
    return { valid: false, error: 'Quantity received must be greater than 0.' };
  }

  const taxCheck = validatePurchaseLineTaxDiscountInput(
    {
      quantity: Number(params.quantity),
      rate: Number(params.actualRate),
      discountEnabled: params.discountEnabled,
      discountType: normalizeDiscountType(params.discountType),
      discountValue: Number(params.discountValue || 0),
      gstEnabled: params.gstEnabled,
      gstPercent: Number(params.gstPercent || 0),
      hsnSac: sanitizeHsnSac(params.hsnSac),
      supplyType: normalizeSupplyType(params.supplyType),
    },
    params.itemName.trim()
  );

  if (!taxCheck.valid) {
    return { valid: false, error: taxCheck.errors[0] };
  }

  return { valid: true };
}

/**
 * Pure PO item update planner preserving original PO estimates & partial/full receiving rules.
 * - Removed PO items keep orderedQty intact, receive 0 qty now, carry removedFromBillVerification=true
 *   and are NEVER treated as received.
 */
export function planUpdatedPoItemsAfterVerification(params: {
  existingPoItems: PurchaseOrderItem[];
  lineUpdates: Array<{
    itemId: string;
    newlyReceivedQty: number;
    actualRate: number;
    removedFromBillVerification?: boolean;
    removalReason?: string;
    removedByUid?: string;
    removedByName?: string;
    removedAt?: string;
    calc?: ComputedTaxDiscountLine;
  }>;
  currentStatus: PurchaseOrderStatus;
  purchaseId: string;
  billNumber: string;
}): {
  updatedPoItems: PurchaseOrderItem[];
  poStatus: PurchaseOrderStatus;
  totalOrderedAll: number;
  totalReceivedAll: number;
} {
  let totalOrderedAll = 0;
  let totalReceivedAll = 0;

  const updatedPoItems = params.existingPoItems.map((original) => {
    const matched = params.lineUpdates.find((u) => u.itemId === original.itemId);
    const isRemoved = Boolean(matched?.removedFromBillVerification);
    const ordered = Number(original.orderedQty || original.recommendedQuantity || 0) || 0;
    const prevReceived = Number(original.previouslyReceivedQty || original.receivedQty || 0) || 0;
    const newlyReceived = isRemoved ? 0 : Math.max(0, Number(matched?.newlyReceivedQty || 0));
    const totalReceived = Number((prevReceived + newlyReceived).toFixed(2));
    const missing = Number(Math.max(0, ordered - totalReceived).toFixed(2));
    const actualRate = isRemoved
      ? Number(original.actualRate ?? original.estimatedRate ?? 0)
      : Number(matched?.actualRate ?? original.actualRate ?? original.estimatedRate ?? 0);
    const prevActualAmount = Number(original.actualAmount || 0);
    const actualAmount =
      !isRemoved && matched?.calc
        ? roundCurrency(prevActualAmount + matched.calc.finalAmount)
        : !isRemoved && newlyReceived > 0
        ? roundCurrency(prevActualAmount + newlyReceived * actualRate)
        : prevActualAmount;

    totalOrderedAll += ordered;
    totalReceivedAll += totalReceived;

    const itemStatus: 'RECEIVED' | 'PARTIALLY_RECEIVED' | 'MISSING' =
      totalReceived >= ordered
        ? 'RECEIVED'
        : totalReceived > 0
        ? 'PARTIALLY_RECEIVED'
        : 'MISSING';

    return {
      ...original,
      orderedQty: ordered,
      recommendedQuantity: ordered,
      receivedQty: totalReceived,
      missingQty: missing,
      previouslyReceivedQty: totalReceived,
      actualRate,
      actualAmount,
      ...(matched?.calc && !isRemoved
        ? {
            actualDiscountEnabled: matched.calc.discountEnabled,
            actualDiscountType: matched.calc.discountType,
            actualDiscountValue: matched.calc.discountValue,
            actualDiscountAmount: matched.calc.discountAmount,
            actualTaxableAmount: matched.calc.taxableAmount,
            actualGstEnabled: matched.calc.gstEnabled,
            actualGstPercent: matched.calc.gstPercent,
            actualCgstAmount: matched.calc.cgstAmount,
            actualSgstAmount: matched.calc.sgstAmount,
            actualIgstAmount: matched.calc.igstAmount,
            actualGstAmount: matched.calc.gstAmount,
            actualHsnSac: matched.calc.hsnSac,
            actualFinalAmount: matched.calc.finalAmount,
          }
        : {}),
      ...(isRemoved
        ? {
            removedFromBillVerification: true,
            removalReason: matched?.removalReason || 'Removed from supplier bill verification',
            removedAt: matched?.removedAt || new Date().toISOString(),
            removedByUid: matched?.removedByUid || '',
            removedByName: matched?.removedByName || '',
            removedOnPurchaseId: params.purchaseId,
            removedOnBillNumber: params.billNumber,
          }
        : newlyReceived > 0 && original.removedFromBillVerification
        ? {
            removedFromBillVerification: false,
          }
        : {}),
      itemStatus,
    };
  });

  const poStatus: PurchaseOrderStatus =
    totalReceivedAll >= totalOrderedAll && totalOrderedAll > 0
      ? 'RECEIVED'
      : totalReceivedAll > 0
      ? 'PARTIALLY_RECEIVED'
      : params.currentStatus;

  return {
    updatedPoItems,
    poStatus,
    totalOrderedAll,
    totalReceivedAll,
  };
}
