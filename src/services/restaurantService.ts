import {
  collection,
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  runTransaction,
  writeBatch,
  serverTimestamp,
  onSnapshot,
  arrayUnion,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errorHandler';
import {
  calculateValuationRevaluationPreview,
  calculateWeightedAverageCost,
  getAuthoritativeAvailableStock,
  getAuthoritativeAverageRate,
} from './calculations';
import { getEffectiveCurrentItemRate } from '../utils/inwardItemSearch';
import { validateDisplayName } from '../utils/profileValidation';
import {
  formatDateKeyReadable,
  getLocalDateKey,
  getLocalTimeString,
  resolveSafeTimeZone,
  validateSelectedIssueDate,
} from '../utils/issueManagement';
import {
  Restaurant,
  RestaurantUser,
  StaffInvitation,
  StaffAuthorization,
  UserRole,
  Department,
  Item,
  Vendor,
  Purchase,
  PurchaseItemRow,
  PurchaseStockTreatment,
  StockTransaction,
  Issue,
  EmergencyIssue,
  Wastage,
  StockCount,
  VendorPayment,
  PurchaseOrder,
  NotificationItem,
  AuditLog,
  Subscription,
} from '../types';

// Root Collection References
export const usersCol = collection(db, 'users');
export const restaurantsCol = collection(db, 'restaurants');

// Tenant Collection Helpers
export function getTenantCol(restaurantId: string, colName: string) {
  return collection(db, 'restaurants', restaurantId, colName);
}

export function getTenantDoc(restaurantId: string, colName: string, docId: string) {
  return doc(db, 'restaurants', restaurantId, colName, docId);
}

// RESTAURANTS & ONBOARDING
export async function createRestaurantWithDefaults(
  ownerUid: string,
  ownerName: string,
  ownerEmail: string | undefined,
  data: {
    name: string;
    address?: string;
    country: string;
    currency: string;
    currencySymbol: string;
    timezone: string;
    taxSystem: string;
    numberOfOutlets: number;
    departments: string[];
  }
): Promise<string> {
  const restDocRef = doc(restaurantsCol);
  const restaurantId = restDocRef.id;
  const now = new Date().toISOString();

  try {
    const batch = writeBatch(db);

    // 1. Restaurant document
    const restaurantData: Restaurant = {
      id: restaurantId,
      name: data.name,
      address: data.address || '',
      country: data.country,
      currency: data.currency,
      currencySymbol: data.currencySymbol,
      timezone: data.timezone,
      taxSystem: data.taxSystem,
      numberOfOutlets: Number(data.numberOfOutlets) || 1,
      ownerUid,
      priceHikeThresholdPercent: 2.0,
      defaultTargetDays: 5,
      createdAt: now,
      updatedAt: now,
    };
    batch.set(restDocRef, restaurantData);

    // 2. Owner user membership document inside restaurant
    const ownerUserRef = doc(getTenantCol(restaurantId, 'users'), ownerUid);
    const ownerUserData: RestaurantUser = {
      uid: ownerUid,
      name: ownerName,
      email: ownerEmail || '',
      role: 'OWNER',
      restaurantId,
      status: 'active',
      createdAt: now,
    };
    batch.set(ownerUserRef, ownerUserData);

    // 3. Departments
    const deptList = data.departments.length > 0
      ? data.departments
      : ['Indian', 'Chinese', 'Tandoor', 'Bar', 'Bakery', 'General Store'];

    deptList.forEach((deptName) => {
      const deptRef = doc(getTenantCol(restaurantId, 'departments'));
      const deptData: Department = {
        id: deptRef.id,
        name: deptName,
        restaurantId,
        createdAt: now,
      };
      batch.set(deptRef, deptData);
    });

    // 4. Initialize exact 14-day Free Trial Subscription (₹699/month = 69900 paise after trial)
    const subRef = doc(getTenantCol(restaurantId, 'subscriptions'), 'current');
    const createdAtMs = Date.parse(now);
    const trialEndIso = new Date(createdAtMs + 14 * 24 * 60 * 60 * 1000).toISOString();

    const subData: Subscription = {
      id: 'current',
      restaurantId,
      planId: 'stoqo_professional_monthly_699',
      planName: 'STOQO PROFESSIONAL',
      status: 'trialing',
      startDate: now,
      trialStartDate: now,
      trialEndDate: trialEndIso,
      currentPeriodStart: now,
      currentPeriodEnd: trialEndIso,
      cancelAtPeriodEnd: false,
      amount: 699,
      amountInPaise: 69900,
      currency: 'INR',
      billingCycle: 'MONTHLY',
      createdAt: now,
      updatedAt: now,
    };
    batch.set(subRef, subData);

    // 5. Initial Audit Log
    const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: ownerUid,
      actorName: ownerName,
      action: 'RESTAURANT_CREATED',
      entity: 'Restaurant',
      entityId: restaurantId,
      details: `Created restaurant ${data.name} with 14-day free trial`,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    // 6. Update user's global profile restaurantIds
    const userDocRef = doc(usersCol, ownerUid);
    batch.set(
      userDocRef,
      {
        uid: ownerUid,
        name: ownerName,
        email: ownerEmail || '',
        lastLoginAt: now,
        restaurantIds: [restaurantId],
      },
      { merge: true }
    );

    await batch.commit();
    return restaurantId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}`);
  }
}

// AUDIT LOG HELPER
export async function logAuditEvent(
  restaurantId: string,
  actorUid: string,
  actorName: string,
  action: string,
  entity: string,
  entityId?: string,
  details?: string
) {
  try {
    const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
    const data: AuditLog = {
      id: auditRef.id,
      actorUid,
      actorName,
      action,
      entity,
      entityId,
      details,
      restaurantId,
      createdAt: new Date().toISOString(),
    };
    await setDoc(auditRef, data);
  } catch (err) {
    console.error('Failed to write audit log:', err);
  }
}

// INVENTORY & PURCHASE TRANSACTIONS

export interface PurchaseTransactionLineInput extends PurchaseItemRow {
  createNewInventoryItem?: boolean;
  newItemMeta?: {
    category?: string;
    departmentId?: string;
    departmentName?: string;
    minimumStock?: number;
    maximumStock?: number;
    targetStockDays?: number;
  };
}

/**
 * Executes a purchase atomically:
 * - Supports per-item stockTreatment ('ADD_TO_INVENTORY' vs 'BILL_RECORD_ONLY')
 * - For 'ADD_TO_INVENTORY': updates item stock, recalculates WAC, updates lastPurchaseRate,
 *   creates StockTransaction, checks price hikes, and optionally creates confirmed new Item
 * - For 'BILL_RECORD_ONLY': stores item on the bill & updates vendor/bill totals WITHOUT touching inventory stock or WAC
 * - Updates vendor totalPurchases and currentDue for the full bill amount
 * - Preserves separate Invoice Date (`billDate`) and Entry Timestamp (`createdAt`)
 */
export async function executePurchaseTransaction(
  restaurantId: string,
  purchaseData: {
    billNumber: string;
    billDate: string;
    vendorId: string;
    vendorName: string;
    totalAmount: number;
    taxAmount?: number;
    netAmount: number;
    paymentStatus: 'unpaid' | 'partially_paid' | 'paid' | 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
    isOverride: boolean;
    overrideReason?: string;
    items: PurchaseTransactionLineInput[];
    recordedByUid: string;
    recordedByName: string;
  },
  priceHikeThresholdPercent = 2.0
): Promise<string> {
  const purchaseRef = doc(getTenantCol(restaurantId, 'purchases'));
  const purchaseId = purchaseRef.id;
  const now = new Date().toISOString();

  // Pre-generate new item refs and validate no silent duplicate names when creating new inventory items
  const newItemsRequested = purchaseData.items.filter(
    (row) =>
      row.stockTreatment !== 'BILL_RECORD_ONLY' &&
      Boolean(row.createNewInventoryItem)
  );

  if (newItemsRequested.length > 0) {
    const existingItemsSnap = await getDocs(getTenantCol(restaurantId, 'items'));
    const existingByNormalizedName = new Map<string, Item>();
    existingItemsSnap.forEach((d) => {
      const data = d.data() as Item;
      const key = String(data.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (key && !existingByNormalizedName.has(key)) {
        existingByNormalizedName.set(key, { ...data, id: d.id });
      }
    });

    const seenNewNames = new Set<string>();
    for (const reqRow of newItemsRequested) {
      const normalized = String(reqRow.itemName || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!normalized) {
        throw new Error('Custom item name is required when adding a new item to inventory.');
      }
      if (seenNewNames.has(normalized)) {
        throw new Error(`Duplicate new inventory item "${reqRow.itemName}" in the same bill.`);
      }
      seenNewNames.add(normalized);
      const duplicate = existingByNormalizedName.get(normalized);
      if (duplicate) {
        throw new Error(
          `Inventory item "${duplicate.name}" already exists. Please select it from Current Stock Inventory instead of creating a duplicate.`
        );
      }
    }
  }

  // Enforce tax-free line calculation: Line Amount = Received Quantity x Actual Purchase Rate
  const normalizedRowsWithMeta = purchaseData.items.map((itemRow, idx) => {
    const qty = Number(itemRow.quantity) || 0;
    const rate = Number(itemRow.rate) || 0;
    const lineAmount = Number((qty * rate).toFixed(2));
    const stockTreatment: PurchaseStockTreatment =
      itemRow.stockTreatment === 'BILL_RECORD_ONLY' ? 'BILL_RECORD_ONLY' : 'ADD_TO_INVENTORY';
    const isCustomItem = Boolean(itemRow.isCustomItem);
    const shouldCreateInventoryItem =
      stockTreatment === 'ADD_TO_INVENTORY' && Boolean(itemRow.createNewInventoryItem);
    const newItemRef = shouldCreateInventoryItem ? doc(getTenantCol(restaurantId, 'items')) : null;

    const resolvedItemId = newItemRef
      ? newItemRef.id
      : (itemRow.itemId || '').trim() || (isCustomItem ? `custom_${purchaseId}_${idx + 1}` : '');

    const cleanRow: PurchaseItemRow = {
      itemId: resolvedItemId,
      itemName: String(itemRow.itemName || '').trim(),
      category: String(itemRow.category || 'General').trim() || 'General',
      unit: String(itemRow.unit || 'Unit').trim() || 'Unit',
      quantity: qty,
      rate,
      purchaseRate: rate,
      taxPercent: 0,
      total: lineAmount,
      amount: lineAmount,
      stockTreatment,
      ...(isCustomItem ? { isCustomItem: true } : {}),
      previousRate: stockTreatment === 'BILL_RECORD_ONLY' ? 0 : Number(itemRow.previousRate) || 0,
      priceHikeAbsolute: stockTreatment === 'BILL_RECORD_ONLY' ? 0 : Number(itemRow.priceHikeAbsolute) || 0,
      priceHikePercent: stockTreatment === 'BILL_RECORD_ONLY' ? 0 : Number(itemRow.priceHikePercent) || 0,
      isPriceHike: stockTreatment === 'BILL_RECORD_ONLY' ? false : Boolean(itemRow.isPriceHike),
      currentStock: Number(itemRow.currentStock) || 0,
      targetStockDays: Number(itemRow.targetStockDays) || 5,
      isAboveTarget: stockTreatment === 'BILL_RECORD_ONLY' ? false : Boolean(itemRow.isAboveTarget),
    };

    return {
      cleanRow,
      shouldCreateInventoryItem,
      newItemRef,
      newItemMeta: itemRow.newItemMeta,
    };
  });

  const normalizedItems: PurchaseItemRow[] = normalizedRowsWithMeta.map((entry) => entry.cleanRow);

  const stockPurchaseSubtotal = Number(
    normalizedItems
      .filter((r) => r.stockTreatment !== 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + r.total, 0)
      .toFixed(2)
  );
  const nonStockPurchaseSubtotal = Number(
    normalizedItems
      .filter((r) => r.stockTreatment === 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + r.total, 0)
      .toFixed(2)
  );
  const grandTotal = Number((stockPurchaseSubtotal + nonStockPurchaseSubtotal).toFixed(2));
  const customItemsCount = normalizedItems.filter((r) => Boolean(r.isCustomItem)).length;

  try {
    await runTransaction(db, async (transaction) => {
      // 1. READ PHASE (all reads before any writes)
      const vendorRef = getTenantDoc(restaurantId, 'vendors', purchaseData.vendorId);
      const vendorSnap = await transaction.get(vendorRef);
      if (!vendorSnap.exists()) {
        throw new Error('Vendor not found');
      }
      const vendorData = vendorSnap.data() as Vendor;

      const existingItemSnaps = new Map<string, { ref: ReturnType<typeof getTenantDoc>; data: Item }>();
      for (const entry of normalizedRowsWithMeta) {
        const { cleanRow, shouldCreateInventoryItem } = entry;
        if (cleanRow.stockTreatment !== 'ADD_TO_INVENTORY' || shouldCreateInventoryItem) {
          continue;
        }
        if (!cleanRow.itemId) {
          throw new Error(`Item "${cleanRow.itemName || 'Unknown'}" is missing an inventory ID.`);
        }
        if (!existingItemSnaps.has(cleanRow.itemId)) {
          const itemRef = getTenantDoc(restaurantId, 'items', cleanRow.itemId);
          const itemSnap = await transaction.get(itemRef);
          if (!itemSnap.exists()) {
            throw new Error(`Item with ID ${cleanRow.itemId} not found`);
          }
          existingItemSnaps.set(cleanRow.itemId, {
            ref: itemRef,
            data: itemSnap.data() as Item,
          });
        }
      }

      // 2. WRITE PHASE — Inventory items, StockTransactions, and Price Hike notifications (ADD_TO_INVENTORY only)
      const createdInventoryAuditNames: string[] = [];

      for (const entry of normalizedRowsWithMeta) {
        const { cleanRow, shouldCreateInventoryItem, newItemRef, newItemMeta } = entry;
        if (cleanRow.stockTreatment !== 'ADD_TO_INVENTORY') {
          // Bill Record Only: strictly skip inventory mutation, WAC update, stock ledger & price alerts
          continue;
        }

        if (shouldCreateInventoryItem && newItemRef) {
          const minStock = Math.max(0, Number(newItemMeta?.minimumStock) || 0);
          const maxStock = Math.max(0, Number(newItemMeta?.maximumStock) || 0);
          const targetDays = Math.max(1, Number(newItemMeta?.targetStockDays) || 5);
          const createdItem: Item = {
            id: newItemRef.id,
            name: cleanRow.itemName,
            category: newItemMeta?.category?.trim() || cleanRow.category || 'General',
            unit: cleanRow.unit,
            currentStock: Number(cleanRow.quantity.toFixed(2)),
            averageStockRate: Number(cleanRow.rate.toFixed(2)),
            lastPurchaseRate: Number(cleanRow.rate.toFixed(2)),
            currentItemRate: Number(cleanRow.rate.toFixed(2)),
            departmentId: newItemMeta?.departmentId || '',
            departmentName: newItemMeta?.departmentName || '',
            primaryVendorId: purchaseData.vendorId,
            primaryVendorName: purchaseData.vendorName,
            minimumStock: minStock,
            maximumStock: maxStock,
            targetStockDays: targetDays,
            taxPercent: 0,
            reorderLevel: minStock,
            status: 'active',
            restaurantId,
            updatedAt: now,
          };
          transaction.set(newItemRef, createdItem);
          createdInventoryAuditNames.push(`${createdItem.name} (${createdItem.unit})`);

          const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
          const txnData: StockTransaction = {
            id: txnRef.id,
            itemId: newItemRef.id,
            itemName: cleanRow.itemName,
            unit: cleanRow.unit,
            type: 'PURCHASE_RECEIVE',
            quantity: cleanRow.quantity,
            previousStock: 0,
            newStock: Number(cleanRow.quantity.toFixed(2)),
            rate: cleanRow.rate,
            value: Number((cleanRow.quantity * cleanRow.rate).toFixed(2)),
            staffUid: purchaseData.recordedByUid,
            staffName: purchaseData.recordedByName,
            referenceId: purchaseId,
            reason: `Bill #${purchaseData.billNumber} from ${purchaseData.vendorName} (New Item)`,
            restaurantId,
            createdAt: now,
          };
          transaction.set(txnRef, txnData);
          continue;
        }

        const existingEntry = existingItemSnaps.get(cleanRow.itemId);
        if (!existingEntry) {
          throw new Error(`Item ${cleanRow.itemName} could not be loaded for stock update.`);
        }
        const currentItem = existingEntry.data;
        const existingStock = getAuthoritativeAvailableStock(currentItem);
        const existingRate = getAuthoritativeAverageRate(currentItem) || cleanRow.rate;
        const updatedAverageRate = calculateWeightedAverageCost(
          existingStock,
          existingRate,
          cleanRow.quantity,
          cleanRow.rate
        );
        const newStock = Number((existingStock + cleanRow.quantity).toFixed(2));
        const prevRate = Number(currentItem.lastPurchaseRate) || 0;
        const hikePct = prevRate > 0 ? Number((((cleanRow.rate - prevRate) / prevRate) * 100).toFixed(2)) : 0;

        // Mutate in-memory copy in case duplicate checks ever pass multiple rows in future
        existingEntry.data = {
          ...currentItem,
          currentStock: newStock,
          averageStockRate: updatedAverageRate,
          lastPurchaseRate: cleanRow.rate,
        };

        transaction.update(existingEntry.ref, {
          currentStock: newStock,
          averageStockRate: updatedAverageRate,
          lastPurchaseRate: cleanRow.rate,
          updatedAt: now,
        });

        const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
        const txnData: StockTransaction = {
          id: txnRef.id,
          itemId: cleanRow.itemId,
          itemName: cleanRow.itemName,
          unit: cleanRow.unit,
          type: 'PURCHASE_RECEIVE',
          quantity: cleanRow.quantity,
          previousStock: existingStock,
          newStock,
          rate: cleanRow.rate,
          value: Number((cleanRow.quantity * cleanRow.rate).toFixed(2)),
          staffUid: purchaseData.recordedByUid,
          staffName: purchaseData.recordedByName,
          referenceId: purchaseId,
          reason: `Bill #${purchaseData.billNumber} from ${purchaseData.vendorName}`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(txnRef, txnData);

        if (hikePct >= priceHikeThresholdPercent && prevRate > 0) {
          const notifRef = doc(getTenantCol(restaurantId, 'notifications'));
          const notif: NotificationItem = {
            id: notifRef.id,
            title: `Price Hike Detected: ${currentItem.name}`,
            message: `Purchase rate increased by ₹${(cleanRow.rate - prevRate).toFixed(2)} (${hikePct}%) from ₹${prevRate} to ₹${cleanRow.rate} under Bill #${purchaseData.billNumber}.`,
            type: 'PRICE_HIKE',
            severity: hikePct > 5 ? 'critical' : 'warning',
            isRead: false,
            restaurantId,
            createdAt: now,
          };
          transaction.set(notifRef, notif);
        }
      }

      // 3. Update Vendor Balances (Full bill amount including both Stock and Bill-Record-Only items)
      const isPaid = purchaseData.paymentStatus === 'paid' || purchaseData.paymentStatus === 'PAID';
      const initialPaidAmount = isPaid ? grandTotal : 0;
      const initialRemainingAmount = isPaid ? 0 : grandTotal;
      const initialStatus: 'UNPAID' | 'PAID' = isPaid ? 'PAID' : 'UNPAID';

      const newVendorPurchases = Number(((vendorData.totalPurchases || 0) + grandTotal).toFixed(2));
      const additionalDue = isPaid ? 0 : grandTotal;
      const newCurrentDue = Number(((vendorData.currentDue || 0) + additionalDue).toFixed(2));
      const newTotalPaid = isPaid
        ? Number(((vendorData.totalPaid || 0) + grandTotal).toFixed(2))
        : (vendorData.totalPaid || 0);

      transaction.update(vendorRef, {
        totalPurchases: newVendorPurchases,
        totalPaid: newTotalPaid,
        currentDue: newCurrentDue,
        updatedAt: now,
      });

      // 4. Create Purchase Doc (zero tax added; separate Invoice Date `billDate` & Entry Timestamp `createdAt`)
      const finalPurchase: Purchase = {
        id: purchaseId,
        billNumber: purchaseData.billNumber,
        billDate: purchaseData.billDate,
        vendorId: purchaseData.vendorId,
        vendorName: purchaseData.vendorName,
        totalAmount: grandTotal,
        subtotalAmount: grandTotal,
        taxAmount: 0,
        netAmount: grandTotal,
        paidAmount: initialPaidAmount,
        remainingAmount: initialRemainingAmount,
        paymentStatus: initialStatus,
        source: 'PURCHASE_INWARD',
        stockPurchaseSubtotal,
        nonStockPurchaseSubtotal,
        customItemsCount,
        isOverride: purchaseData.isOverride,
        overrideReason: purchaseData.overrideReason || '',
        itemsCount: normalizedItems.length,
        items: normalizedItems,
        recordedByUid: purchaseData.recordedByUid,
        recordedByName: purchaseData.recordedByName,
        restaurantId,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(purchaseRef, finalPurchase);

      // 5. Audit Log
      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const newItemsSummary =
        createdInventoryAuditNames.length > 0
          ? ` | Created inventory items: ${createdInventoryAuditNames.join(', ')}`
          : '';
      const breakdownSummary =
        nonStockPurchaseSubtotal > 0
          ? ` [Stock: ₹${stockPurchaseSubtotal.toFixed(2)}, Non-Stock Bill Only: ₹${nonStockPurchaseSubtotal.toFixed(2)}]`
          : '';
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: purchaseData.recordedByUid,
        actorName: purchaseData.recordedByName,
        action: purchaseData.isOverride ? 'PURCHASE_RECORDED_WITH_OVERRIDE' : 'PURCHASE_RECORDED',
        entity: 'Purchase',
        entityId: purchaseId,
        details: `Recorded purchase bill #${purchaseData.billNumber} (Invoice Date: ${purchaseData.billDate}, ${normalizedItems.length} items, total ₹${grandTotal.toFixed(2)})${breakdownSummary}${newItemsSummary}${
          purchaseData.isOverride ? ` [OVERRIDE REASON: ${purchaseData.overrideReason}]` : ''
        }`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return purchaseId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/purchases`);
  }
}

/**
 * Executes Department Stock Issue:
 * - Checks available current stock
 * - Atomically decrements stock
 * - Issues at current weighted average cost: Issue Value = Quantity * Current Weighted Average Cost
 * - Creates Issue document
 * - Creates StockTransaction (DEPT_ISSUE)
 * - Writes Audit log
 */
export async function executeDepartmentIssueTransaction(
  restaurantId: string,
  issueData: {
    departmentId: string;
    departmentName: string;
    itemId: string;
    itemName: string;
    unit: string;
    quantity: number;
    staffUid: string;
    staffName: string;
    issuedByUid: string;
    issuedByName: string;
    shift: 'MORNING' | 'EVENING' | 'NIGHT' | 'GENERAL';
  }
): Promise<string> {
  const issueRef = doc(getTenantCol(restaurantId, 'issues'));
  const issueId = issueRef.id;
  const now = new Date().toISOString();

  try {
    await runTransaction(db, async (transaction) => {
      const itemRef = getTenantDoc(restaurantId, 'items', issueData.itemId);
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new Error('Item not found');
      }
      const item = itemSnap.data() as Item;

      const availableStock = getAuthoritativeAvailableStock(item);
      if (availableStock < issueData.quantity) {
        throw new Error(`Insufficient stock for ${item.name}. Available: ${availableStock} ${item.unit}, Requested: ${issueData.quantity} ${item.unit}`);
      }

      const rate = getAuthoritativeAverageRate(item);
      const issueValue = Number((issueData.quantity * rate).toFixed(2));
      const newStock = Number((availableStock - issueData.quantity).toFixed(2));

      // Decrement stock
      transaction.update(itemRef, {
        currentStock: newStock,
        updatedAt: now,
      });

      // Save Issue
      const issueDoc: Issue = {
        id: issueId,
        departmentId: issueData.departmentId,
        departmentName: issueData.departmentName,
        itemId: issueData.itemId,
        itemName: issueData.itemName,
        unit: issueData.unit,
        quantity: issueData.quantity,
        rate,
        value: issueValue,
        staffUid: issueData.staffUid,
        staffName: issueData.staffName,
        issuedByUid: issueData.issuedByUid,
        issuedByName: issueData.issuedByName,
        shift: issueData.shift,
        restaurantId,
        createdAt: now,
      };
      transaction.set(issueRef, issueDoc);

      // Stock transaction
      const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
      const txn: StockTransaction = {
        id: txnRef.id,
        itemId: issueData.itemId,
        itemName: issueData.itemName,
        type: 'DEPT_ISSUE',
        quantity: -issueData.quantity,
        rate,
        value: issueValue,
        departmentId: issueData.departmentId,
        departmentName: issueData.departmentName,
        staffUid: issueData.staffUid,
        staffName: issueData.staffName,
        referenceId: issueId,
        reason: `Issued to ${issueData.departmentName} (${issueData.shift} shift)`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(txnRef, txn);

      // Audit log
      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: issueData.issuedByUid,
        actorName: issueData.issuedByName,
        action: 'STOCK_ISSUED',
        entity: 'Issue',
        entityId: issueId,
        details: `Issued ${issueData.quantity} ${issueData.unit} of ${issueData.itemName} to ${issueData.departmentName} (Taken by ${issueData.staffName})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return issueId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/issues`);
  }
}

export interface MultiItemIssueSessionLineInput {
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
}

export interface MultiItemIssueSessionInput {
  departmentId: string;
  departmentName: string;
  shift: Issue['shift'];
  issuedByUid: string;
  issuedByName: string;
  issuedByRole?: UserRole;
  receivedByUid?: string | null;
  receivedByName: string;
  issueDate?: string; // Optional manual Issue Date (YYYY-MM-DD in restaurant timezone); defaults to restaurant local today
  timezone?: string;
  items: MultiItemIssueSessionLineInput[];
  managerSignatureDataUrl?: string | null;
  draftSessionId?: string;
}

export interface MultiItemIssueSessionResult {
  sessionId: string;
  issueNumber: string;
  issueDate: string;
  isBackdated: boolean;
  createdAt: string;
  totalItems: number;
  totalValue: number;
}

/**
 * Executes an atomic multi-item Store to Kitchen Issue Session:
 * - Reads issue counter + all item documents inside ONE Firestore transaction before any write
 * - Validates every item exists, is active, has no duplicates, and has sufficient stock
 * - Deducts each item's currentStock exactly once (without altering WAC, lastPurchaseRate, currentItemRate, or UOM)
 * - Generates a sequential unique Issue ID (ISS-001, ISS-002, ...)
 * - Saves ONE IssueSession document, linked Issue line records (for backward-compatible analytics),
 *   immutable StockTransaction records, and an AuditLog entry
 * - If ANY validation or write fails, zero stock is deducted and no session is created
 */
export async function executeMultiItemIssueSessionTransaction(
  restaurantId: string,
  input: MultiItemIssueSessionInput
): Promise<MultiItemIssueSessionResult> {
  if (!restaurantId || !restaurantId.trim()) {
    throw new Error('Active restaurant context is required.');
  }
  if (!input.issuedByUid || !input.issuedByUid.trim()) {
    throw new Error('Authenticated user identity is required to issue stock.');
  }
  if (!input.departmentId || !input.departmentName?.trim()) {
    throw new Error('Please select a kitchen department.');
  }
  const receivedByName = String(input.receivedByName ?? '').trim();
  if (!receivedByName || receivedByName.length > 100) {
    throw new Error('Please enter the Chef / Staff name receiving the stock.');
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('Please add at least one item to this issue session.');
  }
  if (input.items.length > 50) {
    throw new Error('An issue session can include up to 50 items at a time.');
  }

  // Prevent duplicate item rows within one issue session
  const seenItemIds = new Set<string>();
  for (const line of input.items) {
    if (!line.itemId) {
      throw new Error('Invalid item selected in issue session.');
    }
    if (seenItemIds.has(line.itemId)) {
      throw new Error(`Duplicate item "${line.itemName}" found in issue session. Edit the existing row instead.`);
    }
    seenItemIds.add(line.itemId);

    const qty = Number(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`Quantity for "${line.itemName}" must be greater than 0.`);
    }
  }

  // Validate optional pre-confirmation Manager Signature (only OWNER or MANAGER may sign as Manager)
  let initialManagerSignature: import('../types').IssueSignature = { status: 'PENDING' };
  const rawMgrSig = (input.managerSignatureDataUrl || '').trim();
  if (rawMgrSig) {
    if (input.issuedByRole !== 'OWNER' && input.issuedByRole !== 'MANAGER') {
      throw new Error('Only an authorized Owner or Manager can attach a Manager Signature.');
    }
    if (!rawMgrSig.startsWith('data:image/png;base64,') || rawMgrSig.length > 130_000) {
      throw new Error('Invalid signature image format or size.');
    }
    initialManagerSignature = {
      status: 'SIGNED',
      signerUid: input.issuedByUid,
      signerName: input.issuedByName,
      signerRole: input.issuedByRole,
      signedAt: new Date().toISOString(),
      signatureDataUrl: rawMgrSig,
    };
  }

  const safeDraftSessionId =
    typeof input.draftSessionId === 'string' &&
    /^[a-zA-Z0-9_-]{6,80}$/.test(input.draftSessionId.trim())
      ? input.draftSessionId.trim()
      : null;

  const sessionRef = safeDraftSessionId
    ? getTenantDoc(restaurantId, 'issueSessions', safeDraftSessionId)
    : doc(getTenantCol(restaurantId, 'issueSessions'));
  const sessionId = sessionRef.id;
  const counterRef = getTenantDoc(restaurantId, 'issueCounters', 'default');
  const nowDate = new Date();
  const now = nowDate.toISOString();

  // Resolve restaurant local timezone and validate manual or default Issue Date
  // IMPORTANT: `now` (`createdAt`) ALWAYS stays the actual system entry timestamp and is NEVER overwritten.
  const timezone = resolveSafeTimeZone(input.timezone);
  const todayDateKey = getLocalDateKey(nowDate, timezone);
  const requestedDateKey =
    input.issueDate !== undefined ? String(input.issueDate).trim() : todayDateKey;
  const dateValidation = validateSelectedIssueDate(requestedDateKey, timezone, nowDate);
  if (!dateValidation.valid) {
    throw new Error(dateValidation.error || 'Please select a valid Issue Date.');
  }

  let issueDate = dateValidation.normalizedDateKey;
  let isBackdated = dateValidation.isBackdated;
  const issueTime = getLocalTimeString(nowDate, timezone);

  class IssueSessionValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'IssueSessionValidationError';
    }
  }

  let finalIssueNumber = '';
  let finalTotalValue = 0;
  let finalTotalItems = input.items.length;
  let finalCreatedAt = now;

  try {
    await runTransaction(db, async (transaction) => {
      // Phase 1: All Firestore reads BEFORE any write
      // Idempotency guard: if this exact draftSessionId was already confirmed in a prior attempt,
      // return the already-confirmed session cleanly WITHOUT deducting stock a second time.
      if (safeDraftSessionId) {
        const existingSessionSnap = await transaction.get(sessionRef);
        if (existingSessionSnap.exists()) {
          const existing = existingSessionSnap.data() as import('../types').IssueSession;
          finalIssueNumber = existing.issueNumber;
          finalTotalValue = Number(existing.totalValue || 0);
          finalTotalItems = Number(existing.totalItems || existing.items?.length || input.items.length);
          finalCreatedAt = existing.createdAt || now;
          issueDate = existing.issueDate || issueDate;
          isBackdated = Boolean(existing.isBackdated);
          return;
        }
      }

      const counterSnap = await transaction.get(counterRef);
      const itemRefs = input.items.map((line) => getTenantDoc(restaurantId, 'items', line.itemId));
      const itemSnaps = await Promise.all(itemRefs.map((ref) => transaction.get(ref)));

      // Phase 2: Validate every item against live inventory
      const nextSequence = counterSnap.exists()
        ? Math.max(1, Math.floor(Number(counterSnap.data()?.lastNumber || 0)) + 1)
        : 1;
      const issueNumber = `ISS-${String(nextSequence).padStart(3, '0')}`;
      finalIssueNumber = issueNumber;

      const preparedLines: Array<{
        itemRef: ReturnType<typeof getTenantDoc>;
        liveItem: Item;
        qty: number;
        rate: number;
        value: number;
        previousStock: number;
        newStock: number;
        issueRef: ReturnType<typeof doc>;
      }> = [];

      let sessionTotalValue = 0;

      for (let idx = 0; idx < input.items.length; idx++) {
        const line = input.items[idx];
        const snap = itemSnaps[idx];
        if (!snap.exists()) {
          throw new IssueSessionValidationError(`Item "${line.itemName}" was not found in inventory.`);
        }
        const liveItem = snap.data() as Item;
        if (liveItem.restaurantId && liveItem.restaurantId !== restaurantId) {
          throw new IssueSessionValidationError('Cross-restaurant inventory access is not allowed.');
        }
        if (liveItem.status === 'inactive') {
          throw new IssueSessionValidationError(`Archived item "${liveItem.name}" cannot be issued.`);
        }

        const previousStock = getAuthoritativeAvailableStock(liveItem);
        const qty = Number(Number(line.quantity).toFixed(2));

        if (qty > previousStock) {
          throw new IssueSessionValidationError(
            `Insufficient stock for ${liveItem.name}. Available: ${previousStock} ${liveItem.unit}, Requested: ${qty} ${liveItem.unit}.`
          );
        }

        // Preserve existing WAC costing without modifying averageStockRate or lastPurchaseRate
        const rate = getAuthoritativeAverageRate(liveItem);
        const value = Number((qty * rate).toFixed(2));
        const newStock = Number((previousStock - qty).toFixed(2));
        sessionTotalValue = Number((sessionTotalValue + value).toFixed(2));

        preparedLines.push({
          itemRef: itemRefs[idx],
          liveItem,
          qty,
          rate,
          value,
          previousStock,
          newStock,
          issueRef: doc(getTenantCol(restaurantId, 'issues')),
        });
      }

      finalTotalValue = sessionTotalValue;

      // Phase 3: Atomic writes (if any fail, Firestore rolls back everything)
      transaction.set(
        counterRef,
        {
          lastNumber: nextSequence,
          restaurantId,
          updatedAt: now,
        },
        { merge: true }
      );

      const sessionItems: import('../types').IssueSessionItem[] = [];

      for (const entry of preparedLines) {
        // Deduct stock ONLY (never touch WAC, lastPurchaseRate, currentItemRate, or UOM)
        transaction.update(entry.itemRef, {
          currentStock: entry.newStock,
          updatedAt: now,
        });

        // Write linked item-level Issue record so existing dashboard/consumption/reports remain 100% intact
        const issueDoc: Issue = {
          id: entry.issueRef.id,
          sessionId,
          issueNumber,
          issueDate,
          isBackdated,
          departmentId: input.departmentId,
          departmentName: input.departmentName,
          itemId: entry.liveItem.id,
          itemName: entry.liveItem.name,
          unit: entry.liveItem.unit,
          quantity: entry.qty,
          rate: entry.rate,
          value: entry.value,
          staffUid: input.receivedByUid || input.issuedByUid,
          staffName: receivedByName,
          issuedByUid: input.issuedByUid,
          issuedByName: input.issuedByName,
          shift: input.shift,
          restaurantId,
          createdAt: now,
        };
        transaction.set(entry.issueRef, issueDoc);

        // Write immutable StockTransaction ledger entry (keeps actual deduction timestamp `now`)
        const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
        const txn: StockTransaction = {
          id: txnRef.id,
          itemId: entry.liveItem.id,
          itemName: entry.liveItem.name,
          unit: entry.liveItem.unit,
          type: 'DEPT_ISSUE',
          quantity: -entry.qty,
          previousStock: entry.previousStock,
          newStock: entry.newStock,
          rate: entry.rate,
          value: entry.value,
          departmentId: input.departmentId,
          departmentName: input.departmentName,
          staffUid: input.receivedByUid || input.issuedByUid,
          staffName: receivedByName,
          actorUid: input.issuedByUid,
          actorName: input.issuedByName,
          referenceId: sessionId,
          reason: `Issue ${issueNumber} (Issue Date: ${formatDateKeyReadable(issueDate)}${
            isBackdated ? ' — Backdated' : ''
          }) to ${input.departmentName} (${input.shift} shift) — Received by ${receivedByName}`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(txnRef, txn);

        sessionItems.push({
          itemId: entry.liveItem.id,
          itemName: entry.liveItem.name,
          quantity: entry.qty,
          unit: entry.liveItem.unit,
          rate: entry.rate,
          value: entry.value,
          issueRecordId: entry.issueRef.id,
        });
      }

      const sessionDoc: import('../types').IssueSession = {
        id: sessionId,
        issueNumber,
        issueDate,
        issueTime,
        timezone,
        isBackdated,
        restaurantId,
        departmentId: input.departmentId,
        departmentName: input.departmentName,
        shift: input.shift,
        issuedByUid: input.issuedByUid,
        issuedByName: input.issuedByName,
        ...(input.issuedByRole ? { issuedByRole: input.issuedByRole } : {}),
        receivedByUid: input.receivedByUid || null,
        receivedByName,
        items: sessionItems,
        totalItems: sessionItems.length,
        totalValue: sessionTotalValue,
        managerSignature: initialManagerSignature,
        receiverSignature: { status: 'PENDING' },
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(sessionRef, sessionDoc);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: input.issuedByUid,
        actorName: input.issuedByName,
        ...(input.issuedByRole ? { actorRole: input.issuedByRole } : {}),
        action: isBackdated ? 'STOCK_ISSUE_SESSION_CREATED_BACKDATED' : 'STOCK_ISSUE_SESSION_CREATED',
        entity: 'IssueSession',
        entityId: sessionId,
        details: `${isBackdated ? '[BACKDATED ENTRY] ' : ''}Created Issue ${issueNumber} | Issue Date: ${issueDate} | Entry Recorded At: ${now} | ${sessionItems.length} items, value ${sessionTotalValue.toFixed(2)} for ${input.departmentName} (${input.shift} shift), received by ${receivedByName}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return {
      sessionId,
      issueNumber: finalIssueNumber,
      issueDate,
      isBackdated,
      createdAt: finalCreatedAt,
      totalItems: finalTotalItems,
      totalValue: finalTotalValue,
    };
  } catch (err) {
    if (err instanceof IssueSessionValidationError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/issueSessions`);
  }
}

/**
 * Stores a digital Manager Signature or Chef/Staff Receiving Signature on an existing IssueSession.
 * Strictly enforces separate approvals, role authorization, and immutability once signed.
 */
export async function saveIssueSessionSignature(
  restaurantId: string,
  sessionId: string,
  signatureType: 'manager' | 'receiver',
  payload: {
    signerUid: string;
    signerName: string;
    signerRole: UserRole;
    signatureDataUrl: string;
  }
): Promise<void> {
  if (!restaurantId || !sessionId) {
    throw new Error('Restaurant and issue session IDs are required.');
  }
  if (!payload.signerUid || !payload.signerName?.trim()) {
    throw new Error('Authenticated signer identity is required.');
  }
  const dataUrl = String(payload.signatureDataUrl ?? '').trim();
  if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 130_000) {
    throw new Error('Please draw a valid signature before saving.');
  }

  class SignatureValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SignatureValidationError';
    }
  }

  const sessionRef = getTenantDoc(restaurantId, 'issueSessions', sessionId);
  const now = new Date().toISOString();

  try {
    await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(sessionRef);
      if (!snap.exists()) {
        throw new SignatureValidationError('Issue session not found.');
      }

      const session = snap.data() as import('../types').IssueSession;
      if (session.restaurantId !== restaurantId) {
        throw new SignatureValidationError('You do not have permission to sign another restaurant’s issue record.');
      }

      if (signatureType === 'manager') {
        if (payload.signerRole !== 'OWNER' && payload.signerRole !== 'MANAGER') {
          throw new SignatureValidationError('Only an authorized Owner or Manager can sign as Manager.');
        }
        if (session.managerSignature?.status === 'SIGNED') {
          throw new SignatureValidationError('Manager signature has already been recorded for this session.');
        }
        if (session.receiverSignature?.signerUid === payload.signerUid) {
          throw new SignatureValidationError(
            'Manager approval and Chef/Staff receiving signature must be captured by separate signers.'
          );
        }

        const sig: import('../types').IssueSignature = {
          status: 'SIGNED',
          signerUid: payload.signerUid,
          signerName: payload.signerName.trim(),
          signerRole: payload.signerRole,
          signedAt: now,
          signatureDataUrl: dataUrl,
        };

        transaction.update(sessionRef, {
          managerSignature: sig,
          updatedAt: now,
        });
      } else {
        if (session.receiverSignature?.status === 'SIGNED') {
          throw new SignatureValidationError('Chef/Staff receiving signature has already been recorded for this session.');
        }
        if (session.managerSignature?.signerUid === payload.signerUid) {
          throw new SignatureValidationError(
            'Manager approval and Chef/Staff receiving signature must be captured by separate signers.'
          );
        }

        const assignedUid = (session.receivedByUid || '').trim();
        const isAllowedReceiver = assignedUid
          ? assignedUid === payload.signerUid
          : payload.signerRole === 'DEPARTMENT_STAFF';

        if (!isAllowedReceiver) {
          throw new SignatureValidationError(
            'You are not authorized to sign as the receiving Chef/Staff for this issue session.'
          );
        }

        const sig: import('../types').IssueSignature = {
          status: 'SIGNED',
          signerUid: payload.signerUid,
          signerName: payload.signerName.trim(),
          signerRole: payload.signerRole,
          signedAt: now,
          signatureDataUrl: dataUrl,
        };

        transaction.update(sessionRef, {
          receiverSignature: sig,
          updatedAt: now,
        });
      }

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: payload.signerUid,
        actorName: payload.signerName.trim(),
        actorRole: payload.signerRole,
        action: signatureType === 'manager' ? 'ISSUE_MANAGER_SIGNED' : 'ISSUE_RECEIVER_SIGNED',
        entity: 'IssueSession',
        entityId: sessionId,
        details: `${signatureType === 'manager' ? 'Manager approval' : 'Chef/Staff receiving'} signature recorded for Issue ${session.issueNumber} by ${payload.signerName.trim()}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });
  } catch (err) {
    if (err instanceof SignatureValidationError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/issueSessions/${sessionId}`);
  }
}

/**
 * Executes Emergency Issue Requisition:
 * - Decrements stock atomically
 * - Records EmergencyIssue document
 * - Creates StockTransaction
 * - Checks repeated emergency count in the past 7 days for this department
 *   If >= 3, emits an alert: "[Department] is repeatedly requesting emergency stock. Consider increasing pre-shift issue quantity."
 */
export async function executeEmergencyIssueTransaction(
  restaurantId: string,
  emergencyData: {
    departmentId: string;
    departmentName: string;
    itemId: string;
    itemName: string;
    unit: string;
    quantity: number;
    reason: EmergencyIssue['reason'];
    customReason?: string;
    staffUid: string;
    staffName: string;
  }
): Promise<string> {
  const emergRef = doc(getTenantCol(restaurantId, 'emergencyIssues'));
  const emergId = emergRef.id;
  const now = new Date().toISOString();

  try {
    await runTransaction(db, async (transaction) => {
      const itemRef = getTenantDoc(restaurantId, 'items', emergencyData.itemId);
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new Error('Item not found');
      }
      const item = itemSnap.data() as Item;

      const availableStock = getAuthoritativeAvailableStock(item);
      if (availableStock < emergencyData.quantity) {
        throw new Error(`Insufficient stock for emergency issue. Available: ${availableStock} ${item.unit}`);
      }

      const rate = getAuthoritativeAverageRate(item);
      const value = Number((emergencyData.quantity * rate).toFixed(2));
      const newStock = Number((availableStock - emergencyData.quantity).toFixed(2));

      // Decrement stock
      transaction.update(itemRef, {
        currentStock: newStock,
        updatedAt: now,
      });

      // Save emergency issue
      const emergDoc: EmergencyIssue = {
        id: emergId,
        departmentId: emergencyData.departmentId,
        departmentName: emergencyData.departmentName,
        itemId: emergencyData.itemId,
        itemName: emergencyData.itemName,
        unit: emergencyData.unit,
        quantity: emergencyData.quantity,
        rate,
        value,
        reason: emergencyData.reason,
        customReason: emergencyData.customReason || '',
        staffUid: emergencyData.staffUid,
        staffName: emergencyData.staffName,
        restaurantId,
        createdAt: now,
      };
      transaction.set(emergRef, emergDoc);

      // Stock transaction
      const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
      const txn: StockTransaction = {
        id: txnRef.id,
        itemId: emergencyData.itemId,
        itemName: emergencyData.itemName,
        type: 'EMERGENCY_ISSUE',
        quantity: -emergencyData.quantity,
        rate,
        value,
        departmentId: emergencyData.departmentId,
        departmentName: emergencyData.departmentName,
        staffUid: emergencyData.staffUid,
        staffName: emergencyData.staffName,
        referenceId: emergId,
        reason: `Emergency requisition: ${emergencyData.reason} (${emergencyData.customReason || ''})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(txnRef, txn);

      // Audit log
      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: emergencyData.staffUid,
        actorName: emergencyData.staffName,
        action: 'EMERGENCY_ISSUE_RECORDED',
        entity: 'EmergencyIssue',
        entityId: emergId,
        details: `Emergency requisition by ${emergencyData.departmentName}: ${emergencyData.quantity} ${emergencyData.unit} of ${emergencyData.itemName} (${emergencyData.reason})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    // Check emergency frequency asynchronously to avoid holding transaction
    checkRepeatedEmergencyAlert(restaurantId, emergencyData.departmentId, emergencyData.departmentName);

    return emergId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/emergencyIssues`);
  }
}

