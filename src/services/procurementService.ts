import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import type {
  BillCorrectionRecord,
  Purchase,
  PurchaseOrder,
  PurchaseOrderRevisionEntry,
  PurchaseStockTreatment,
} from '../types';

async function getBearerHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required. Please sign in again.');
  }
  const token = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export interface AddPoItemsRequestPayload {
  restaurantId: string;
  poId: string;
  confirmPartialPoAddition?: boolean;
  note?: string;
  items: Array<{
    itemId?: string;
    itemName: string;
    unit: string;
    orderedQty: number;
    estimatedRate: number;
    isCustomItem?: boolean;
    primaryVendorId?: string;
    category?: string;
  }>;
}

export interface AddPoItemsResponse {
  ok: boolean;
  purchaseOrder: PurchaseOrder;
  revision: PurchaseOrderRevisionEntry;
}

export async function addItemsToPurchaseOrderApi(
  payload: AddPoItemsRequestPayload
): Promise<AddPoItemsResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/procurement/po-add-items', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Failed to add items to Purchase Order.');
    (err as any).code = data.code;
    (err as any).mismatchedItems = data.mismatchedItems;
    throw err;
  }
  return data as AddPoItemsResponse;
}

export interface ApplyBillCorrectionPayload {
  restaurantId: string;
  billId: string;
  correctionReason: string;
  confirmCorrection: boolean;
  idempotencyKey: string;
  correctedItems: Array<{
    itemId: string;
    itemName: string;
    unit: string;
    quantity: number;
    rate: number;
    stockTreatment?: PurchaseStockTreatment;
    isCustomItem?: boolean;
  }>;
}

export interface ApplyBillCorrectionResponse {
  ok: boolean;
  idempotentReplay: boolean;
  correction: BillCorrectionRecord;
  billSummary?: {
    billId: string;
    originalTotalAmount: number;
    correctedTotalAmount: number;
    correctionAdjustmentTotal: number;
    correctionCount: number;
    remainingAmount: number;
    paymentStatus: string;
  };
}

export async function applyBillCorrectionApi(
  payload: ApplyBillCorrectionPayload
): Promise<ApplyBillCorrectionResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/procurement/bill-corrections', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Failed to apply bill correction.');
    (err as any).code = data.code;
    throw err;
  }
  return data as ApplyBillCorrectionResponse;
}

export function subscribeToBillCorrections(
  restaurantId: string,
  callback: (records: BillCorrectionRecord[]) => void
): () => void {
  const q = query(
    collection(db, 'restaurants', restaurantId, 'billCorrections'),
    orderBy('createdAt', 'desc')
  );
  return onSnapshot(
    q,
    (snap) => {
      const records = snap.docs.map((d) => ({
        ...(d.data() as BillCorrectionRecord),
        id: d.id,
      }));
      callback(records);
    },
    (err) => {
      console.warn('Bill corrections subscription note:', err);
      callback([]);
    }
  );
}

/**
 * Determines whether a purchase bill is locked against direct editing/deletion.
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
 * Generates a strict text-only WhatsApp message for an UPDATED Purchase Order.
 * SECURITY / BUSINESS RULE:
 * - Strictly includes ONLY Item Name, Quantity, and Unit.
 * - NEVER includes rates, prices, totals, or PDF attachments.
 */
export function buildUpdatedPoWhatsAppMessage(
  po: PurchaseOrder,
  restaurantName: string,
  mode: 'FULL_UPDATED' | 'ADDED_ONLY' = 'FULL_UPDATED'
): string {
  const cleanRestaurant = (restaurantName || 'STOQO').trim();
  const dateStr = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const revNumber = Array.isArray(po.revisionHistory) ? po.revisionHistory.length : 1;

  const lines: string[] = [
    `*${cleanRestaurant}*`,
    `UPDATED PURCHASE ORDER (Rev ${revNumber})`,
    `PO #: ${po.poNumber}`,
    `Vendor: ${po.vendorName}`,
    `Date: ${dateStr}`,
    '',
  ];

  const newlyAddedItems = (po.items || []).filter((it) => it.isAddedAfterCreation);

  if (mode === 'ADDED_ONLY' && newlyAddedItems.length > 0) {
    lines.push('Newly Added Items:');
    newlyAddedItems.forEach((it, idx) => {
      const qty = Number(it.orderedQty ?? it.recommendedQuantity ?? 0);
      const pendingQty =
        po.status === 'PARTIALLY_RECEIVED'
          ? Math.max(0, Number((qty - Number(it.receivedQty || 0)).toFixed(2)))
          : qty;
      lines.push(`${idx + 1}. ${it.itemName} - ${pendingQty} ${it.unit}`);
    });
  } else {
    lines.push('Updated Complete Order List:');
    (po.items || []).forEach((it, idx) => {
      const qty = Number(it.orderedQty ?? it.recommendedQuantity ?? 0);
      const receivedQty = Number(it.receivedQty || 0);
      const tag = it.isAddedAfterCreation ? ' [ADDED]' : '';
      if (po.status === 'PARTIALLY_RECEIVED' && receivedQty > 0) {
        const pendingQty = Math.max(0, Number((qty - receivedQty).toFixed(2)));
        lines.push(
          `${idx + 1}. ${it.itemName} - Total ${qty} ${it.unit} (Pending: ${pendingQty} ${it.unit})${tag}`
        );
      } else {
        lines.push(`${idx + 1}. ${it.itemName} - ${qty} ${it.unit}${tag}`);
      }
    });
  }

  lines.push('');
  lines.push('Please confirm updated delivery schedule. Thank you.');
  return lines.join('\n');
}
