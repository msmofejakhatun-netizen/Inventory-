import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import type {
  BillCorrectionRecord,
  DiscountType,
  GstSupplyType,
  IssueCorrectionRecord,
  Purchase,
  PurchaseOrder,
  PurchaseOrderRevisionEntry,
  PurchaseStockTreatment,
  RoundOffMode,
} from '../types';
import type { IssueEditLineInput, IssueEditPlanResult } from '../utils/issueCorrection';
import {
  computePoVsInvoiceReconciliation,
  computePurchaseDocumentFromInputs,
  normalizeDiscountType,
  normalizeRoundOffMode,
  normalizeSupplyType,
  sanitizeHsnSac,
  validatePurchaseLineTaxDiscountInput,
  type ComputedDocumentTotals,
  type ComputedTaxDiscountLine,
  type PoVsInvoiceReconciliation,
  type TaxDiscountLineInput,
} from '../utils/purchaseTaxDiscount';

async function getBearerToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to perform this action.');
  }
  return user.getIdToken();
}

export interface AddPoItemPayload {
  itemId?: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  estimatedRate: number;
  hsnSac?: string;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  isCustomItem?: boolean;
  primaryVendorId?: string;
  category?: string;
}

export interface AddItemsToPoRequest {
  restaurantId: string;
  poId: string;
  items: AddPoItemPayload[];
  confirmPartialPoAddition?: boolean;
  note?: string;
}

export interface AddItemsToPoResponse {
  ok: true;
  purchaseOrder: PurchaseOrder;
  revision: PurchaseOrderRevisionEntry;
}

export async function addItemsToPurchaseOrderApi(
  payload: AddItemsToPoRequest
): Promise<AddItemsToPoResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/procurement/po-add-items', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || 'Failed to add items to Purchase Order.') as Error & {
      code?: string;
      mismatchedItems?: Array<{ itemId: string; itemName: string; primaryVendorId: string }>;
    };
    err.code = data?.code;
    err.mismatchedItems = data?.mismatchedItems;
    throw err;
  }

  return data as AddItemsToPoResponse;
}

export interface ValidatePurchaseCalculationsRequest {
  restaurantId: string;
  supplyType: GstSupplyType;
  roundOffMode: RoundOffMode;
  manualRoundOff?: number;
  poEstimatedTotal?: number;
  vendorInvoiceTotal?: number;
  items: Array<
    TaxDiscountLineInput & {
      itemName?: string;
    }
  >;
  removedItems?: Array<{
    itemId: string;
    itemName: string;
    removalReason: string;
  }>;
}

export interface ValidatePurchaseCalculationsResponse {
  ok: true;
  validatedBy: 'SERVER' | 'CLIENT_FALLBACK';
  lines: ComputedTaxDiscountLine[];
  totals: ComputedDocumentTotals;
  reconciliation: PoVsInvoiceReconciliation | null;
}

/**
 * Validates GST, discount, taxable value, CGST/SGST/IGST, round-off, and PO-vs-Actual
 * totals on the authoritative backend (`/api/procurement/validate-bill`).
 * Always runs identical validation locally first to catch input errors instantly.
 */
export async function validatePurchaseCalculationsApi(
  payload: ValidatePurchaseCalculationsRequest
): Promise<ValidatePurchaseCalculationsResponse> {
  const supplyType = normalizeSupplyType(payload.supplyType);
  const roundOffMode = normalizeRoundOffMode(payload.roundOffMode);

  // Instant local check using identical shared engine
  for (let i = 0; i < payload.items.length; i += 1) {
    const row = payload.items[i];
    const check = validatePurchaseLineTaxDiscountInput(
      { ...row, supplyType },
      row.itemName || `Item #${i + 1}`
    );
    if (!check.valid) {
      throw new Error(check.errors[0]);
    }
  }

  if (Array.isArray(payload.removedItems)) {
    for (const rem of payload.removedItems) {
      if (!String(rem?.removalReason || '').trim()) {
        throw new Error(`${rem?.itemName || 'Removed item'}: Removal reason is required.`);
      }
    }
  }

  try {
    const token = await getBearerToken();
    const res = await fetch('/api/procurement/validate-bill', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...payload,
        supplyType,
        roundOffMode,
        items: payload.items.map((row) => ({
          itemName: row.itemName,
          quantity: Number(row.quantity) || 0,
          rate: Number(row.rate) || 0,
          discountEnabled: Boolean(row.discountEnabled),
          discountType: normalizeDiscountType(row.discountType),
          discountValue: Number(row.discountValue) || 0,
          gstEnabled: Boolean(row.gstEnabled),
          gstPercent: Number(row.gstPercent) || 0,
          hsnSac: sanitizeHsnSac(row.hsnSac),
        })),
        ...(Array.isArray(payload.removedItems) ? { removedItems: payload.removedItems } : {}),
      }),
    });

    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      return {
        ok: true,
        validatedBy: 'SERVER',
        lines: data.lines,
        totals: data.totals,
        reconciliation: data.reconciliation ?? null,
      };
    }

    // Propagate explicit server validation / RBAC rejections (400/401/403/404)
    if (res.status >= 400 && res.status < 500 && data?.error) {
      throw new Error(data.error);
    }
  } catch (err) {
    // Re-throw explicit validation/RBAC errors; only fall back on network/transport unavailability
    if (err instanceof Error && !/Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
      throw err;
    }
  }

  // Deterministic client fallback using exact same unified engine if API route is unreachable offline
  const { lines, totals } = computePurchaseDocumentFromInputs(payload.items, {
    supplyType,
    roundOffMode,
    manualRoundOff: Number(payload.manualRoundOff ?? 0),
  });
  const reconciliation =
    payload.poEstimatedTotal !== undefined || payload.vendorInvoiceTotal !== undefined
      ? computePoVsInvoiceReconciliation({
          poEstimatedTotal: Number(payload.poEstimatedTotal ?? 0),
          invoiceTotals: totals,
          enteredVendorInvoiceTotal:
            payload.vendorInvoiceTotal !== undefined ? Number(payload.vendorInvoiceTotal) : undefined,
        })
      : null;

  return {
    ok: true,
    validatedBy: 'CLIENT_FALLBACK',
    lines,
    totals,
    reconciliation,
  };
}