/**
 * Evaluates actual emergency issue history. If a department has 3+ emergency issues
 * in the last 7 days, generates an alert without fake numbers.
 */
async function checkRepeatedEmergencyAlert(restaurantId: string, departmentId: string, departmentName: string) {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 7);
    const cutoffIso = cutoff.toISOString();

    const emergCol = getTenantCol(restaurantId, 'emergencyIssues');
    const q = query(
      emergCol,
      where('departmentId', '==', departmentId),
      where('createdAt', '>=', cutoffIso)
    );
    const snap = await getDocs(q);

    if (snap.size >= 3) {
      const notifRef = doc(getTenantCol(restaurantId, 'notifications'));
      const notif: NotificationItem = {
        id: notifRef.id,
        title: `Repeated Emergency Alert: ${departmentName}`,
        message: `${departmentName} has requested emergency stock ${snap.size} times in the last 7 days. Consider increasing pre-shift issue quantities to prevent service bottlenecks.`,
        type: 'EMERGENCY_ALERT',
        severity: 'critical',
        isRead: false,
        restaurantId,
        createdAt: new Date().toISOString(),
      };
      await setDoc(notifRef, notif);
    }
  } catch (e) {
    console.error('Error evaluating repeated emergency alert:', e);
  }
}

/**
 * Wastage Recording
 */