export interface BillCorrectionItemPayload {
  itemId: string;
  itemName?: string;
  unit?: string;
  quantity: number;
  rate: number;
  hsnSac?: string;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  stockTreatment?: PurchaseStockTreatment;
  isCustomItem?: boolean;
}

export interface ApplyBillCorrectionRequest {
  restaurantId: string;
  billId: string;
  vendorId?: string;
  vendorName?: string;
  billNumber?: string;
  billDate?: string;
  overallDiscountAmount?: number;
  paymentStatus?: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
  paidAmount?: number;
  paymentMode?: string;
  paymentReference?: string;
  notes?: string;
  correctedItems: BillCorrectionItemPayload[];
  supplyType?: GstSupplyType;
  roundOffMode?: RoundOffMode;
  manualRoundOff?: number;
  correctionReason: string;
  confirmCorrection: boolean;
  idempotencyKey: string;
}

export interface ApplyBillCorrectionResponse {
  ok: true;
  idempotentReplay: boolean;
  correction: BillCorrectionRecord;
  billSummary?: {
    billId: string;
    originalTotalAmount: number;
    correctedTotalAmount: number;
    correctionAdjustmentTotal: number;
    correctionCount: number;
    remainingAmount: number;
    paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
  };
}

export async function applyBillCorrectionApi(
  payload: ApplyBillCorrectionRequest
): Promise<ApplyBillCorrectionResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/procurement/bill-corrections', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Failed to apply post-receiving bill correction.');
  }

  return data as ApplyBillCorrectionResponse;
}

/**
 * Formats an Updated PO WhatsApp message containing ONLY Item Name, Quantity, and Unit.
 * Strictly excludes prices, rates, totals, GST, and discounts.
 */
export function buildUpdatedPoWhatsAppMessage(
  po: PurchaseOrder,
  restaurantName: string,
  mode: 'FULL_UPDATED' | 'ADDED_ONLY' = 'FULL_UPDATED'
): string {
  const revisions = Array.isArray(po.revisionHistory) ? po.revisionHistory : [];
  const latestRevision = revisions.length > 0 ? revisions[revisions.length - 1] : null;
  const revisionNum = revisions.length;
  const headerTag = revisionNum > 0 ? `Updated PO #${revisionNum}` : 'Updated PO';

  const linesToInclude =
    mode === 'ADDED_ONLY' && latestRevision && latestRevision.items.length > 0
      ? latestRevision.items.map((it) => ({
          itemName: it.itemName,
          qty: Number(it.orderedQty) || 0,
          unit: it.unit || 'Unit',
          isNewlyAdded: true,
        }))
      : (po.items || []).map((it) => ({
          itemName: it.itemName,
          qty: Number(it.orderedQty ?? it.recommendedQuantity ?? 0) || 0,
          unit: it.unit || 'Unit',
          isNewlyAdded: Boolean(it.isAddedAfterCreation),
        }));

  const safeRestaurant = (restaurantName || 'STOQO Restaurant').trim();
  const lines: string[] = [
    `*${safeRestaurant}*`,
    `*${headerTag} — ${po.poNumber}*`,
    mode === 'ADDED_ONLY' ? '_Additional Items Added:_' : '_Complete Updated Order List:_',
    '',
  ];

  linesToInclude.forEach((item, idx) => {
    const qtyDisplay = Number.isInteger(item.qty) ? String(item.qty) : item.qty.toFixed(2);
    const addedSuffix = mode === 'FULL_UPDATED' && item.isNewlyAdded ? ' *(Added)*' : '';
    lines.push(`${idx + 1}. ${item.itemName} — ${qtyDisplay} ${item.unit}${addedSuffix}`);
  });

  lines.push('');
  lines.push('Please confirm availability and delivery.');

  return lines.join('\n');
}