export async function executeWastageTransaction(
  restaurantId: string,
  wastageData: {
    itemId: string;
    itemName: string;
    unit: string;
    quantity: number;
    departmentId?: string;
    departmentName?: string;
    reason: Wastage['reason'];
    notes?: string;
    staffUid: string;
    staffName: string;
  }
): Promise<string> {
  const wastageRef = doc(getTenantCol(restaurantId, 'wastage'));
  const wastageId = wastageRef.id;
  const now = new Date().toISOString();

  try {
    await runTransaction(db, async (transaction) => {
      const itemRef = getTenantDoc(restaurantId, 'items', wastageData.itemId);
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new Error('Item not found');
      }
      const item = itemSnap.data() as Item;

      const availableStock = getAuthoritativeAvailableStock(item);
      if (availableStock < wastageData.quantity) {
        throw new Error(`Available stock is only ${availableStock} ${item.unit}. Cannot record wastage of ${wastageData.quantity} ${item.unit}.`);
      }

      const rate = getAuthoritativeAverageRate(item);
      const value = Number((wastageData.quantity * rate).toFixed(2));
      const newStock = Number((availableStock - wastageData.quantity).toFixed(2));

      transaction.update(itemRef, {
        currentStock: newStock,
        updatedAt: now,
      });

      const docObj: Wastage = {
        id: wastageId,
        itemId: wastageData.itemId,
        itemName: wastageData.itemName,
        unit: wastageData.unit,
        quantity: wastageData.quantity,
        rate,
        value,
        departmentId: wastageData.departmentId,
        departmentName: wastageData.departmentName,
        reason: wastageData.reason,
        notes: wastageData.notes,
        staffUid: wastageData.staffUid,
        staffName: wastageData.staffName,
        restaurantId,
        createdAt: now,
      };
      transaction.set(wastageRef, docObj);

      const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
      const txn: StockTransaction = {
        id: txnRef.id,
        itemId: wastageData.itemId,
        itemName: wastageData.itemName,
        type: 'WASTAGE',
        quantity: -wastageData.quantity,
        rate,
        value,
        departmentId: wastageData.departmentId,
        departmentName: wastageData.departmentName,
        staffUid: wastageData.staffUid,
        staffName: wastageData.staffName,
        referenceId: wastageId,
        reason: `Wastage: ${wastageData.reason}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(txnRef, txn);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: wastageData.staffUid,
        actorName: wastageData.staffName,
        action: 'WASTAGE_RECORDED',
        entity: 'Wastage',
        entityId: wastageId,
        details: `Recorded wastage of ${wastageData.quantity} ${wastageData.unit} of ${wastageData.itemName} (${wastageData.reason}, Loss: ₹${value})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return wastageId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/wastage`);
  }
}

/**
 * Physical Stock Count / Manual Current Stock Adjustment
 * Atomic Firestore transaction that updates ONLY currentStock and updatedAt on the item,
 * preserves UOM and valuation rates (averageStockRate, lastPurchaseRate, currentItemRate),
 * never creates purchase or vendor payable records, and records immutable adjustment logs.
 */
export async function executeStockAdjustmentTransaction(
  restaurantId: string,
  countData: {
    itemId: string;
    itemName: string;
    unit: string;
    physicalStock: number;
    reason: string;
    countedByUid: string;
    countedByName: string;
    actorRole?: UserRole;
    requireChange?: boolean;
  }
): Promise<string> {
  if (!restaurantId || !restaurantId.trim()) {
    throw new Error('Active restaurant context is required to adjust stock.');
  }
  if (!countData.itemId || !countData.itemId.trim()) {
    throw new Error('Inventory item ID is required.');
  }
  if (!countData.countedByUid || !countData.countedByUid.trim()) {
    throw new Error('Authenticated user identity is required to adjust stock.');
  }

  const parsedNewStock = Number(countData.physicalStock);
  if (!Number.isFinite(parsedNewStock) || parsedNewStock < 0) {
    throw new Error('Stock quantity must be a valid non-negative number (0 or greater).');
  }
  if (parsedNewStock > 1_000_000_000) {
    throw new Error('Stock quantity exceeds the maximum allowed limit.');
  }

  const normalizedNewStock = Number(parsedNewStock.toFixed(2));
  const trimmedReason = String(countData.reason ?? '').trim();
  if (!trimmedReason) {
    throw new Error('Adjustment reason is required.');
  }
  if (trimmedReason.length > 300) {
    throw new Error('Adjustment reason must be 300 characters or fewer.');
  }

  const countRef = doc(getTenantCol(restaurantId, 'stockCounts'));
  const countId = countRef.id;
  const now = new Date().toISOString();

  class StockAdjustmentValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'StockAdjustmentValidationError';
    }
  }

  try {
    await runTransaction(db, async (transaction) => {
      const itemRef = getTenantDoc(restaurantId, 'items', countData.itemId);
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new StockAdjustmentValidationError('Inventory item was not found.');
      }

      const item = itemSnap.data() as Item;
      if (item.restaurantId && item.restaurantId !== restaurantId) {
        throw new StockAdjustmentValidationError('You do not have permission to edit stock for another restaurant.');
      }
      if (item.status === 'inactive') {
        throw new StockAdjustmentValidationError('Archived items cannot have their stock adjusted.');
      }

      // Always read live systemStock & UOM inside the transaction to prevent race conditions
      // and ensure UOM is never altered during manual stock adjustment.
      const systemStock = getAuthoritativeAvailableStock(item);
      const itemUnit = item.unit || countData.unit;
      const itemName = item.name || countData.itemName;
      const varianceQuantity = Number((normalizedNewStock - systemStock).toFixed(2));

      if (countData.requireChange && varianceQuantity === 0) {
        throw new StockAdjustmentValidationError(
          `Stock is already ${systemStock} ${itemUnit}. Enter a different quantity to save an adjustment.`
        );
      }

      // Read-only reference to authoritative WAC / valuation rate for variance value reporting only.
      // Manual stock correction NEVER modifies averageStockRate, lastPurchaseRate, or currentItemRate.
      const rate = getAuthoritativeAverageRate(item);
      const varianceValue = Number((varianceQuantity * rate).toFixed(2));
      const adjustmentType: 'INCREASE' | 'DECREASE' | 'NO_CHANGE' =
        varianceQuantity > 0 ? 'INCREASE' : varianceQuantity < 0 ? 'DECREASE' : 'NO_CHANGE';

      transaction.update(itemRef, {
        currentStock: normalizedNewStock,
        updatedAt: now,
      });

      const countDoc: StockCount = {
        id: countId,
        itemId: countData.itemId,
        itemName,
        unit: itemUnit,
        systemStock,
        physicalStock: normalizedNewStock,
        varianceQuantity,
        varianceValue,
        rate,
        reason: trimmedReason,
        countedByUid: countData.countedByUid,
        countedByName: countData.countedByName,
        ...(countData.actorRole ? { actorRole: countData.actorRole } : {}),
        adjustmentType,
        restaurantId,
        createdAt: now,
      };
      transaction.set(countRef, countDoc);

      const signedDiff = `${varianceQuantity > 0 ? '+' : ''}${varianceQuantity}`;
      const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
      const txn: StockTransaction = {
        id: txnRef.id,
        itemId: countData.itemId,
        itemName,
        unit: itemUnit,
        type: 'PHYSICAL_ADJUSTMENT',
        quantity: varianceQuantity,
        previousStock: systemStock,
        newStock: normalizedNewStock,
        rate,
        value: Math.abs(varianceValue),
        staffUid: countData.countedByUid,
        staffName: countData.countedByName,
        actorUid: countData.countedByUid,
        actorName: countData.countedByName,
        referenceId: countId,
        reason: `Stock Adjustment: ${systemStock} ${itemUnit} -> ${normalizedNewStock} ${itemUnit} (${signedDiff} ${itemUnit}). Reason: ${trimmedReason}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(txnRef, txn);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: countData.countedByUid,
        actorName: countData.countedByName,
        ...(countData.actorRole ? { actorRole: countData.actorRole } : {}),
        action: countData.requireChange ? 'MANUAL_STOCK_ADJUSTMENT' : 'PHYSICAL_STOCK_ADJUSTMENT',
        entity: 'StockCount',
        entityId: countId,
        details: `Adjusted ${itemName}: ${systemStock} ${itemUnit} -> ${normalizedNewStock} ${itemUnit} (${signedDiff} ${itemUnit}). Reason: ${trimmedReason}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return countId;
  } catch (err) {
    if (err instanceof StockAdjustmentValidationError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/stockCounts`);
  }
}

/**
 * Vendor Payment
 */
export async function executeVendorPaymentTransaction(
  restaurantId: string,
  paymentData: {
    vendorId: string;
    vendorName: string;
    purchaseId?: string;
    billNumber?: string;
    amount: number;
    paymentMode: VendorPayment['paymentMode'];
    paymentDate?: string;
    reference?: string;
    notes?: string;
    recordedByUid: string;
    recordedByName: string;
  }
): Promise<string> {
  const amountToPay = Number(paymentData.amount);
  if (!amountToPay || amountToPay <= 0) {
    throw new Error('Payment amount must be greater than zero.');
  }

  const payRef = doc(getTenantCol(restaurantId, 'vendorPayments'));
  const paymentId = payRef.id;
  const now = new Date().toISOString();
  const paymentDate = paymentData.paymentDate || now.slice(0, 10);

  try {
    await runTransaction(db, async (transaction) => {
      // 1. Read vendor
      const vendorRef = getTenantDoc(restaurantId, 'vendors', paymentData.vendorId);
      const vendorSnap = await transaction.get(vendorRef);
      if (!vendorSnap.exists()) {
        throw new Error('Vendor not found');
      }
      const vendor = vendorSnap.data() as Vendor;

      // 2. Read selected purchase/invoice if payment is invoice-specific
      let purchaseRef: ReturnType<typeof getTenantDoc> | null = null;
      let purchaseData: Purchase | null = null;
      let newPaidAmount = 0;
      let newRemainingAmount = 0;
      let newPurchasePaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' = 'UNPAID';

      if (paymentData.purchaseId) {
        purchaseRef = getTenantDoc(restaurantId, 'purchases', paymentData.purchaseId);
        const purchaseSnap = await transaction.get(purchaseRef);
        if (!purchaseSnap.exists()) {
          throw new Error('Purchase invoice not found');
        }
        purchaseData = purchaseSnap.data() as Purchase;

        if (purchaseData.vendorId !== paymentData.vendorId) {
          throw new Error('Selected purchase invoice does not belong to this vendor');
        }

        const netAmount = Number(purchaseData.netAmount) || 0;
        let currentPaid = 0;
        if (purchaseData.paidAmount !== undefined) {
          currentPaid = Number(purchaseData.paidAmount) || 0;
        } else if (purchaseData.paymentStatus === 'paid' || purchaseData.paymentStatus === 'PAID') {
          currentPaid = netAmount;
        }

        const currentRemaining =
          purchaseData.remainingAmount !== undefined
            ? Number(purchaseData.remainingAmount)
            : Math.max(0, netAmount - currentPaid);

        // Validate payment does not exceed applicable invoice outstanding
        if (amountToPay > currentRemaining + 0.01) {
          throw new Error(
            `Payment amount ₹${amountToPay.toFixed(2)} exceeds invoice remaining balance of ₹${currentRemaining.toFixed(2)}.`
          );
        }

        newPaidAmount = Number((currentPaid + amountToPay).toFixed(2));
        newRemainingAmount = Number(Math.max(0, netAmount - newPaidAmount).toFixed(2));

        if (newRemainingAmount <= 0.01) {
          newPurchasePaymentStatus = 'PAID';
        } else if (newPaidAmount > 0) {
          newPurchasePaymentStatus = 'PARTIALLY_PAID';
        } else {
          newPurchasePaymentStatus = 'UNPAID';
        }

        transaction.update(purchaseRef, {
          paidAmount: newPaidAmount,
          remainingAmount: newRemainingAmount,
          paymentStatus: newPurchasePaymentStatus,
          updatedAt: now,
        });
      }

      // 5. Update vendor balances
      const newPaid = Number(((vendor.totalPaid || 0) + amountToPay).toFixed(2));
      const newDue = Number(((vendor.currentDue || 0) - amountToPay).toFixed(2));

      transaction.update(vendorRef, {
        totalPaid: newPaid,
        currentDue: newDue,
        updatedAt: now,
      });

      // 7. Create Vendor Payment Ledger Doc
      const resolvedBill = paymentData.billNumber || purchaseData?.billNumber || '';
      const payDoc: VendorPayment = {
        id: paymentId,
        vendorId: paymentData.vendorId,
        vendorName: paymentData.vendorName || vendor.name,
        purchaseId: paymentData.purchaseId || '',
        billNumber: resolvedBill,
        amount: amountToPay,
        paymentMode: paymentData.paymentMode,
        paymentDate,
        reference: paymentData.reference || '',
        notes: paymentData.notes || '',
        recordedByUid: paymentData.recordedByUid,
        recordedByName: paymentData.recordedByName,
        restaurantId,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(payRef, payDoc);

      // 11. Create Audit Log
      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: paymentData.recordedByUid,
        actorName: paymentData.recordedByName,
        action: 'VENDOR_PAYMENT_RECORDED',
        entity: 'VendorPayment',
        entityId: paymentId,
        details: `Disbursed ₹${amountToPay.toFixed(2)} to ${vendor.name} via ${paymentData.paymentMode} (Ref: ${
          paymentData.reference || 'N/A'
        })${
          resolvedBill
            ? ` against Bill #${resolvedBill} [Invoice Status: ${purchaseData ? newPurchasePaymentStatus : 'N/A'}]`
            : ''
        }. Vendor remaining due: ₹${newDue.toFixed(2)}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });

    return paymentId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/vendorPayments`);
    throw err;
  }
}

/**
 * Reconcile existing unlinked payment with an invoice
 */
export async function reconcilePaymentWithPurchase(
  restaurantId: string,
  params: {
    paymentId: string;
    purchaseId: string;
    recordedByUid: string;
    recordedByName: string;
  }
): Promise<void> {
  const now = new Date().toISOString();
  try {
    await runTransaction(db, async (transaction) => {
      // 1. Read payment
      const payRef = getTenantDoc(restaurantId, 'vendorPayments', params.paymentId);
      const paySnap = await transaction.get(payRef);
      if (!paySnap.exists()) {
        throw new Error('Payment record not found');
      }
      const payment = paySnap.data() as VendorPayment;

      // 2. Read purchase
      const purchaseRef = getTenantDoc(restaurantId, 'purchases', params.purchaseId);
      const purchaseSnap = await transaction.get(purchaseRef);
      if (!purchaseSnap.exists()) {
        throw new Error('Purchase invoice not found');
      }
      const purchase = purchaseSnap.data() as Purchase;

      if (payment.vendorId !== purchase.vendorId) {
        throw new Error('Vendor mismatch: Payment and Invoice belong to different vendors.');
      }

      if (payment.purchaseId && payment.purchaseId === purchase.id) {
        throw new Error('This payment is already linked to this invoice.');
      }

      const netAmount = Number(purchase.netAmount) || 0;
      let currentPaid = 0;
      if (purchase.paidAmount !== undefined) {
        currentPaid = Number(purchase.paidAmount) || 0;
      } else if (purchase.paymentStatus === 'paid' || purchase.paymentStatus === 'PAID') {
        currentPaid = netAmount;
      }

      const currentRemaining =
        purchase.remainingAmount !== undefined
          ? Number(purchase.remainingAmount)
          : Math.max(0, netAmount - currentPaid);

      if (payment.amount > currentRemaining + 0.01) {
        throw new Error(
          `Payment voucher amount (₹${payment.amount.toFixed(2)}) exceeds invoice remaining balance (₹${currentRemaining.toFixed(2)}).`
        );
      }

      const newPaidAmount = Number((currentPaid + payment.amount).toFixed(2));
      const newRemainingAmount = Number(Math.max(0, netAmount - newPaidAmount).toFixed(2));
      const newStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
        newRemainingAmount <= 0.01 ? 'PAID' : newPaidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID';

      // Update purchase
      transaction.update(purchaseRef, {
        paidAmount: newPaidAmount,
        remainingAmount: newRemainingAmount,
        paymentStatus: newStatus,
        updatedAt: now,
      });

      // Update payment record with purchaseId and billNumber
      transaction.update(payRef, {
        purchaseId: purchase.id,
        billNumber: purchase.billNumber,
        updatedAt: now,
      });

      // Audit Log
      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: params.recordedByUid,
        actorName: params.recordedByName,
        action: 'PAYMENT_RECONCILED_WITH_INVOICE',
        entity: 'Purchase',
        entityId: purchase.id,
        details: `Reconciled existing payment voucher ${payment.id} (₹${payment.amount.toFixed(2)}) with Bill #${
          purchase.billNumber
        }. New invoice status: ${newStatus}.`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/purchases`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// PURCHASE ORDER (PO) LIFECYCLE WORKFLOW
// ---------------------------------------------------------------------------

export async function updateVendorContact(
  restaurantId: string,
  vendorId: string,
  phone: string,
  actorUid?: string,
  actorName?: string
): Promise<void> {
  try {
    const vendorRef = getTenantDoc(restaurantId, 'vendors', vendorId);
    await updateDoc(vendorRef, {
      phone,
      mobile: phone,
      updatedAt: new Date().toISOString(),
    });
    if (actorUid && actorName) {
      await logAuditEvent(
        restaurantId,
        actorUid,
        actorName,
        'VENDOR_CONTACT_UPDATED',
        'Vendor',
        vendorId,
        `Updated vendor contact number to ${phone}`
      );
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `restaurants/${restaurantId}/vendors/${vendorId}`);
    throw err;
  }
}

export async function createPurchaseOrder(
  restaurantId: string,
  poData: {
    poNumber?: string;
    vendorId: string;
    vendorName: string;
    vendorPhone?: string;
    items: {
      itemId: string;
      itemName: string;
      unit: string;
      orderedQty: number;
      estimatedRate: number;
      estimatedAmount: number;
      reason?: string;
    }[];
    actorUid: string;
    actorName: string;
  }
): Promise<string> {
  const poRef = doc(getTenantCol(restaurantId, 'purchaseOrders'));
  const now = new Date().toISOString();
  const normalizedPoItems = poData.items.map((i) => {
    const qty = Number(i.orderedQty) || 0;
    const rate = Number(i.estimatedRate) || 0;
    const lineAmount = Number((qty * rate).toFixed(2));
    return {
      itemId: i.itemId,
      itemName: i.itemName,
      unit: i.unit,
      orderedQty: qty,
      recommendedQuantity: qty,
      estimatedRate: rate,
      estimatedAmount: lineAmount,
      reason: i.reason || 'Store replenishment',
      receivedQty: 0,
      missingQty: qty,
      previouslyReceivedQty: 0,
      itemStatus: 'MISSING' as const,
    };
  });
  const totalEstimated = Number(
    normalizedPoItems.reduce((sum, item) => sum + item.estimatedAmount, 0).toFixed(2)
  );

  const po: PurchaseOrder = {
    id: poRef.id,
    poNumber: poData.poNumber || `PO-${Date.now().toString().slice(-6)}`,
    vendorId: poData.vendorId,
    vendorName: poData.vendorName,
    vendorPhone: poData.vendorPhone || '',
    status: 'DRAFT',
    items: normalizedPoItems,
    totalEstimatedAmount: totalEstimated,
    estimatedTotal: totalEstimated,
    actualReceivedTotal: 0,
    restaurantId,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await setDoc(poRef, po);
    await logAuditEvent(
      restaurantId,
      poData.actorUid,
      poData.actorName,
      'PURCHASE_ORDER_CREATED',
      'PurchaseOrder',
      poRef.id,
      `Created Purchase Order ${po.poNumber} for vendor ${po.vendorName} (${po.items.length} items, total ₹${totalEstimated.toFixed(2)})`
    );
    return poRef.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/purchaseOrders`);
    throw err;
  }
}

/**
 * Updates items (quantities & rates) on a DRAFT Purchase Order without any tax calculations.
 * Line Amount = Quantity x Rate, Grand Total = Sum of Line Amounts.
 */
export async function updateDraftPurchaseOrder(
  restaurantId: string,
  poId: string,
  poNumber: string,
  items: {
    itemId: string;
    itemName: string;
    unit: string;
    orderedQty: number;
    estimatedRate: number;
    reason?: string;
  }[],
  actorUid: string,
  actorName: string
): Promise<void> {
  const poRef = getTenantDoc(restaurantId, 'purchaseOrders', poId);
  const now = new Date().toISOString();

  const normalizedItems = items
    .filter((i) => (Number(i.orderedQty) || 0) > 0)
    .map((i) => {
      const qty = Number(i.orderedQty) || 0;
      const rate = Math.max(0, Number(i.estimatedRate) || 0);
      const lineAmount = Number((qty * rate).toFixed(2));
      return {
        itemId: i.itemId,
        itemName: i.itemName,
        unit: i.unit,
        orderedQty: qty,
        recommendedQuantity: qty,
        estimatedRate: rate,
        estimatedAmount: lineAmount,
        reason: i.reason || 'Store replenishment',
        receivedQty: 0,
        missingQty: qty,
        previouslyReceivedQty: 0,
        itemStatus: 'MISSING' as const,
      };
    });

  if (normalizedItems.length === 0) {
    throw new Error('Purchase Order must contain at least one item with quantity greater than 0.');
  }

  const grandTotal = Number(
    normalizedItems.reduce((sum, item) => sum + item.estimatedAmount, 0).toFixed(2)
  );

  try {
    await updateDoc(poRef, {
      items: normalizedItems,
      estimatedTotal: grandTotal,
      totalEstimatedAmount: grandTotal,
      updatedAt: now,
    });
    await logAuditEvent(
      restaurantId,
      actorUid,
      actorName,
      'PURCHASE_ORDER_UPDATED',
      'PurchaseOrder',
      poId,
      `Updated Purchase Order ${poNumber} (${normalizedItems.length} items, grand total ₹${grandTotal.toFixed(2)})`
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `restaurants/${restaurantId}/purchaseOrders/${poId}`);
    throw err;
  }
}

export async function updatePurchaseOrderStatus(
  restaurantId: string,
  poId: string,
  status: import('../types').PurchaseOrderStatus,
  actorUid: string,
  actorName: string,
  extraData?: {
    sentAt?: string;
    whatsappSessionInfo?: string;
    whatsappMessageId?: string;
    vendorPhone?: string;
    cancelReason?: string;
  }
): Promise<void> {
  try {
    const poRef = getTenantDoc(restaurantId, 'purchaseOrders', poId);
    const now = new Date().toISOString();
    const updates: Partial<PurchaseOrder> & Record<string, any> = {
      status,
      updatedAt: now,
    };

    if (status === 'SENT') {
      updates.sentAt = extraData?.sentAt || now;
      updates.sentByUid = actorUid;
      updates.sentByName = actorName;
      if (extraData?.whatsappSessionInfo) {
        updates.whatsappSessionInfo = extraData.whatsappSessionInfo;
      }
      if (extraData?.whatsappMessageId) {
        updates.whatsappMessageId = extraData.whatsappMessageId;
      }
      if (extraData?.vendorPhone) {
        updates.vendorPhone = extraData.vendorPhone;
      }
    }

    await updateDoc(poRef, updates);

    let auditAction = 'PURCHASE_ORDER_STATUS_UPDATED';
    if (status === 'SENT') auditAction = 'PURCHASE_ORDER_SENT';
    if (status === 'PENDING_SEND') auditAction = 'PURCHASE_ORDER_PENDING_SEND';
    if (status === 'CANCELLED') auditAction = 'PURCHASE_ORDER_CANCELLED';

    await logAuditEvent(
      restaurantId,
      actorUid,
      actorName,
      auditAction,
      'PurchaseOrder',
      poId,
      `Purchase Order status updated to ${status}${extraData?.cancelReason ? ` (${extraData.cancelReason})` : ''}`
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `restaurants/${restaurantId}/purchaseOrders/${poId}`);
    throw err;
  }
}

export interface ReceiveOrderLineItem {
  itemId: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  newlyReceivedQty: number; // strictly what is arriving now
  actualRate: number;       // vendor invoice rate
  estimatedRate: number;    // original PO estimate
  estimatedAmount: number;
  itemStatus: 'RECEIVED' | 'PARTIALLY_RECEIVED' | 'MISSING';
}

export interface ReceiveOrderTransactionParams {
  restaurantId: string;
  poId: string;
  billNumber: string;
  billDate: string;
  vendorInvoiceTotal: number;
  isOverride: boolean;
  overrideReason?: string;
  invoiceImageUrl?: string;
  invoiceImagePath?: string;
  items: ReceiveOrderLineItem[];
  recordedByUid: string;
  recordedByName: string;
  priceHikeThresholdPercent?: number;
  receiveSubmissionId?: string;
}

export async function receivePurchaseOrderTransaction(
  params: ReceiveOrderTransactionParams
): Promise<{ purchaseId: string; poStatus: import('../types').PurchaseOrderStatus }> {
  const {
    restaurantId,
    poId,
    billNumber,
    billDate,
    vendorInvoiceTotal,
    isOverride,
    overrideReason,
    invoiceImageUrl,
    invoiceImagePath,
    items,
    recordedByUid,
    recordedByName,
    priceHikeThresholdPercent = 2.0,
    receiveSubmissionId,
  } = params;

  try {
    return await runTransaction(db, async (transaction) => {
      const now = new Date().toISOString();
      const poRef = getTenantDoc(restaurantId, 'purchaseOrders', poId);
      const poSnap = await transaction.get(poRef);

      if (!poSnap.exists()) {
        throw new Error(`Purchase Order ${poId} not found.`);
      }

      const poData = poSnap.data() as PurchaseOrder;

      if (receiveSubmissionId && poData.lastReceiveSubmissionId === receiveSubmissionId) {
        throw new Error(`Delivery receipt for ${poData.poNumber} has already been recorded.`);
      }
      if (poData.status === 'RECEIVED') {
        throw new Error(`Purchase Order ${poData.poNumber} has already been fully received.`);
      }
      if (poData.status === 'CANCELLED') {
        throw new Error(`Purchase Order ${poData.poNumber} was cancelled and cannot be received.`);
      }

      // Read vendor
      const vendorRef = getTenantDoc(restaurantId, 'vendors', poData.vendorId);
      const vendorSnap = await transaction.get(vendorRef);
      if (!vendorSnap.exists()) {
        throw new Error(`Vendor ${poData.vendorId} not found.`);
      }
      const vendorData = vendorSnap.data() as Vendor;

      // Filter line items with newly received quantity > 0
      const receivedItems = items.filter((i) => i.newlyReceivedQty > 0);
      if (receivedItems.length === 0) {
        throw new Error('Please specify a received quantity greater than 0 for at least one item.');
      }

      // Read all corresponding item documents
      const itemSnaps: { itemDoc: Item; itemRef: any; input: ReceiveOrderLineItem }[] = [];
      for (const row of receivedItems) {
        const itemRef = getTenantDoc(restaurantId, 'items', row.itemId);
        const itemSnap = await transaction.get(itemRef);
        if (!itemSnap.exists()) {
          throw new Error(`Item ${row.itemName} (${row.itemId}) not found in database.`);
        }
        itemSnaps.push({
          itemDoc: itemSnap.data() as Item,
          itemRef,
          input: row,
        });
      }

      // Calculate calculated invoice total
      let calculatedInvoiceTotal = 0;
      const purchaseItemRows: PurchaseItemRow[] = [];
      const priceHikesDetected: { name: string; oldRate: number; newRate: number; pct: number }[] = [];

      for (const { itemDoc, itemRef, input } of itemSnaps) {
        const lineTotal = Number((input.newlyReceivedQty * input.actualRate).toFixed(2));
        calculatedInvoiceTotal = Number((calculatedInvoiceTotal + lineTotal).toFixed(2));

        const prevRate = itemDoc.lastPurchaseRate || itemDoc.averageStockRate || input.estimatedRate;
        const hikeAbs = Math.max(0, input.actualRate - prevRate);
        const hikePct = prevRate > 0 ? (hikeAbs / prevRate) * 100 : 0;
        const isHike = hikePct >= priceHikeThresholdPercent;

        purchaseItemRows.push({
          itemId: input.itemId,
          itemName: input.itemName,
          category: itemDoc.category || 'General',
          unit: input.unit,
          quantity: input.newlyReceivedQty,
          rate: input.actualRate,
          purchaseRate: input.actualRate,
          taxPercent: 0,
          total: lineTotal,
          amount: lineTotal,
          stockTreatment: 'ADD_TO_INVENTORY',
          previousRate: prevRate,
          priceHikeAbsolute: Number(hikeAbs.toFixed(2)),
          priceHikePercent: Number(hikePct.toFixed(2)),
          isPriceHike: isHike,
          currentStock: itemDoc.currentStock || 0,
          targetStockDays: itemDoc.targetStockDays || 15,
          isAboveTarget: (itemDoc.currentStock || 0) + input.newlyReceivedQty > (itemDoc.maximumStock || 9999),
        });

        // Price hike check
        const baselineRate = itemDoc.lastPurchaseRate || input.estimatedRate;
        if (baselineRate > 0 && input.actualRate > baselineRate) {
          const hikePct = ((input.actualRate - baselineRate) / baselineRate) * 100;
          if (hikePct >= priceHikeThresholdPercent) {
            priceHikesDetected.push({
              name: input.itemName,
              oldRate: baselineRate,
              newRate: input.actualRate,
              pct: Number(hikePct.toFixed(2)),
            });
          }
        }

        // Recalculate WAC strictly using the actual purchase rate
        const currentStock = getAuthoritativeAvailableStock(itemDoc);
        const currentRate = getAuthoritativeAverageRate(itemDoc) || input.actualRate;
        const newAverageStockRate = calculateWeightedAverageCost(
          currentStock,
          currentRate,
          input.newlyReceivedQty,
          input.actualRate
        );
        const newStock = Number((currentStock + input.newlyReceivedQty).toFixed(2));

        // Update item in inventory
        transaction.update(itemRef, {
          currentStock: newStock,
          averageStockRate: newAverageStockRate,
          lastPurchaseRate: input.actualRate,
          updatedAt: now,
        });
      }

      // Total difference check
      const totalDifference = Number(Math.abs(calculatedInvoiceTotal - vendorInvoiceTotal).toFixed(2));

      // Generate Purchase ID
      const purchaseRef = doc(getTenantCol(restaurantId, 'purchases'));
      const purchaseId = purchaseRef.id;

      // Stock transaction entries
      for (const { itemDoc, input } of itemSnaps) {
        const stockTxRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
        const stockTx: StockTransaction = {
          id: stockTxRef.id,
          itemId: input.itemId,
          itemName: input.itemName,
          unit: input.unit || itemDoc.unit,
          type: 'PURCHASE_RECEIVE',
          quantity: input.newlyReceivedQty,
          rate: input.actualRate,
          value: Number((input.newlyReceivedQty * input.actualRate).toFixed(2)),
          referenceId: purchaseId,
          reason: `PO ${poData.poNumber} Receive (Bill #${billNumber})`,
          restaurantId,
          createdAt: now,
          actorUid: recordedByUid,
          actorName: recordedByName,
        };
        transaction.set(stockTxRef, stockTx);
      }

      // Update Vendor Due & Total Purchases
      const currentVendorPurchases = vendorData.totalPurchases || 0;
      const currentVendorDue = vendorData.currentDue || 0;
      transaction.update(vendorRef, {
        totalPurchases: Number((currentVendorPurchases + calculatedInvoiceTotal).toFixed(2)),
        currentDue: Number((currentVendorDue + calculatedInvoiceTotal).toFixed(2)),
        updatedAt: now,
      });

      // Create Purchase Record
      const purchaseRecord: Purchase = {
        id: purchaseId,
        billNumber,
        billDate,
        vendorId: poData.vendorId,
        vendorName: poData.vendorName,
        totalAmount: calculatedInvoiceTotal,
        subtotalAmount: calculatedInvoiceTotal,
        taxAmount: 0,
        netAmount: calculatedInvoiceTotal,
        paidAmount: 0,
        remainingAmount: calculatedInvoiceTotal,
        paymentStatus: 'UNPAID',
        source: 'PURCHASE_ORDER',
        stockPurchaseSubtotal: calculatedInvoiceTotal,
        nonStockPurchaseSubtotal: 0,
        customItemsCount: 0,
        isOverride: Boolean(isOverride || priceHikesDetected.length > 0 || totalDifference > 0.01),
        overrideReason:
          overrideReason ||
          (priceHikesDetected.length > 0
            ? `Price hike verified on ${priceHikesDetected.map((h) => h.name).join(', ')}`
            : totalDifference > 0.01
            ? `Invoice amount difference ₹${totalDifference.toFixed(2)} accepted`
            : 'Standard receipt'),
        itemsCount: purchaseItemRows.length,
        items: purchaseItemRows,
        poId: poData.id,
        poNumber: poData.poNumber,
        ...(receiveSubmissionId ? { receiveSubmissionId } : {}),
        receivedAt: now,
        invoiceImageUrl: invoiceImageUrl || '',
        invoiceImagePath: invoiceImagePath || '',
        recordedByUid,
        recordedByName,
        restaurantId,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(purchaseRef, purchaseRecord);

      // Compute updated PO items and overall status
      const existingPoItems = poData.items || [];
      let totalOrderedAll = 0;
      let totalReceivedAll = 0;

      const updatedPoItems = existingPoItems.map((original) => {
        const matched = items.find((i) => i.itemId === original.itemId);
        const ordered = original.orderedQty || original.recommendedQuantity || 0;
        const prevReceived = original.previouslyReceivedQty || original.receivedQty || 0;
        const newlyReceived = matched?.newlyReceivedQty || 0;
        const totalReceived = Number((prevReceived + newlyReceived).toFixed(2));
        const missing = Number(Math.max(0, ordered - totalReceived).toFixed(2));
        const actualRate = matched?.actualRate ?? original.actualRate ?? original.estimatedRate;
        const actualAmount = Number((totalReceived * actualRate).toFixed(2));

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
          itemStatus,
        };
      });

      const poStatus: import('../types').PurchaseOrderStatus =
        totalReceivedAll >= totalOrderedAll && totalOrderedAll > 0
          ? 'RECEIVED'
          : totalReceivedAll > 0
          ? 'PARTIALLY_RECEIVED'
          : poData.status;

      // Update PO
      const poUpdates: Partial<PurchaseOrder> & Record<string, any> = {
        status: poStatus,
        items: updatedPoItems,
        purchaseId,
        invoiceId: billNumber,
        billNumber,
        receivedAt: now,
        receivedByUid: recordedByUid,
        receivedByName: recordedByName,
        actualReceivedTotal: Number(((poData.actualReceivedTotal || 0) + calculatedInvoiceTotal).toFixed(2)),
        invoiceTotal: vendorInvoiceTotal,
        calculatedInvoiceTotal,
        totalDifference,
        ...(receiveSubmissionId ? { lastReceiveSubmissionId: receiveSubmissionId } : {}),
        updatedAt: now,
      };

      if (invoiceImageUrl) poUpdates.invoiceImageUrl = invoiceImageUrl;
      if (invoiceImagePath) poUpdates.invoiceImagePath = invoiceImagePath;

      transaction.update(poRef, poUpdates);

      // Record Audit Logs
      const auditRef1 = doc(getTenantCol(restaurantId, 'auditLogs'));
      const auditLog1: AuditLog = {
        id: auditRef1.id,
        actorUid: recordedByUid,
        actorName: recordedByName,
        action: poStatus === 'RECEIVED' ? 'PURCHASE_ORDER_RECEIVED' : 'PURCHASE_ORDER_PARTIALLY_RECEIVED',
        entity: 'PurchaseOrder',
        entityId: poData.id,
        details: `Received inward delivery for ${poData.poNumber} (Bill #${billNumber}, ₹${calculatedInvoiceTotal.toFixed(
          2
        )}). Status: ${poStatus}.`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef1, auditLog1);

      const auditRef2 = doc(getTenantCol(restaurantId, 'auditLogs'));
      const auditLog2: AuditLog = {
        id: auditRef2.id,
        actorUid: recordedByUid,
        actorName: recordedByName,
        action: 'INVOICE_VERIFIED',
        entity: 'Purchase',
        entityId: purchaseId,
        details: `Verified Invoice Bill #${billNumber} for Vendor ${poData.vendorName}. Total: ₹${calculatedInvoiceTotal.toFixed(
          2
        )} (Difference: ₹${totalDifference.toFixed(2)}).`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef2, auditLog2);

      if (isOverride || priceHikesDetected.length > 0) {
        const auditRef3 = doc(getTenantCol(restaurantId, 'auditLogs'));
        const auditLog3: AuditLog = {
          id: auditRef3.id,
          actorUid: recordedByUid,
          actorName: recordedByName,
          action: 'INVOICE_PRICE_OVERRIDE',
          entity: 'Purchase',
          entityId: purchaseId,
          details: `Invoice price override applied: ${overrideReason || 'Price hike / mismatch confirmed'}`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(auditRef3, auditLog3);
      }

      // Notifications for price hike
      if (priceHikesDetected.length > 0) {
        const notifRef = doc(getTenantCol(restaurantId, 'notifications'));
        const notification: NotificationItem = {
          id: notifRef.id,
          title: `Price Hike Alert: PO ${poData.poNumber}`,
          message: `${priceHikesDetected
            .map((h) => `${h.name} up +${h.pct}% (₹${h.oldRate} → ₹${h.newRate})`)
            .join('; ')} on Bill #${billNumber} from ${poData.vendorName}.`,
          type: 'PRICE_HIKE',
          severity: 'warning',
          isRead: false,
          restaurantId,
          createdAt: now,
        };
        transaction.set(notifRef, notification);
      }

      return { purchaseId, poStatus };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/purchaseOrders/${poId}`);
    throw err;
  }
}

// ==========================================
// AUTHORIZED DIRECT-ACTIVE TEAM MEMBERS
// ==========================================

export async function addActiveTeamMember(
  restaurantId: string,
  restaurantName: string,
  caller: { uid: string; name: string; role: UserRole },
  params: {
    fullName: string;
    email: string;
    role: UserRole;
    departmentId?: string | null;
    departmentName?: string | null;
  }
): Promise<{ success: boolean; memberId?: string; error?: string }> {
  if (!restaurantId) {
    return { success: false, error: 'Restaurant ID is required' };
  }

  const fullName = params.fullName.trim();
  const normalizedEmail = params.email.trim().toLowerCase();

  if (!fullName || fullName.length < 2) {
    return { success: false, error: 'Please enter a valid staff full name.' };
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!normalizedEmail || !emailRegex.test(normalizedEmail)) {
    return { success: false, error: 'Please enter a valid email address.' };
  }

  if (!['OWNER', 'MANAGER', 'STOREKEEPER', 'DEPARTMENT_STAFF'].includes(params.role)) {
    return { success: false, error: 'Invalid staff role specified.' };
  }

  if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
    return { success: false, error: 'Only restaurant Owners or Managers can authorize team members.' };
  }

  // RBAC Role Elevation Protection: Managers cannot grant Owner or Manager roles
  if (caller.role === 'MANAGER' && (params.role === 'OWNER' || params.role === 'MANAGER')) {
    return { success: false, error: 'Managers can only authorize Storekeeper or Department Staff roles.' };
  }

  try {
    // 1. Check if user already exists as an active member in this restaurant's users subcollection
    const usersColRef = collection(db, 'restaurants', restaurantId, 'users');
    const existingUsersSnap = await getDocs(usersColRef);
    const existingUserDoc = existingUsersSnap.docs.find((d) => {
      const u = d.data() as RestaurantUser;
      return Boolean(u.email && u.email.trim().toLowerCase() === normalizedEmail);
    });

    if (existingUserDoc) {
      const u = existingUserDoc.data() as RestaurantUser;
      const isAlreadyActive =
        u.status !== 'inactive' &&
        u.status !== 'INACTIVE' &&
        u.accountStatus !== 'SUSPENDED';

      if (isAlreadyActive) {
        return {
          success: false,
          error: 'This email is already an active team member.',
        };
      }
    }

    // 2. Check if active authorization already exists in authorizations subcollection
    const authColRef = collection(db, 'restaurants', restaurantId, 'authorizations');
    const existingAuthSnap = await getDocs(
      query(authColRef, where('email', '==', normalizedEmail))
    );

    const activeAuthDoc = existingAuthSnap.docs.find((d) => {
      const a = d.data() as StaffAuthorization;
      return a.status === 'ACTIVE' && a.accountStatus !== 'SUSPENDED';
    });

    if (activeAuthDoc) {
      return {
        success: false,
        error: 'This email is already an active team member.',
      };
    }

    // 3. Check for any non-active authorization (PENDING, PENDING_ACTIVATION, INACTIVE) to update instead of creating duplicate
    const existingNonActiveAuthDoc = existingAuthSnap.docs.find((d) => {
      const a = d.data() as StaffAuthorization;
      return a.status !== 'ACTIVE' || a.accountStatus === 'SUSPENDED';
    });

    // Check for any legacy PENDING invitation and migrate it directly to ACTIVE
    const invColRef = collection(db, 'restaurants', restaurantId, 'invitations');
    const existingInvSnap = await getDocs(
      query(invColRef, where('email', '==', normalizedEmail))
    );
    const legacyPendingInv = existingInvSnap.docs.find((d) => {
      const inv = d.data() as StaffInvitation;
      return inv.status === 'PENDING';
    });

    const now = new Date().toISOString();
    const batch = writeBatch(db);

    // Reuse existing doc if updating non-active authorization, migrating legacy invitation, or create new doc
    const targetAuthRef = existingNonActiveAuthDoc
      ? existingNonActiveAuthDoc.ref
      : legacyPendingInv
      ? doc(authColRef, legacyPendingInv.id)
      : doc(authColRef);

    // If an existing real UID is already known for this user in this restaurant, preserve/attach it.
    // Otherwise, DO NOT invent a fake UID - leave attachedUid null so real UID attaches upon login.
    const realUid =
      existingUserDoc?.id ||
      (existingNonActiveAuthDoc?.data() as StaffAuthorization | undefined)?.attachedUid ||
      null;

    const authData: StaffAuthorization = {
      id: targetAuthRef.id,
      restaurantId,
      restaurantName: restaurantName || 'Restaurant',
      email: normalizedEmail,
      fullName,
      role: params.role,
      departmentId: params.departmentId || null,
      departmentName: params.departmentName || null,
      status: 'ACTIVE',
      accountStatus: 'ACTIVE',
      authorizedByUid: caller.uid,
      authorizedByName: caller.name || 'Authorized Manager',
      authorizedByRole: caller.role,
      authorizedAt: now,
      ...(realUid ? { attachedUid: realUid } : {}),
    };

    // If migrating legacy invitation, mark the legacy record as ACCEPTED / migrated
    if (legacyPendingInv) {
      batch.update(legacyPendingInv.ref, {
        status: 'ACCEPTED',
        acceptedAt: now,
        acceptedByUid: caller.uid,
      });
    }

    // If an inactive restaurant user doc exists, reactivate them directly with their real UID
    if (existingUserDoc) {
      batch.update(existingUserDoc.ref, {
        name: fullName,
        role: params.role,
        departmentId: params.departmentId || null,
        departmentName: params.departmentName || null,
        status: 'ACTIVE',
        accountStatus: 'ACTIVE',
        authorizedByUid: caller.uid,
        authorizedByName: caller.name || 'Authorized Manager',
        authorizedAt: now,
        authorizationId: targetAuthRef.id,
      });
    }

    // Write the active staff authorization document
    batch.set(targetAuthRef, authData, { merge: true });

    // 4. Immutable Audit Log (TEAM_MEMBER_CREATED)
    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name || 'Authorized Manager',
      actorRole: caller.role,
      action: 'TEAM_MEMBER_CREATED',
      entity: 'TeamMember',
      entityId: targetAuthRef.id,
      details: `Team member ${fullName} (${normalizedEmail}) authorized with role ${params.role}${
        params.departmentName ? ` in ${params.departmentName}` : ''
      }`,
      targetEmail: normalizedEmail,
      targetRole: params.role,
      department: params.departmentName || 'All Departments',
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();
    return { success: true, memberId: targetAuthRef.id };
  } catch (err: any) {
    console.error('[addActiveTeamMember] Technical diagnostic error:', {
      code: err?.code,
      message: err?.message,
      operation: 'Firestore batch write to authorizations and auditLogs',
      path: `restaurants/${restaurantId}/authorizations`,
      error: err,
    });
    return {
      success: false,
      error: err?.message || 'Unable to add team member. Please try again.',
    };
  }
}

// Backward-compatible alias for existing call sites
export async function inviteTeamMember(
  restaurantId: string,
  restaurantName: string,
  caller: { uid: string; name: string; role: UserRole },
  params: {
    fullName: string;
    email: string;
    role: UserRole;
    departmentId?: string | null;
    departmentName?: string | null;
  }
): Promise<{ success: boolean; invitationId?: string; error?: string }> {
  const result = await addActiveTeamMember(restaurantId, restaurantName, caller, params);
  return {
    success: result.success,
    invitationId: result.memberId,
    error: result.error,
  };
}

export async function updateTeamMemberName(
  restaurantId: string,
  memberId: string,
  newName: string,
  caller: { uid: string; name: string; role: UserRole }
): Promise<{ success: boolean; normalizedName?: string; error?: string }> {
  try {
    if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
      return { success: false, error: 'Only Owners or Managers can rename team members.' };
    }

    const validation = validateDisplayName(newName);
    if (!validation.valid) {
      return { success: false, error: validation.error || 'Invalid display name.' };
    }

    const normalizedName = validation.normalized;
    const now = new Date().toISOString();

    // Locate member across users and authorizations subcollections
    let userDocRef = doc(db, 'restaurants', restaurantId, 'users', memberId);
    let userSnap = await getDoc(userDocRef);

    let authDocRef = doc(db, 'restaurants', restaurantId, 'authorizations', memberId);
    let authSnap = await getDoc(authDocRef);

    if (!authSnap.exists()) {
      const authByUidQuery = query(
        collection(db, 'restaurants', restaurantId, 'authorizations'),
        where('attachedUid', '==', memberId),
        limit(1)
      );
      const authByUidSnap = await getDocs(authByUidQuery);
      if (!authByUidSnap.empty) {
        authSnap = authByUidSnap.docs[0];
        authDocRef = authSnap.ref;
      }
    }

    // If memberId was an authorization ID and attachedUid points to a users/{uid} doc
    if (!userSnap.exists() && authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      if (authData.attachedUid) {
        const linkedUserRef = doc(db, 'restaurants', restaurantId, 'users', authData.attachedUid);
        const linkedUserSnap = await getDoc(linkedUserRef);
        if (linkedUserSnap.exists()) {
          userSnap = linkedUserSnap;
          userDocRef = linkedUserRef;
        }
      }
    }

    if (!userSnap.exists() && !authSnap.exists()) {
      return { success: false, error: 'Team member record not found.' };
    }

    const userData = userSnap.exists() ? (userSnap.data() as RestaurantUser) : null;
    const authData = authSnap.exists() ? (authSnap.data() as StaffAuthorization) : null;
    const targetRole: UserRole = userData?.role || authData?.role || 'DEPARTMENT_STAFF';
    const targetUid = userData?.uid || authData?.attachedUid || memberId;
    const targetEmail = userData?.email || authData?.email || '';
    const previousName = userData?.name || authData?.fullName || 'Team Member';

    if (targetRole === 'OWNER' && caller.role !== 'OWNER') {
      return { success: false, error: 'Only the Restaurant Owner can edit the Owner display name.' };
    }

    if (caller.role === 'MANAGER' && (targetRole === 'OWNER' || targetRole === 'MANAGER')) {
      return { success: false, error: 'Managers can only edit names for Storekeeper and Department Staff.' };
    }

    if (previousName === normalizedName) {
      return { success: true, normalizedName };
    }

    const batch = writeBatch(db);

    if (userSnap.exists()) {
      batch.update(userDocRef, {
        name: normalizedName,
        nameUpdatedAt: now,
      });
    }

    if (authSnap.exists()) {
      batch.update(authDocRef, {
        fullName: normalizedName,
        nameUpdatedAt: now,
      });
    }

    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name,
      actorRole: caller.role,
      action: 'TEAM_MEMBER_NAME_UPDATED',
      entity: 'TeamMember',
      entityId: targetUid,
      details: `Updated team member display name from "${previousName}" to "${normalizedName}" (${targetEmail || targetUid})`,
      targetEmail,
      targetRole,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();
    return { success: true, normalizedName };
  } catch (err) {
    console.error('[updateTeamMemberName] Technical diagnostic error:', err);
    return { success: false, error: 'Unable to update team member display name. Please try again.' };
  }
}

export async function updateTeamMember(
  restaurantId: string,
  memberId: string,
  updates: {
    role?: UserRole;
    departmentId?: string | null;
    departmentName?: string | null;
    status?: 'ACTIVE' | 'INACTIVE';
    accountStatus?: 'ACTIVE' | 'SUSPENDED';
  },
  caller: { uid: string; name: string; role: UserRole }
): Promise<{ success: boolean; error?: string }> {
  try {
    if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
      return { success: false, error: 'Only Owners or Managers can update team members.' };
    }

    if (caller.uid === memberId) {
      return { success: false, error: 'You cannot modify your own role or account status.' };
    }

    if (caller.role === 'MANAGER' && (updates.role === 'OWNER' || updates.role === 'MANAGER')) {
      return { success: false, error: 'Managers cannot assign Owner or Manager roles.' };
    }

    const batch = writeBatch(db);
    const now = new Date().toISOString();
    let updatedName = 'Team Member';
    let updatedEmail = '';
    let existingRole: UserRole | null = null;

    // Check in users subcollection
    const userRef = doc(db, 'restaurants', restaurantId, 'users', memberId);
    const userSnap = await getDoc(userRef);
    if (userSnap.exists()) {
      const userData = userSnap.data() as RestaurantUser;
      existingRole = userData.role;
      if (userData.uid === caller.uid) {
        return { success: false, error: 'You cannot modify your own role or account status.' };
      }
      if (userData.role === 'OWNER' && caller.role !== 'OWNER') {
        return { success: false, error: 'Only the Restaurant Owner can modify Owner permissions.' };
      }
      if (caller.role === 'MANAGER' && (userData.role === 'OWNER' || userData.role === 'MANAGER')) {
        return { success: false, error: 'Managers can only update Storekeeper and Department Staff members.' };
      }
      updatedName = userData.name;
      updatedEmail = userData.email || '';
      batch.update(userRef, {
        ...updates,
      });
    }

    // Check in authorizations subcollection
    const authRef = doc(db, 'restaurants', restaurantId, 'authorizations', memberId);
    const authSnap = await getDoc(authRef);
    if (authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      existingRole = existingRole || authData.role;
      if (authData.attachedUid === caller.uid) {
        return { success: false, error: 'You cannot modify your own role or account status.' };
      }
      if (authData.role === 'OWNER' && caller.role !== 'OWNER') {
        return { success: false, error: 'Only the Restaurant Owner can modify Owner permissions.' };
      }
      if (caller.role === 'MANAGER' && (authData.role === 'OWNER' || authData.role === 'MANAGER')) {
        return { success: false, error: 'Managers can only update Storekeeper and Department Staff members.' };
      }
      updatedName = authData.fullName;
      updatedEmail = authData.email;
      batch.update(authRef, {
        ...updates,
      });
    } else {
      // Find authorization by attachedUid
      const authQuery = query(
        collection(db, 'restaurants', restaurantId, 'authorizations'),
        where('attachedUid', '==', memberId),
        limit(1)
      );
      const authQuerySnap = await getDocs(authQuery);
      if (!authQuerySnap.empty) {
        const authData = authQuerySnap.docs[0].data() as StaffAuthorization;
        if (authData.role === 'OWNER' && caller.role !== 'OWNER') {
          return { success: false, error: 'Only the Restaurant Owner can modify Owner permissions.' };
        }
        if (caller.role === 'MANAGER' && (authData.role === 'OWNER' || authData.role === 'MANAGER')) {
          return { success: false, error: 'Managers can only update Storekeeper and Department Staff members.' };
        }
        batch.update(authQuerySnap.docs[0].ref, {
          ...updates,
        });
      }
    }

    // Audit log
    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name,
      actorRole: caller.role,
      action: 'TEAM_MEMBER_UPDATED',
      entity: 'TeamMember',
      entityId: memberId,
      details: `Updated team member ${updatedName} (${updatedEmail}) - Role: ${updates.role || 'unchanged'}, Status: ${updates.status || 'unchanged'}`,
      targetEmail: updatedEmail,
      targetRole: updates.role || existingRole || 'DEPARTMENT_STAFF',
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();
    return { success: true };
  } catch (err) {
    console.error('[updateTeamMember] Technical diagnostic error:', err);
    return { success: false, error: 'Unable to update team member. Please try again.' };
  }
}

export async function revokeInvitation(
  restaurantId: string,
  invitationId: string,
  caller: { uid: string; name: string; role: UserRole }
): Promise<{ success: boolean; error?: string }> {
  try {
    const invRef = doc(db, 'restaurants', restaurantId, 'invitations', invitationId);
    const invSnap = await getDoc(invRef);
    if (!invSnap.exists()) {
      return { success: false, error: 'Invitation not found' };
    }
    const invData = invSnap.data() as StaffInvitation;
    const now = new Date().toISOString();

    const batch = writeBatch(db);
    batch.update(invRef, {
      status: 'REVOKED',
      updatedAt: now,
    });

    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name,
      actorRole: caller.role,
      action: 'TEAM_INVITATION_REVOKED',
      entity: 'StaffInvitation',
      entityId: invitationId,
      details: `Revoked pending invitation for ${invData.fullName} (${invData.email})`,
      targetEmail: invData.email,
      targetRole: invData.requestedRole,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();
    return { success: true };
  } catch (err) {
    console.error('[revokeInvitation] Technical diagnostic error:', err);
    return { success: false, error: 'Unable to revoke invitation. Please try again.' };
  }
}

export async function removeTeamMember(
  restaurantId: string,
  memberId: string,
  memberName: string,
  caller: { uid: string; name: string; role: UserRole }
): Promise<{ success: boolean; error?: string }> {
  try {
    if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
      return { success: false, error: 'Only Owners or Managers can remove team members.' };
    }

    if (caller.uid === memberId) {
      return { success: false, error: 'You cannot remove yourself from the restaurant.' };
    }

    const now = new Date().toISOString();
    const batch = writeBatch(db);
    let targetEmail = '';
    let targetRole: UserRole = 'DEPARTMENT_STAFF';

    // 1. Check users subcollection
    const memberRef = doc(db, 'restaurants', restaurantId, 'users', memberId);
    const memberSnap = await getDoc(memberRef);
    if (memberSnap.exists()) {
      const memberData = memberSnap.data() as RestaurantUser;
      if (memberData.role === 'OWNER') {
        return { success: false, error: 'Cannot remove restaurant owner.' };
      }
      targetEmail = memberData.email || '';
      targetRole = memberData.role;
      batch.delete(memberRef);
    }

    // 2. Check authorizations subcollection (direct doc or attachedUid)
    const authRef = doc(db, 'restaurants', restaurantId, 'authorizations', memberId);
    const authSnap = await getDoc(authRef);
    if (authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      if (authData.role === 'OWNER') {
        return { success: false, error: 'Cannot remove restaurant owner.' };
      }
      targetEmail = authData.email || targetEmail;
      targetRole = authData.role;
      batch.delete(authRef);
    } else {
      const authQuery = query(
        collection(db, 'restaurants', restaurantId, 'authorizations'),
        where('attachedUid', '==', memberId)
      );
      const authQuerySnap = await getDocs(authQuery);
      authQuerySnap.forEach((d) => batch.delete(d.ref));
    }

    // 3. Check legacy invitations
    const invRef = doc(db, 'restaurants', restaurantId, 'invitations', memberId);
    const invSnap = await getDoc(invRef);
    if (invSnap.exists()) {
      batch.delete(invRef);
    }

    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name,
      actorRole: caller.role,
      action: 'TEAM_MEMBER_REMOVED',
      entity: 'RestaurantUser',
      entityId: memberId,
      details: `Removed team member ${memberName} (${targetEmail || memberId}) [Role: ${targetRole}]`,
      targetEmail,
      targetRole,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();
    return { success: true };
  } catch (err) {
    console.error('[removeTeamMember] Technical diagnostic error:', err);
    return { success: false, error: 'Unable to remove team member. Please try again.' };
  }
}

export async function syncUserAuthorizations(user: {
  uid: string;
  email?: string | null;
  displayName?: string | null;
}): Promise<string[]> {
  if (!user.email) return [];
  const normalizedEmail = user.email.trim().toLowerCase();
  const activatedRestaurantIds: string[] = [];
  const now = new Date().toISOString();

  const pickFreshestName = (
    candidates: Array<{ name?: string | null; updatedAt?: string | null }>
  ): { name: string; nameUpdatedAt?: string } => {
    const valid = candidates.filter((c) => typeof c.name === 'string' && c.name.trim().length > 0);
    if (valid.length === 0) return { name: 'Staff Member' };

    const withTs = valid
      .filter((c) => Boolean(c.updatedAt))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    if (withTs.length > 0) {
      return { name: withTs[0].name!.trim(), nameUpdatedAt: withTs[0].updatedAt! };
    }
    return { name: valid[0].name!.trim() };
  };

  try {
    const rootUserRef = doc(db, 'users', user.uid);
    const rootUserSnap = await getDoc(rootUserRef);
    const rootUserData = rootUserSnap.exists() ? (rootUserSnap.data() as { name?: string; nameUpdatedAt?: string }) : null;

    // 1. Sync from direct active authorizations
    const authQuery = query(
      collectionGroup(db, 'authorizations'),
      where('email', '==', normalizedEmail),
      where('status', '==', 'ACTIVE')
    );
    const authSnap = await getDocs(authQuery);

    for (const d of authSnap.docs) {
      const authData = d.data() as StaffAuthorization;
      const rId = authData.restaurantId;
      if (!rId) continue;

      try {
        const userMemberRef = doc(db, 'restaurants', rId, 'users', user.uid);
        const existingMemberSnap = await getDoc(userMemberRef);
        const existingMemberData = existingMemberSnap.exists()
          ? (existingMemberSnap.data() as RestaurantUser)
          : null;

        const freshest = pickFreshestName([
          { name: existingMemberData?.name, updatedAt: existingMemberData?.nameUpdatedAt },
          { name: rootUserData?.name, updatedAt: rootUserData?.nameUpdatedAt },
          { name: authData.fullName, updatedAt: authData.nameUpdatedAt },
          { name: user.displayName, updatedAt: undefined },
        ]);

        const batch = writeBatch(db);

        if (existingMemberSnap.exists()) {
          const memberUpdates: Partial<RestaurantUser> = {};
          if (freshest.name && freshest.name !== existingMemberData?.name) {
            memberUpdates.name = freshest.name;
          }
          if (freshest.nameUpdatedAt && freshest.nameUpdatedAt !== existingMemberData?.nameUpdatedAt) {
            memberUpdates.nameUpdatedAt = freshest.nameUpdatedAt;
          }
          if (existingMemberData?.authorizationId !== d.id) {
            memberUpdates.authorizationId = d.id;
          }
          if (Object.keys(memberUpdates).length > 0) {
            batch.update(userMemberRef, memberUpdates);
          }
        } else {
          const newMember: RestaurantUser = {
            uid: user.uid,
            name: freshest.name || authData.fullName || user.displayName || 'Staff Member',
            ...(freshest.nameUpdatedAt ? { nameUpdatedAt: freshest.nameUpdatedAt } : {}),
            email: normalizedEmail,
            role: authData.role,
            departmentId: authData.departmentId || null,
            departmentName: authData.departmentName || null,
            restaurantId: rId,
            status: 'ACTIVE',
            accountStatus: 'ACTIVE',
            authorizedByUid: authData.authorizedByUid,
            authorizedByName: authData.authorizedByName,
            authorizedAt: authData.authorizedAt,
            authorizationId: d.id,
            createdAt: now,
          };
          batch.set(userMemberRef, newMember);
        }

        const authUpdates: Partial<StaffAuthorization> = {};
        if (authData.attachedUid !== user.uid) {
          authUpdates.attachedUid = user.uid;
        }
        if (freshest.name && freshest.name !== authData.fullName && freshest.nameUpdatedAt) {
          authUpdates.fullName = freshest.name;
          authUpdates.nameUpdatedAt = freshest.nameUpdatedAt;
        }
        if (Object.keys(authUpdates).length > 0) {
          batch.update(d.ref, authUpdates);
        }

        // Add to user's root profile restaurantIds
        batch.set(
          rootUserRef,
          {
            restaurantIds: arrayUnion(rId),
          },
          { merge: true }
        );

        await batch.commit();
        activatedRestaurantIds.push(rId);
        console.log(`[Staff Sync] Linked active authorization for ${normalizedEmail} in restaurant ${rId}`);
      } catch (authLinkErr) {
        console.error(`[Staff Sync] Error linking authorization ${d.id}:`, authLinkErr);
      }
    }

    // 2. Sync from any legacy invitations (migrate to active)
    const invQuery = query(
      collectionGroup(db, 'invitations'),
      where('email', '==', normalizedEmail),
      where('status', 'in', ['PENDING', 'ACCEPTED'])
    );
    const invSnap = await getDocs(invQuery);

    for (const d of invSnap.docs) {
      const inv = d.data() as StaffInvitation;
      const rId = inv.restaurantId;
      if (!rId || activatedRestaurantIds.includes(rId)) continue;

      try {
        const userMemberRef = doc(db, 'restaurants', rId, 'users', user.uid);
        const existingMemberSnap = await getDoc(userMemberRef);
        const existingMemberData = existingMemberSnap.exists()
          ? (existingMemberSnap.data() as RestaurantUser)
          : null;

        const freshest = pickFreshestName([
          { name: existingMemberData?.name, updatedAt: existingMemberData?.nameUpdatedAt },
          { name: rootUserData?.name, updatedAt: rootUserData?.nameUpdatedAt },
          { name: user.displayName, updatedAt: undefined },
          { name: inv.fullName, updatedAt: undefined },
        ]);

        const batch = writeBatch(db);

        if (existingMemberSnap.exists()) {
          const memberUpdates: Partial<RestaurantUser> = {};
          if (freshest.name && freshest.name !== existingMemberData?.name) {
            memberUpdates.name = freshest.name;
          }
          if (freshest.nameUpdatedAt && freshest.nameUpdatedAt !== existingMemberData?.nameUpdatedAt) {
            memberUpdates.nameUpdatedAt = freshest.nameUpdatedAt;
          }
          if (Object.keys(memberUpdates).length > 0) {
            batch.update(userMemberRef, memberUpdates);
          }
        } else {
          const newMember: RestaurantUser = {
            uid: user.uid,
            name: freshest.name || user.displayName || inv.fullName || 'Staff Member',
            ...(freshest.nameUpdatedAt ? { nameUpdatedAt: freshest.nameUpdatedAt } : {}),
            email: normalizedEmail,
            role: inv.requestedRole,
            departmentId: inv.departmentId || null,
            departmentName: inv.departmentName || null,
            restaurantId: rId,
            status: 'ACTIVE',
            accountStatus: 'ACTIVE',
            authorizedByUid: inv.invitedByUid,
            authorizedByName: inv.invitedByName,
            authorizedAt: inv.invitedAt,
            createdAt: now,
          };
          batch.set(userMemberRef, newMember);
        }

        batch.update(d.ref, {
          status: 'ACCEPTED',
          acceptedAt: now,
          acceptedByUid: user.uid,
        });

        batch.set(
          rootUserRef,
          {
            restaurantIds: arrayUnion(rId),
          },
          { merge: true }
        );

        await batch.commit();
        activatedRestaurantIds.push(rId);
      } catch (legacyErr) {
        console.error(`[Legacy Invitation Sync] Error:`, legacyErr);
      }
    }
  } catch (err) {
    console.error('[syncUserAuthorizations] Error syncing authorizations:', err);
  }

  return Array.from(new Set(activatedRestaurantIds));
}

// Backward-compatible alias for existing call sites
export async function activatePendingInvitationsForUser(user: {
  uid: string;
  email?: string | null;
  displayName?: string | null;
}): Promise<string[]> {
  return syncUserAuthorizations(user);
}

// ============================================================================
// INVENTORY ITEM SAFE DELETE & BULK DELETE (WITH DEPENDENCY & STOCK GUARD)
// ============================================================================

export type ItemDeleteOutcome = 'DELETED' | 'ARCHIVED' | 'FAILED';

export interface ItemDeleteResultItem {
  itemId: string;
  itemName: string;
  outcome: ItemDeleteOutcome;
  reasons: string[];
  error?: string;
}

export interface BulkItemDeleteResult {
  deleted: ItemDeleteResultItem[];
  archived: ItemDeleteResultItem[];
  failed: ItemDeleteResultItem[];
}

/**
 * Checks all tenant-scoped collections for historical or active references to the given item IDs.
 * Never mutates or deletes any transaction records.
 */
async function collectItemDependencies(
  restaurantId: string,
  targetItemIds: Set<string>
): Promise<Map<string, Set<string>>> {
  const refsByItem = new Map<string, Set<string>>();
  const addRef = (itemId: string | undefined, label: string) => {
    if (!itemId || !targetItemIds.has(itemId)) return;
    if (!refsByItem.has(itemId)) {
      refsByItem.set(itemId, new Set());
    }
    refsByItem.get(itemId)!.add(label);
  };

  const [
    stockTxSnap,
    issuesSnap,
    emergencySnap,
    wastageSnap,
    stockCountsSnap,
    purchasesSnap,
    poSnap,
    recipesSnap,
  ] = await Promise.all([
    getDocs(getTenantCol(restaurantId, 'stockTransactions')),
    getDocs(getTenantCol(restaurantId, 'issues')),
    getDocs(getTenantCol(restaurantId, 'emergencyIssues')),
    getDocs(getTenantCol(restaurantId, 'wastage')),
    getDocs(getTenantCol(restaurantId, 'stockCounts')),
    getDocs(getTenantCol(restaurantId, 'purchases')),
    getDocs(getTenantCol(restaurantId, 'purchaseOrders')),
    getDocs(getTenantCol(restaurantId, 'recipes')),
  ]);

  stockTxSnap.forEach((d) => {
    const data = d.data() as StockTransaction;
    addRef(data.itemId, 'Inventory transaction history');
  });

  issuesSnap.forEach((d) => {
    const data = d.data() as Issue;
    addRef(data.itemId, 'Stock Issues');
  });

  emergencySnap.forEach((d) => {
    const data = d.data() as EmergencyIssue;
    addRef(data.itemId, 'Emergency Stock Issues');
  });

  wastageSnap.forEach((d) => {
    const data = d.data() as Wastage;
    addRef(data.itemId, 'Wastage records');
  });

  stockCountsSnap.forEach((d) => {
    const data = d.data() as StockCount;
    addRef(data.itemId, 'Physical Audits');
  });

  purchasesSnap.forEach((d) => {
    const data = d.data() as Purchase;
    if (Array.isArray(data.items)) {
      for (const row of data.items) {
        addRef(row?.itemId, 'Purchase Invoices / Stock Inward');
      }
    }
  });

  poSnap.forEach((d) => {
    const data = d.data() as PurchaseOrder;
    if (Array.isArray(data.items)) {
      for (const row of data.items) {
        addRef(row?.itemId, 'Purchase Orders');
      }
    }
  });

  recipesSnap.forEach((d) => {
    const data = d.data() as { ingredients?: Array<{ itemId?: string }> };
    if (Array.isArray(data.ingredients)) {
      for (const ing of data.ingredients) {
        addRef(ing?.itemId, 'Recipe / BOM records');
      }
    }
  });

  return refsByItem;
}

/**
 * Safely deletes or archives one or more inventory items within a single restaurant tenant.
 * - Permanent delete ONLY when currentStock === 0 AND zero historical/dependent references exist.
 * - Otherwise archives the item (status = 'inactive') while keeping all history intact.
 * - Enforces role check (OWNER / MANAGER) and restaurantId isolation.
 */
export async function bulkDeleteInventoryItemsSafely(params: {
  restaurantId: string;
  itemsToDelete: Item[];
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
}): Promise<BulkItemDeleteResult> {
  const { restaurantId, itemsToDelete, actorUid, actorName, actorRole } = params;

  const result: BulkItemDeleteResult = {
    deleted: [],
    archived: [],
    failed: [],
  };

  if (!restaurantId || !itemsToDelete || itemsToDelete.length === 0) {
    return result;
  }

  // Frontend RBAC defense-in-depth (also enforced in firestore.rules)
  if (actorRole !== 'OWNER' && actorRole !== 'MANAGER') {
    for (const item of itemsToDelete) {
      result.failed.push({
        itemId: item.id,
        itemName: item.name,
        outcome: 'FAILED',
        reasons: [],
        error: 'Permission denied: Only Owner or Manager can delete inventory items.',
      });
    }
    return result;
  }

  const targetIds = new Set(itemsToDelete.map((i) => i.id));

  let refsByItem: Map<string, Set<string>>;
  try {
    refsByItem = await collectItemDependencies(restaurantId, targetIds);
  } catch (err: any) {
    const errMsg = err?.message || 'Failed to verify item transaction dependencies.';
    for (const item of itemsToDelete) {
      result.failed.push({
        itemId: item.id,
        itemName: item.name,
        outcome: 'FAILED',
        reasons: [],
        error: errMsg,
      });
    }
    return result;
  }

  const now = new Date().toISOString();

  for (const item of itemsToDelete) {
    // Enforce strict restaurantId isolation
    if (item.restaurantId && item.restaurantId !== restaurantId) {
      result.failed.push({
        itemId: item.id,
        itemName: item.name,
        outcome: 'FAILED',
        reasons: [],
        error: 'Tenant isolation check failed: Item does not belong to the active restaurant.',
      });
      continue;
    }

    const itemRef = getTenantDoc(restaurantId, 'items', item.id);

    try {
      // Re-fetch authoritative item doc from Firestore to verify live stock & restaurantId
      const liveSnap = await getDoc(itemRef);
      if (!liveSnap.exists()) {
        result.failed.push({
          itemId: item.id,
          itemName: item.name,
          outcome: 'FAILED',
          reasons: [],
          error: 'Item no longer exists in inventory.',
        });
        continue;
      }

      const liveItem = liveSnap.data() as Item;
      if (liveItem.restaurantId && liveItem.restaurantId !== restaurantId) {
        result.failed.push({
          itemId: item.id,
          itemName: item.name,
          outcome: 'FAILED',
          reasons: [],
          error: 'Tenant isolation check failed: Cross-restaurant access blocked.',
        });
        continue;
      }

      const reasons: string[] = [];
      const liveStock = Number(liveItem.currentStock || 0);
      if (Math.abs(liveStock) > 0) {
        reasons.push(`Active stock on hand (${liveStock} ${liveItem.unit})`);
      }

      const depSet = refsByItem.get(item.id);
      if (depSet && depSet.size > 0) {
        depSet.forEach((label) => reasons.push(label));
      }

      if (reasons.length === 0) {
        // Safe to permanently delete: 0 stock and 0 historical/dependent references
        await deleteDoc(itemRef);
        await logAuditEvent(
          restaurantId,
          actorUid,
          actorName,
          'INVENTORY_ITEM_DELETED',
          'Item',
          item.id,
          `Permanently deleted unused inventory item "${liveItem.name}" (${liveItem.category}, 0 ${liveItem.unit})`
        );
        result.deleted.push({
          itemId: item.id,
          itemName: liveItem.name,
          outcome: 'DELETED',
          reasons: [],
        });
      } else {
        // Archive / Deactivate instead of permanently deleting to preserve historical records & reports
        await updateDoc(itemRef, {
          status: 'inactive',
          updatedAt: now,
        });
        await logAuditEvent(
          restaurantId,
          actorUid,
          actorName,
          'INVENTORY_ITEM_ARCHIVED',
          'Item',
          item.id,
          `Archived inventory item "${liveItem.name}" (preserved historical data: ${reasons.join(', ')})`
        );
        result.archived.push({
          itemId: item.id,
          itemName: liveItem.name,
          outcome: 'ARCHIVED',
          reasons,
        });
      }
    } catch (err: any) {
      result.failed.push({
        itemId: item.id,
        itemName: item.name,
        outcome: 'FAILED',
        reasons: [],
        error: err?.message || 'Permission denied or network failure while deleting item.',
      });
    }
  }

  return result;
}

export async function deleteInventoryItemSafely(params: {
  restaurantId: string;
  item: Item;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
}): Promise<ItemDeleteResultItem> {
  const bulkRes = await bulkDeleteInventoryItemsSafely({
    restaurantId: params.restaurantId,
    itemsToDelete: [params.item],
    actorUid: params.actorUid,
    actorName: params.actorName,
    actorRole: params.actorRole,
  });

  return (
    bulkRes.deleted[0] ||
    bulkRes.archived[0] ||
    bulkRes.failed[0] || {
      itemId: params.item.id,
      itemName: params.item.name,
      outcome: 'FAILED',
      reasons: [],
      error: 'Unexpected error deleting inventory item.',
    }
  );
}

// ============================================================================
// ITEM MASTER RATE UPDATE & AUTOMATIC WAC SYNCHRONIZATION
// ============================================================================

export interface ItemMasterRateUpdateInput {
  itemId: string;
  name: string;
  category: string;
  unit: string;
  departmentId: string;
  departmentName: string;
  primaryVendorId: string;
  primaryVendorName: string;
  currentItemRate: number;
  minimumStock: number;
  maximumStock: number;
  targetStockDays: number;
  taxPercent: number;
  currencySymbol?: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
}

export interface ItemMasterRateUpdateResult {
  item: Item;
  valuationUpdated: boolean;
  previousCurrentItemRate: number;
  newCurrentItemRate: number;
  previousAverageRate: number;
  newAverageRate: number;
  availableStock: number;
  previousStockValue: number;
  newStockValue: number;
  valueDelta: number;
}

/**
 * Atomically saves Edit Item Master changes and automatically synchronizes:
 * - `currentItemRate` (Current Item Rate / Default Purchase Rate)
 * - `averageStockRate` (Average Rate / WAC) -> synced immediately to the newly saved Current Item Rate
 *
 * Strictly preserves `lastPurchaseRate`, `currentStock`, historical purchase bills,
 * stock transactions, and vendor balances untouched. Future inward purchases continue
 * recalculating WAC from the updated `averageStockRate` and incoming purchase quantities/rates.
 */
export async function executeItemMasterRateUpdateTransaction(
  restaurantId: string,
  input: ItemMasterRateUpdateInput
): Promise<ItemMasterRateUpdateResult> {
  if (!restaurantId || !input.itemId) {
    throw new Error('Restaurant ID and Item ID are required.');
  }

  if (input.actorRole !== 'OWNER' && input.actorRole !== 'MANAGER') {
    throw new Error(
      'Permission denied: Only Owner or authorized Manager can update item master details and rates.'
    );
  }

  const trimmedName = String(input.name ?? '').trim();
  if (!trimmedName) {
    throw new Error('Item name is required.');
  }

  const parsedCurrentRate = Number(input.currentItemRate);
  if (!Number.isFinite(parsedCurrentRate) || parsedCurrentRate < 0) {
    throw new Error('Please enter a valid Current Item Rate (0 or greater). Negative values are not allowed.');
  }
  const roundedCurrentRate = Number(parsedCurrentRate.toFixed(2));

  class ItemMasterUpdateValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ItemMasterUpdateValidationError';
    }
  }

  const itemRef = getTenantDoc(restaurantId, 'items', input.itemId);
  const now = new Date().toISOString();
  const currency = input.currencySymbol || '₹';

  let committedResult: ItemMasterRateUpdateResult | null = null;

  try {
    await runTransaction(db, async (transaction) => {
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new ItemMasterUpdateValidationError('Inventory item not found.');
      }

      const liveItem = { ...(itemSnap.data() as Item), id: itemSnap.id };
      if (liveItem.restaurantId && liveItem.restaurantId !== restaurantId) {
        throw new ItemMasterUpdateValidationError(
          'Tenant isolation check failed: Item does not belong to the active restaurant.'
        );
      }

      const availableStock = getAuthoritativeAvailableStock(liveItem);
      const previousCurrentItemRate = getEffectiveCurrentItemRate(liveItem);
      const previousAverageRate = getAuthoritativeAverageRate(liveItem);

      const preview = calculateValuationRevaluationPreview({
        availableStock,
        currentAverageRate: previousAverageRate,
        newAverageRate: roundedCurrentRate,
      });

      const minStockNum = Number.isFinite(Number(input.minimumStock))
        ? Math.max(0, Number(input.minimumStock))
        : 0;
      const maxStockNum = Number.isFinite(Number(input.maximumStock))
        ? Math.max(0, Number(input.maximumStock))
        : 0;
      const targetDaysNum = Number.isFinite(Number(input.targetStockDays))
        ? Math.max(1, Number(input.targetStockDays))
        : 5;
      const taxNum = Number.isFinite(Number(input.taxPercent))
        ? Math.max(0, Number(input.taxPercent))
        : 0;

      // Atomically sync both currentItemRate and averageStockRate (WAC).
      // Strictly never alter lastPurchaseRate, currentStock, historical purchases, or stockTransactions.
      const updatePayload: Partial<Item> & { updatedAt: string } = {
        name: trimmedName,
        category: String(input.category ?? '').trim() || 'General',
        unit: String(input.unit ?? '').trim() || liveItem.unit || 'Kg',
        departmentId: input.departmentId || '',
        departmentName: input.departmentName || '',
        primaryVendorId: input.primaryVendorId || '',
        primaryVendorName: input.primaryVendorName || '',
        currentItemRate: roundedCurrentRate,
        averageStockRate: roundedCurrentRate,
        minimumStock: minStockNum,
        maximumStock: maxStockNum,
        targetStockDays: targetDaysNum,
        taxPercent: taxNum,
        updatedAt: now,
      };

      transaction.update(itemRef, updatePayload);

      const defaultRateChanged = Math.abs(roundedCurrentRate - previousCurrentItemRate) >= 0.01;
      const valuationUpdated = preview.hasRateChange;

      if (valuationUpdated || defaultRateChanged) {
        const signedDelta = `${preview.valueDelta >= 0 ? '+' : '-'}${currency}${Math.abs(
          preview.valueDelta
        ).toFixed(2)}`;
        const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
        const audit: AuditLog = {
          id: auditRef.id,
          actorUid: input.actorUid || 'system',
          actorName: input.actorName || 'Authorized User',
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          action: 'ITEM_RATE_AND_WAC_SYNCED',
          entity: 'Item',
          entityId: input.itemId,
          details: `Updated Current Item Rate & synced Avg Rate (WAC) for "${trimmedName}" (${availableStock} ${updatePayload.unit}): Current Rate ${currency}${previousCurrentItemRate.toFixed(2)} -> ${currency}${roundedCurrentRate.toFixed(2)} | Avg Rate (WAC) ${currency}${previousAverageRate.toFixed(2)} -> ${currency}${roundedCurrentRate.toFixed(2)} | Stock Value ${currency}${preview.previousStockValue.toFixed(2)} -> ${currency}${preview.newStockValue.toFixed(2)} (${signedDelta}). Last Purchase Rate and historical records preserved.`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(auditRef, audit);
      }

      const updatedItem: Item = {
        ...liveItem,
        ...updatePayload,
        id: itemSnap.id,
      };

      committedResult = {
        item: updatedItem,
        valuationUpdated,
        previousCurrentItemRate,
        newCurrentItemRate: roundedCurrentRate,
        previousAverageRate,
        newAverageRate: roundedCurrentRate,
        availableStock,
        previousStockValue: preview.previousStockValue,
        newStockValue: preview.newStockValue,
        valueDelta: preview.valueDelta,
      };
    });

    if (!committedResult) {
      throw new Error('Failed to commit item rate update.');
    }

    return committedResult;
  } catch (err) {
    if (err instanceof ItemMasterUpdateValidationError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/items/${input.itemId}`);
  }
}