/**
 * Checks whether a purchase bill is locked against direct edits or deletion.
 * Mirrors backend `isPurchaseBillLocked` in `server/procurementCore.ts`.
 */
export function isBillLockedForEditing(bill: Partial<Purchase> | null | undefined): boolean {
  if (!bill) return false;
  if (bill.isLocked === true) return true;
  if (bill.billStatus === 'LOCKED' || bill.billStatus === 'PARTIALLY_RECEIVED') return true;
  if (bill.source === 'PURCHASE_ORDER') return true;
  if (typeof bill.poId === 'string' && bill.poId.trim().length > 0) return true;
  return false;
}

/**
 * Subscribes in real time to immutable post-receiving bill correction records for a restaurant.
 */
export function subscribeToBillCorrections(
  restaurantId: string,
  onUpdate: (records: BillCorrectionRecord[]) => void
): () => void {
  if (!restaurantId) {
    onUpdate([]);
    return () => {};
  }

  const q = query(
    collection(db, 'restaurants', restaurantId, 'billCorrections'),
    orderBy('createdAt', 'desc')
  );

  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({
        ...(d.data() as BillCorrectionRecord),
        id: d.id,
      }));
      onUpdate(list);
    },
    (err) => {
      console.error('Failed to subscribe to bill corrections:', err);
      onUpdate([]);
    }
  );
}

export interface ValidateIssueEditRequest {
  restaurantId: string;
  sessionId: string;
  isLegacy?: boolean;
  legacyIssueId?: string;
  editedLines: IssueEditLineInput[];
  updatedDepartmentId: string;
  updatedDepartmentName: string;
  updatedIssueDate: string;
  updatedNotes?: string;
  correctionReason: string;
  todayDateKey: string;
}

export interface ValidateIssueEditResponse {
  ok: true;
  validatedBy: 'SERVER' | 'CLIENT_FALLBACK';
  validatedAt: string;
  plan?: IssueEditPlanResult;
  warnings: string[];
  requiresAuthorizedReview: boolean;
  subsequentTxnsByItemId: Record<string, { count: number; lastAt?: string }>;
}

/**
 * Calls the authoritative backend `/api/procurement/validate-issue-edit` endpoint
 * to verify RBAC, tenant isolation, live inventory stock, and subsequent stock transactions
 * before executing the atomic Firestore issue correction transaction.
 */
export async function validateDepartmentIssueEditApi(
  payload: ValidateIssueEditRequest
): Promise<ValidateIssueEditResponse> {
  try {
    const token = await getBearerToken();
    const res = await fetch('/api/procurement/validate-issue-edit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      return {
        ok: true,
        validatedBy: 'SERVER',
        validatedAt: data.validatedAt || new Date().toISOString(),
        plan: data.plan,
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
        requiresAuthorizedReview: Boolean(data.requiresAuthorizedReview),
        subsequentTxnsByItemId: data.subsequentTxnsByItemId || {},
      };
    }

    if (res.status >= 400 && res.status < 500 && data?.error) {
      throw new Error(data.error);
    }
  } catch (err) {
    if (err instanceof Error && !/Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
      throw err;
    }
  }

  // Only falls back when network/API route is unreachable; Firestore transaction still enforces
  // identical in-transaction live stock & security rules validation atomically.
  console.warn('validateDepartmentIssueEditApi falling back to in-transaction validation.', {
    restaurantId: payload.restaurantId,
    sessionId: payload.sessionId,
  });
  return {
    ok: true,
    validatedBy: 'CLIENT_FALLBACK',
    validatedAt: new Date().toISOString(),
    warnings: [],
    requiresAuthorizedReview: false,
    subsequentTxnsByItemId: {},
  };
}

/**
 * Subscribes in real time to immutable Department Issue edit/correction audit records.
 */
export function subscribeToIssueCorrections(
  restaurantId: string,
  onUpdate: (records: IssueCorrectionRecord[]) => void
): () => void {
  if (!restaurantId) {
    onUpdate([]);
    return () => {};
  }

  const q = query(
    collection(db, 'restaurants', restaurantId, 'issueCorrections'),
    orderBy('createdAt', 'desc')
  );

  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({
        ...(d.data() as IssueCorrectionRecord),
        id: d.id,
      }));
      onUpdate(list);
    },
    (err) => {
      console.error('Failed to subscribe to issue corrections:', err);
      onUpdate([]);
    }
  );
}

