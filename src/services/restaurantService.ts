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
import { auth, db } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errorHandler';
import {
  calculateValuationRevaluationPreview,
  calculateWeightedAverageCost,
  getAuthoritativeAvailableStock,
  getAuthoritativeAverageRate,
  getCurrentItemValuationRate,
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
  buildDeterministicIssueCorrectionId,
  computeIssueEditPlan,
  computeIssuePriceEditPlan,
  type IssueEditLineInput,
  type IssueEditPlanResult,
  type IssuePriceEditLineInput,
  type IssuePriceEditPlanResult,
} from '../utils/issueCorrection';
import { findDuplicatePurchaseBill } from '../utils/invoiceScannerUtils';
import {
  computePoVsInvoiceReconciliation,
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  normalizeDiscountType,
  normalizeRoundOffMode,
  normalizeSupplyType,
  roundCurrency,
  sanitizeHsnSac,
  validatePurchaseLineTaxDiscountInput,
  type DiscountType,
  type GstSupplyType,
  type ReceiveInvoicePricingMode,
  type RoundOffMode,
} from '../utils/purchaseTaxDiscount';
import {
  Restaurant,
  RestaurantUser,
  UserProfile,
  StaffInvitation,
  StaffAuthorization,
  AccountDirectoryEntry,
  CustomPermissionsMap,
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
  PurchaseOrderExtraBilledItem,
  BillVerificationAuditEntry,
  RemovedVerificationItemSnapshot,
  NotificationItem,
  AuditLog,
  Subscription,
  BarcodeFormat,
  BarcodeRegistryEntry,
  ScanHistoryRecord,
  ScanTransactionStatus,
  ScanTransactionType,
} from '../types';
import {
  planUpdatedPoItemsAfterVerification,
  resolveStockPostEligibility,
} from '../utils/billVerification';
import {
  canCallerAssignRole,
  canCallerManageMember,
  canRegisterItemBarcode,
  canReplaceExistingBarcode,
  isMembershipActiveForAccess,
  normalizeMembershipStatus,
  normalizeUserRole,
  VALID_USER_ROLES,
} from '../utils/rbac';
import { evaluateSubscriptionEntitlement } from '../utils/subscriptionEntitlement';
import {
  buildBarcodeRegistryKey,
  computeConvertedStockQuantity,
  detectBarcodeFormat,
  generateInternalItemCode,
  normalizeBarcodeValue,
  validateBarcodeByFormat,
} from '../utils/barcodeUtils';
import {
  buildEmailLookupId,
  buildPhoneLookupId,
  buildUidLookupId,
  MemberIdentifierKind,
  normalizeEmailAddress,
  normalizePhoneE164Loose,
  parseAndBuildIdentifierLookup,
} from '../utils/accountLookup';
import type { CountryDialOption } from '../utils/phoneNormalization';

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
    const normalizedOwnerEmail = normalizeEmailAddress(ownerEmail);
    const ownerUserRef = doc(getTenantCol(restaurantId, 'users'), ownerUid);
    const ownerUserData: RestaurantUser = {
      uid: ownerUid,
      name: ownerName,
      email: normalizedOwnerEmail,
      role: 'OWNER',
      restaurantId,
      status: 'ACTIVE',
      accountStatus: 'ACTIVE',
      lastLoginAt: now,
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

    // 6. Update user's global profile restaurantIds (append, never overwrite existing restaurants!)
    const userDocRef = doc(usersCol, ownerUid);
    batch.set(
      userDocRef,
      {
        uid: ownerUid,
        name: ownerName,
        ...(normalizedOwnerEmail ? { email: normalizedOwnerEmail } : {}),
        lastLoginAt: now,
        restaurantIds: arrayUnion(restaurantId),
      },
      { merge: true }
    );

    await batch.commit();

    // Sync sanitized account directory lookup records non-fatally
    upsertAccountDirectoryEntries({
      uid: ownerUid,
      displayName: ownerName,
      email: normalizedOwnerEmail || null,
      restaurantCount: 1,
    }).catch((err) => console.warn('Non-fatal directory sync on restaurant create:', err));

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
    barcode?: string;
    barcodeFormat?: BarcodeFormat;
    internalItemCode?: string;
    packageUnitLabel?: string;
    packageConversionFactor?: number;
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
    supplyType?: GstSupplyType;
    roundOffMode?: RoundOffMode;
    manualRoundOff?: number;
    paymentStatus: 'unpaid' | 'partially_paid' | 'paid' | 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
    isOverride: boolean;
    overrideReason?: string;
    invoiceImageUrl?: string;
    invoiceImagePath?: string;
    invoiceFileName?: string;
    invoiceMimeType?: string;
    overallDiscountAmount?: number;
    aiScanUsed?: boolean;
    aiScanConfidence?: 'HIGH' | 'MEDIUM' | 'LOW';
    items: PurchaseTransactionLineInput[];
    recordedByUid: string;
    recordedByName: string;
  },
  priceHikeThresholdPercent = 2.0
): Promise<string> {
  const purchaseRef = doc(getTenantCol(restaurantId, 'purchases'));
  const purchaseId = purchaseRef.id;
  const now = new Date().toISOString();
  const supplyType = normalizeSupplyType(purchaseData.supplyType);
  const roundOffMode: RoundOffMode = purchaseData.roundOffMode
    ? normalizeRoundOffMode(purchaseData.roundOffMode)
    : 'NONE';

  // Prevent duplicate invoice entries (vendor + normalized bill number)
  if (purchaseData.billNumber?.trim()) {
    const existingVendorBillsSnap = await getDocs(
      query(
        getTenantCol(restaurantId, 'purchases'),
        where('vendorId', '==', purchaseData.vendorId)
      )
    );
    const existingVendorBills = existingVendorBillsSnap.docs.map(
      (d) => ({ ...(d.data() as Purchase), id: d.id })
    );
    const dupCheck = findDuplicatePurchaseBill({
      billNumber: purchaseData.billNumber,
      vendorId: purchaseData.vendorId,
      vendorName: purchaseData.vendorName,
      purchases: existingVendorBills,
    });
    if (dupCheck.isDuplicate) {
      throw new Error(dupCheck.reason);
    }
  }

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

  // Unified GST & Discount line calculation (never applies GST twice)
  const computedLines = [];
  const normalizedRowsWithMeta = purchaseData.items.map((itemRow, idx) => {
    const qty = Number(itemRow.quantity) || 0;
    const rate = Number(itemRow.rate) || 0;
    const itemName = String(itemRow.itemName || '').trim();

    const lineValidation = validatePurchaseLineTaxDiscountInput(
      {
        quantity: qty,
        rate,
        discountEnabled: Boolean(itemRow.discountEnabled),
        discountType: normalizeDiscountType(itemRow.discountType),
        discountValue: Number(itemRow.discountValue ?? 0),
        gstEnabled: Boolean(itemRow.gstEnabled),
        gstPercent: Number(itemRow.gstPercent ?? itemRow.taxPercent ?? 0),
        hsnSac: sanitizeHsnSac(itemRow.hsnSac),
        supplyType,
      },
      itemName || `Row #${idx + 1}`
    );
    if (!lineValidation.valid) {
      throw new Error(lineValidation.errors[0]);
    }

    const calc = computePurchaseLineTaxDiscount({
      quantity: qty,
      rate,
      discountEnabled: Boolean(itemRow.discountEnabled),
      discountType: normalizeDiscountType(itemRow.discountType),
      discountValue: Number(itemRow.discountValue ?? 0),
      gstEnabled: Boolean(itemRow.gstEnabled),
      gstPercent: Number(itemRow.gstPercent ?? itemRow.taxPercent ?? 0),
      hsnSac: sanitizeHsnSac(itemRow.hsnSac),
      supplyType,
    });
    computedLines.push(calc);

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
      itemName,
      category: String(itemRow.category || 'General').trim() || 'General',
      unit: String(itemRow.unit || 'Unit').trim() || 'Unit',
      quantity: calc.quantity,
      rate: calc.rate,
      purchaseRate: calc.rate,
      taxPercent: calc.gstPercent,
      taxAmount: calc.gstAmount,
      total: calc.finalAmount,
      amount: calc.finalAmount,
      hsnSac: calc.hsnSac,
      grossAmount: calc.grossAmount,
      discountEnabled: calc.discountEnabled,
      discountType: calc.discountType,
      discountValue: calc.discountValue,
      discountAmount: calc.discountAmount,
      taxableAmount: calc.taxableAmount,
      gstEnabled: calc.gstEnabled,
      gstPercent: calc.gstPercent,
      supplyType,
      cgstPercent: calc.cgstPercent,
      sgstPercent: calc.sgstPercent,
      igstPercent: calc.igstPercent,
      cgstAmount: calc.cgstAmount,
      sgstAmount: calc.sgstAmount,
      igstAmount: calc.igstAmount,
      gstAmount: calc.gstAmount,
      finalAmount: calc.finalAmount,
      effectiveUnitCost: calc.effectiveUnitCost,
      stockTreatment,
      ...(isCustomItem ? { isCustomItem: true } : {}),
      ...(itemRow.scannedBarcode ? { scannedBarcode: normalizeBarcodeValue(itemRow.scannedBarcode) } : {}),
      ...(itemRow.barcodeFormat ? { barcodeFormat: itemRow.barcodeFormat } : {}),
      ...(itemRow.scannedPackCount !== undefined ? { scannedPackCount: Number(itemRow.scannedPackCount) } : {}),
      ...(itemRow.packageUnitLabel ? { packageUnitLabel: itemRow.packageUnitLabel } : {}),
      ...(itemRow.packageConversionFactor !== undefined ? { packageConversionFactor: Number(itemRow.packageConversionFactor) } : {}),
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
      calc,
      shouldCreateInventoryItem,
      newItemRef,
      newItemMeta: itemRow.newItemMeta,
    };
  });

  const normalizedItems: PurchaseItemRow[] = normalizedRowsWithMeta.map((entry) => entry.cleanRow);
  const docTotals = computePurchaseDocumentTotals(computedLines, {
    supplyType,
    roundOffMode,
    manualRoundOff: Number(purchaseData.manualRoundOff ?? 0),
  });

  const stockPurchaseSubtotal = roundCurrency(
    normalizedItems
      .filter((r) => r.stockTreatment !== 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + (Number(r.finalAmount ?? r.total) || 0), 0)
  );
  const nonStockPurchaseSubtotal = roundCurrency(
    normalizedItems
      .filter((r) => r.stockTreatment === 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + (Number(r.finalAmount ?? r.total) || 0), 0)
  );
  const grandTotal = docTotals.finalTotal;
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
      const barcodeLockRefsToClaim = new Map<
        string,
        {
          barcodeRef: ReturnType<typeof getTenantDoc>;
          barcodeKey: string;
          barcode: string;
          format: BarcodeFormat;
          itemId: string;
          itemName: string;
          packageUnitLabel: string;
          conversionFactor: number;
        }
      >();

      for (const entry of normalizedRowsWithMeta) {
        const { cleanRow, shouldCreateInventoryItem, newItemRef, newItemMeta } = entry;
        if (shouldCreateInventoryItem && newItemRef && newItemMeta?.barcode) {
          const normalizedCode = normalizeBarcodeValue(newItemMeta.barcode);
          if (normalizedCode) {
            const fmt = newItemMeta.barcodeFormat || detectBarcodeFormat(normalizedCode);
            const validation = validateBarcodeByFormat(normalizedCode, fmt);
            if (!validation.valid) {
              throw new Error(validation.error || `Invalid barcode for "${cleanRow.itemName}".`);
            }
            const bKey = buildBarcodeRegistryKey(normalizedCode);
            if (barcodeLockRefsToClaim.has(bKey)) {
              throw new Error(`Duplicate barcode "${normalizedCode}" used across multiple new items in the same bill.`);
            }
            const bRef = getTenantDoc(restaurantId, 'barcodes', bKey);
            const bSnap = await transaction.get(bRef);
            if (bSnap.exists()) {
              const conflict = bSnap.data() as BarcodeRegistryEntry;
              throw new Error(
                `Barcode "${normalizedCode}" is already assigned to "${conflict.itemName}" in this store.`
              );
            }
            const convFactor =
              Number(newItemMeta.packageConversionFactor) > 0
                ? Number(newItemMeta.packageConversionFactor)
                : 1;
            barcodeLockRefsToClaim.set(bKey, {
              barcodeRef: bRef,
              barcodeKey: bKey,
              barcode: normalizedCode,
              format: fmt,
              itemId: newItemRef.id,
              itemName: cleanRow.itemName,
              packageUnitLabel: (newItemMeta.packageUnitLabel || '').trim() || cleanRow.unit,
              conversionFactor: convFactor,
            });
          }
        }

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
          const effectiveUnitCost = Number(cleanRow.effectiveUnitCost ?? cleanRow.rate);
          const trimmedBarcode = normalizeBarcodeValue(newItemMeta?.barcode || '');
          const barcodeFmt = trimmedBarcode
            ? newItemMeta?.barcodeFormat || detectBarcodeFormat(trimmedBarcode)
            : undefined;
          const packFactor =
            Number(newItemMeta?.packageConversionFactor) > 0
              ? Number(newItemMeta?.packageConversionFactor)
              : 1;
          const packUnit = (newItemMeta?.packageUnitLabel || '').trim() || cleanRow.unit;

          const createdItem: Item = {
            id: newItemRef.id,
            name: cleanRow.itemName,
            category: newItemMeta?.category?.trim() || cleanRow.category || 'General',
            unit: cleanRow.unit,
            currentStock: Number(cleanRow.quantity.toFixed(2)),
            averageStockRate: Number(effectiveUnitCost.toFixed(2)),
            lastPurchaseRate: Number(effectiveUnitCost.toFixed(2)),
            currentItemRate: Number(effectiveUnitCost.toFixed(2)),
            departmentId: newItemMeta?.departmentId || '',
            departmentName: newItemMeta?.departmentName || '',
            primaryVendorId: purchaseData.vendorId,
            primaryVendorName: purchaseData.vendorName,
            minimumStock: minStock,
            maximumStock: maxStock,
            targetStockDays: targetDays,
            taxPercent: cleanRow.gstEnabled ? Number(cleanRow.gstPercent) || 0 : 0,
            reorderLevel: minStock,
            ...(trimmedBarcode
              ? {
                  barcode: trimmedBarcode,
                  barcodeFormat: barcodeFmt,
                  internalItemCode:
                    newItemMeta?.internalItemCode ||
                    generateInternalItemCode(cleanRow.itemName),
                  packageUnitLabel: packUnit,
                  packageConversionFactor: packFactor,
                  barcodeAssignedAt: now,
                  barcodeAssignedByUid: purchaseData.recordedByUid,
                  barcodeAssignedByName: purchaseData.recordedByName,
                }
              : {}),
            status: 'active',
            restaurantId,
            updatedAt: now,
          };
          transaction.set(newItemRef, createdItem);
          createdInventoryAuditNames.push(`${createdItem.name} (${createdItem.unit})`);

          if (trimmedBarcode && barcodeFmt) {
            const bKey = buildBarcodeRegistryKey(trimmedBarcode);
            const lockMeta = barcodeLockRefsToClaim.get(bKey);
            if (lockMeta) {
              const lockDoc: BarcodeRegistryEntry = {
                key: bKey,
                barcode: trimmedBarcode,
                format: barcodeFmt,
                itemId: newItemRef.id,
                itemName: cleanRow.itemName,
                packageUnitLabel: packUnit,
                conversionFactor: packFactor,
                isPrimary: true,
                restaurantId,
                assignedByUid: purchaseData.recordedByUid,
                assignedByName: purchaseData.recordedByName,
                createdAt: now,
                updatedAt: now,
              };
              transaction.set(lockMeta.barcodeRef, lockDoc);
            }
          }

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
            rate: effectiveUnitCost,
            value: Number((cleanRow.finalAmount ?? cleanRow.total).toFixed(2)),
            staffUid: purchaseData.recordedByUid,
            staffName: purchaseData.recordedByName,
            referenceId: purchaseId,
            reason: `Bill #${purchaseData.billNumber} from ${purchaseData.vendorName} (New Item)`,
            restaurantId,
            createdAt: now,
          };
          transaction.set(txnRef, txnData);

          if (cleanRow.scannedBarcode || trimmedBarcode) {
            const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
            const scanRecord: ScanHistoryRecord = {
              id: scanRef.id,
              restaurantId,
              itemId: newItemRef.id,
              itemName: cleanRow.itemName,
              barcode: cleanRow.scannedBarcode || trimmedBarcode,
              barcodeFormat:
                cleanRow.barcodeFormat ||
                barcodeFmt ||
                detectBarcodeFormat(cleanRow.scannedBarcode || trimmedBarcode),
              scannedQuantity:
                Number(cleanRow.scannedPackCount) > 0
                  ? Number(cleanRow.scannedPackCount)
                  : cleanRow.quantity,
              packageUnitLabel: cleanRow.packageUnitLabel || packUnit,
              conversionFactor:
                Number(cleanRow.packageConversionFactor) > 0
                  ? Number(cleanRow.packageConversionFactor)
                  : packFactor,
              convertedStockQuantity: cleanRow.quantity,
              stockUnit: cleanRow.unit,
              transactionType: 'STOCK_IN',
              transactionStatus: 'SUCCESS',
              referenceId: purchaseId,
              referenceNumber: purchaseData.billNumber,
              scannedByUid: purchaseData.recordedByUid,
              scannedByName: purchaseData.recordedByName,
              notes: `Purchase Inward Bill #${purchaseData.billNumber} (New Item Registered)`,
              createdAt: now,
            };
            transaction.set(scanRef, scanRecord);
          }
          continue;
        }

        const existingEntry = existingItemSnaps.get(cleanRow.itemId);
        if (!existingEntry) {
          throw new Error(`Item ${cleanRow.itemName} could not be loaded for stock update.`);
        }
        const currentItem = existingEntry.data;
        const existingStock = getAuthoritativeAvailableStock(currentItem);
        const effectiveUnitCost = Number(cleanRow.effectiveUnitCost ?? cleanRow.rate);
        const existingRate = getAuthoritativeAverageRate(currentItem) || effectiveUnitCost;
        const updatedAverageRate = calculateWeightedAverageCost(
          existingStock,
          existingRate,
          cleanRow.quantity,
          effectiveUnitCost
        );
        const newStock = Number((existingStock + cleanRow.quantity).toFixed(2));
        const prevRate = Number(currentItem.lastPurchaseRate) || 0;
        const hikePct = prevRate > 0 ? Number((((effectiveUnitCost - prevRate) / prevRate) * 100).toFixed(2)) : 0;

        // Mutate in-memory copy in case duplicate checks ever pass multiple rows in future
        existingEntry.data = {
          ...currentItem,
          currentStock: newStock,
          averageStockRate: updatedAverageRate,
          lastPurchaseRate: effectiveUnitCost,
        };

        transaction.update(existingEntry.ref, {
          currentStock: newStock,
          averageStockRate: updatedAverageRate,
          lastPurchaseRate: effectiveUnitCost,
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
          rate: effectiveUnitCost,
          value: Number((cleanRow.finalAmount ?? cleanRow.total).toFixed(2)),
          staffUid: purchaseData.recordedByUid,
          staffName: purchaseData.recordedByName,
          referenceId: purchaseId,
          reason: `Bill #${purchaseData.billNumber} from ${purchaseData.vendorName}`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(txnRef, txnData);

        if (cleanRow.scannedBarcode) {
          const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
          const scanRecord: ScanHistoryRecord = {
            id: scanRef.id,
            restaurantId,
            itemId: cleanRow.itemId,
            itemName: cleanRow.itemName,
            barcode: cleanRow.scannedBarcode,
            barcodeFormat: cleanRow.barcodeFormat || detectBarcodeFormat(cleanRow.scannedBarcode),
            scannedQuantity:
              Number(cleanRow.scannedPackCount) > 0
                ? Number(cleanRow.scannedPackCount)
                : cleanRow.quantity,
            packageUnitLabel: cleanRow.packageUnitLabel || cleanRow.unit,
            conversionFactor:
              Number(cleanRow.packageConversionFactor) > 0
                ? Number(cleanRow.packageConversionFactor)
                : 1,
            convertedStockQuantity: cleanRow.quantity,
            stockUnit: cleanRow.unit,
            transactionType: 'STOCK_IN',
            transactionStatus: 'SUCCESS',
            referenceId: purchaseId,
            referenceNumber: purchaseData.billNumber,
            scannedByUid: purchaseData.recordedByUid,
            scannedByName: purchaseData.recordedByName,
            notes: `Purchase Inward Bill #${purchaseData.billNumber}`,
            createdAt: now,
          };
          transaction.set(scanRef, scanRecord);
        }

        if (hikePct >= priceHikeThresholdPercent && prevRate > 0) {
          const notifRef = doc(getTenantCol(restaurantId, 'notifications'));
          const notif: NotificationItem = {
            id: notifRef.id,
            title: `Price Hike Detected: ${currentItem.name}`,
            message: `Purchase rate increased by ₹${(effectiveUnitCost - prevRate).toFixed(2)} (${hikePct}%) from ₹${prevRate} to ₹${effectiveUnitCost} under Bill #${purchaseData.billNumber}.`,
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

      // 4. Create Purchase Doc with complete immutable GST, Discount & Round-Off breakdown
      const finalPurchase: Purchase = {
        id: purchaseId,
        billNumber: purchaseData.billNumber,
        billDate: purchaseData.billDate,
        vendorId: purchaseData.vendorId,
        vendorName: purchaseData.vendorName,
        totalAmount: grandTotal,
        subtotalAmount: docTotals.taxableValue,
        originalTotalAmount: grandTotal,
        supplyType,
        totalQuantity: docTotals.totalQuantity,
        grossSubtotal: docTotals.grossSubtotal,
        totalDiscount: docTotals.totalDiscount,
        taxableValue: docTotals.taxableValue,
        cgstTotal: docTotals.cgstTotal,
        sgstTotal: docTotals.sgstTotal,
        igstTotal: docTotals.igstTotal,
        totalGst: docTotals.totalGst,
        taxAmount: docTotals.totalGst,
        roundOffMode: docTotals.roundOffMode,
        roundOff: docTotals.roundOff,
        netAmount: grandTotal,
        paidAmount: initialPaidAmount,
        remainingAmount: initialRemainingAmount,
        paymentStatus: initialStatus,
        source: 'PURCHASE_INWARD',
        billStatus: 'OPEN',
        isLocked: false,
        stockPurchaseSubtotal,
        nonStockPurchaseSubtotal,
        customItemsCount,
        isOverride: purchaseData.isOverride,
        overrideReason: purchaseData.overrideReason || '',
        itemsCount: normalizedItems.length,
        items: normalizedItems,
        ...(purchaseData.invoiceImageUrl ? { invoiceImageUrl: purchaseData.invoiceImageUrl } : {}),
        ...(purchaseData.invoiceImagePath ? { invoiceImagePath: purchaseData.invoiceImagePath } : {}),
        ...(purchaseData.invoiceFileName ? { invoiceFileName: purchaseData.invoiceFileName } : {}),
        ...(purchaseData.invoiceMimeType ? { invoiceMimeType: purchaseData.invoiceMimeType } : {}),
        ...(purchaseData.overallDiscountAmount && purchaseData.overallDiscountAmount > 0
          ? { overallDiscountAmount: purchaseData.overallDiscountAmount }
          : {}),
        ...(purchaseData.aiScanUsed ? { aiScanUsed: true } : {}),
        ...(purchaseData.aiScanConfidence ? { aiScanConfidence: purchaseData.aiScanConfidence } : {}),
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

      const rate = getCurrentItemValuationRate(item);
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
  scannedBarcode?: string;
  barcodeFormat?: BarcodeFormat;
  scannedCount?: number;
  packageUnitLabel?: string;
  conversionFactor?: number;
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
  issueSource?: 'MANUAL' | 'BARCODE_SCANNER';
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
  const activeAuthUser = auth.currentUser;
  const requestedActorUid = String(input.issuedByUid || '').trim();
  if (!requestedActorUid) {
    throw new Error('Authenticated user identity is required to issue stock.');
  }
  if (activeAuthUser && activeAuthUser.uid && activeAuthUser.uid !== requestedActorUid) {
    throw new Error('Your signed-in account does not match the active session. Please refresh the page and retry.');
  }
  const safeActorUid = activeAuthUser?.uid || requestedActorUid;
  const safeDeptName = String(input.departmentName ?? '').trim().slice(0, 120);
  if (!input.departmentId || !safeDeptName) {
    throw new Error('Please select a kitchen department.');
  }
  const receivedByName = String(input.receivedByName ?? '').trim().slice(0, 100);
  if (!receivedByName) {
    throw new Error('Please enter the Chef / Staff name receiving the stock.');
  }
  const safeIssuedByName =
    String(input.issuedByName ?? '').trim().slice(0, 100) ||
    activeAuthUser?.displayName?.trim().slice(0, 100) ||
    'Authorized User';
  const normalizedIssuedByRole = normalizeUserRole(input.issuedByRole);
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
    if (normalizedIssuedByRole !== 'OWNER' && normalizedIssuedByRole !== 'MANAGER') {
      throw new Error('Only an authorized Owner or Manager can attach a Manager Signature.');
    }
    if (!rawMgrSig.startsWith('data:image/png;base64,') || rawMgrSig.length > 130_000) {
      throw new Error('Invalid signature image format or size.');
    }
    initialManagerSignature = {
      status: 'SIGNED',
      signerUid: safeActorUid,
      signerName: safeIssuedByName,
      signerRole: normalizedIssuedByRole,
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
  let lastStep = 'init';
  let preparedWritePhase = 'none';
  let usedScanLines = false;
  let lastPreparedNextSeq: number | null = null;
  let lastPreparedFirstLine: Record<string, unknown> | null = null;

  const ensureAuthToken = async (forceRefresh: boolean) => {
    try {
      if (auth.currentUser && typeof auth.currentUser.getIdToken === 'function') {
        await auth.currentUser.getIdToken(forceRefresh);
      }
    } catch {
      // Proceed with existing token if refresh fails transiently (e.g. offline)
    }
  };

  const executeIssueTxn = async () => {
    lastStep = 'init';
    preparedWritePhase = 'none';
    usedScanLines = false;

    await runTransaction(db, async (transaction) => {
      // Phase 1: All Firestore reads BEFORE any write
      // Idempotency guard: if this exact draftSessionId was already confirmed in a prior attempt,
      // return the already-confirmed session cleanly WITHOUT deducting stock a second time.
      if (safeDraftSessionId) {
        lastStep = `read:issueSessions/${safeDraftSessionId}`;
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

      lastStep = 'read:issueCounters/default';
      const counterSnap = await transaction.get(counterRef);
      lastStep = `read:items(${input.items.length})`;
      const itemRefs = input.items.map((line) => getTenantDoc(restaurantId, 'items', line.itemId));
      const itemSnaps = await Promise.all(itemRefs.map((ref) => transaction.get(ref)));

      // Phase 2: Validate every item against live inventory
      const rawLastNumber = counterSnap.exists() ? Number(counterSnap.data()?.lastNumber ?? 0) : 0;
      const safeLastNumber =
        Number.isFinite(rawLastNumber) && rawLastNumber >= 0 ? Math.floor(rawLastNumber) : 0;
      const nextSequence = Math.max(1, safeLastNumber + 1);
      lastPreparedNextSeq = nextSequence;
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
        scanMeta?: {
          barcode: string;
          barcodeFormat: BarcodeFormat;
          scannedCount: number;
          packageUnitLabel: string;
          conversionFactor: number;
        };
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
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new IssueSessionValidationError(
            `Quantity for ${liveItem.name} must be greater than 0.`
          );
        }

        if (qty > previousStock) {
          throw new IssueSessionValidationError(
            `Insufficient stock for ${liveItem.name}. Available: ${previousStock} ${liveItem.unit}, Requested: ${qty} ${liveItem.unit}.`
          );
        }

        // Value every issued line using the item's live Current Rate from Current Stock
        // without modifying averageStockRate, lastPurchaseRate, or currentItemRate
        const rawRate = getCurrentItemValuationRate(liveItem);
        const rate = Number.isFinite(rawRate) && rawRate >= 0 ? rawRate : 0;
        const value = Number((qty * rate).toFixed(2));
        const rawNewStock = Number((previousStock - qty).toFixed(2));
        const newStock = Number.isFinite(rawNewStock) ? Math.max(0, rawNewStock === 0 ? 0 : rawNewStock) : 0;
        sessionTotalValue = Number((sessionTotalValue + (Number.isFinite(value) && value >= 0 ? value : 0)).toFixed(2));
        if (!lastPreparedFirstLine) {
          lastPreparedFirstLine = {
            itemId: liveItem.id,
            prevStk: previousStock,
            qtyVal: qty,
            newStk: newStock,
            rateVal: rate,
            val: value,
          };
        }

        const resolvedConv =
          Number(line.conversionFactor) > 0 ? Number(line.conversionFactor) : 1;
        const resolvedScannedCount =
          Number(line.scannedCount) > 0
            ? Number(Number(line.scannedCount).toFixed(2))
            : Number((qty / resolvedConv).toFixed(2));

        preparedLines.push({
          itemRef: itemRefs[idx],
          liveItem,
          qty,
          rate,
          value,
          previousStock,
          newStock,
          issueRef: doc(getTenantCol(restaurantId, 'issues')),
          ...(line.scannedBarcode
            ? {
                scanMeta: {
                  barcode: normalizeBarcodeValue(line.scannedBarcode),
                  barcodeFormat:
                    line.barcodeFormat || detectBarcodeFormat(line.scannedBarcode),
                  scannedCount: resolvedScannedCount > 0 ? resolvedScannedCount : qty,
                  packageUnitLabel: line.packageUnitLabel || liveItem.unit,
                  conversionFactor: resolvedConv,
                },
              }
            : {}),
        });
      }

      finalTotalValue = sessionTotalValue;

      // Phase 3: Atomic writes (if any fail, Firestore rolls back everything)
      preparedWritePhase = 'issueCounters/default';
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
        preparedWritePhase = `items/${entry.liveItem.id}`;
        transaction.update(entry.itemRef, {
          currentStock: entry.newStock,
          updatedAt: now,
        });

        // Write linked item-level Issue record so existing dashboard/consumption/reports remain 100% intact
        preparedWritePhase = `issues/${entry.issueRef.id}`;
        const issueDoc: Issue = {
          id: entry.issueRef.id,
          sessionId,
          issueNumber,
          issueDate,
          isBackdated,
          departmentId: input.departmentId,
          departmentName: safeDeptName,
          itemId: entry.liveItem.id,
          itemName: entry.liveItem.name,
          unit: entry.liveItem.unit,
          quantity: entry.qty,
          rate: entry.rate,
          value: entry.value,
          staffUid: input.receivedByUid || safeActorUid,
          staffName: receivedByName,
          issuedByUid: safeActorUid,
          issuedByName: safeIssuedByName,
          shift: input.shift,
          restaurantId,
          createdAt: now,
        };
        transaction.set(entry.issueRef, issueDoc);

        // Write immutable StockTransaction ledger entry (keeps actual deduction timestamp `now`)
        const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
        preparedWritePhase = `stockTransactions/${txnRef.id}`;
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
          departmentName: safeDeptName,
          staffUid: input.receivedByUid || safeActorUid,
          staffName: receivedByName,
          actorUid: safeActorUid,
          actorName: safeIssuedByName,
          referenceId: sessionId,
          reason: `Issue ${issueNumber} (Issue Date: ${formatDateKeyReadable(issueDate)}${
            isBackdated ? ' — Backdated' : ''
          }) to ${safeDeptName} (${input.shift} shift) — Received by ${receivedByName}`,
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
          ...(entry.scanMeta
            ? {
                scannedBarcode: entry.scanMeta.barcode,
                barcodeFormat: entry.scanMeta.barcodeFormat,
                scannedCount: entry.scanMeta.scannedCount,
                packageUnitLabel: entry.scanMeta.packageUnitLabel,
                conversionFactor: entry.scanMeta.conversionFactor,
              }
            : {}),
        });

        if (entry.scanMeta) {
          usedScanLines = true;
          const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
          preparedWritePhase = `scanHistory/${scanRef.id}`;
          const scanRecord: ScanHistoryRecord = {
            id: scanRef.id,
            restaurantId,
            itemId: entry.liveItem.id,
            itemName: entry.liveItem.name,
            barcode: entry.scanMeta.barcode,
            barcodeFormat: entry.scanMeta.barcodeFormat,
            scannedQuantity: entry.scanMeta.scannedCount,
            packageUnitLabel: entry.scanMeta.packageUnitLabel,
            conversionFactor: entry.scanMeta.conversionFactor,
            convertedStockQuantity: entry.qty,
            stockUnit: entry.liveItem.unit,
            transactionType: 'DEPT_ISSUE',
            transactionStatus: 'SUCCESS',
            departmentId: input.departmentId,
            departmentName: safeDeptName,
            referenceId: sessionId,
            referenceNumber: issueNumber,
            scannedByUid: safeActorUid,
            scannedByName: safeIssuedByName,
            ...(normalizedIssuedByRole ? { scannedByRole: normalizedIssuedByRole } : {}),
            notes: `Department Issue ${issueNumber} to ${safeDeptName} (Received by ${receivedByName})`,
            createdAt: now,
          };
          transaction.set(scanRef, scanRecord);
        }
      }

      preparedWritePhase = `issueSessions/${sessionId}`;
      const sessionDoc: import('../types').IssueSession = {
        id: sessionId,
        issueNumber,
        issueDate,
        issueTime,
        timezone,
        isBackdated,
        restaurantId,
        departmentId: input.departmentId,
        departmentName: safeDeptName,
        shift: input.shift,
        issuedByUid: safeActorUid,
        issuedByName: safeIssuedByName,
        ...(normalizedIssuedByRole ? { issuedByRole: normalizedIssuedByRole } : {}),
        receivedByUid: input.receivedByUid || null,
        receivedByName,
        items: sessionItems,
        totalItems: sessionItems.length,
        totalValue: sessionTotalValue,
        managerSignature: initialManagerSignature,
        receiverSignature: { status: 'PENDING' },
        ...(input.issueSource ? { issueSource: input.issueSource } : {}),
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(sessionRef, sessionDoc);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      preparedWritePhase = `auditLogs/${auditRef.id}`;
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: safeActorUid,
        actorName: safeIssuedByName,
        ...(normalizedIssuedByRole ? { actorRole: normalizedIssuedByRole } : {}),
        action: isBackdated ? 'STOCK_ISSUE_SESSION_CREATED_BACKDATED' : 'STOCK_ISSUE_SESSION_CREATED',
        entity: 'IssueSession',
        entityId: sessionId,
        details: `${isBackdated ? '[BACKDATED ENTRY] ' : ''}Created Issue ${issueNumber} | Issue Date: ${issueDate} | Entry Recorded At: ${now} | ${sessionItems.length} items, value ${sessionTotalValue.toFixed(2)} for ${safeDeptName} (${input.shift} shift), received by ${receivedByName}`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);
      preparedWritePhase = 'commit:transaction';
    });
  };

  try {
    await ensureAuthToken(false);
    try {
      await executeIssueTxn();
    } catch (firstErr) {
      const firstCode = String((firstErr as any)?.code || '').toLowerCase();
      const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const isPermErr =
        firstCode === 'permission-denied' ||
        /missing or insufficient permissions|permission_denied/i.test(firstMsg);
      if (isPermErr && auth.currentUser) {
        await ensureAuthToken(true);
        await executeIssueTxn();
      } else {
        throw firstErr;
      }
    }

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
    const errCode = String((err as any)?.code || '').toLowerCase();
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermissionDenied =
      errCode === 'permission-denied' ||
      /missing or insufficient permissions|permission_denied/i.test(rawMsg);

    if (isPermissionDenied) {
      let diagnosticReason = '';
      const diag: Record<string, unknown> = {
        step: lastStep,
        phase: preparedWritePhase,
        errCode: errCode || null,
        errMsg: rawMsg.slice(0, 180),
        nowIso: new Date().toISOString(),
        restaurantId,
        sessionId,
        actorUid: safeActorUid,
        actorRole: normalizedIssuedByRole || null,
        itemCount: input.items.length,
        issueDate,
        isBackdated,
        shift: input.shift ?? null,
        deptId: input.departmentId ?? null,
        deptLen: safeDeptName.length,
        rcvLen: receivedByName.length,
        issByLen: safeIssuedByName.length,
        createdLen: now.length,
        issNum: finalIssueNumber || null,
        nextSeq: lastPreparedNextSeq,
        totVal: Number.isFinite(finalTotalValue) ? finalTotalValue : 'NaN',
        firstLine: lastPreparedFirstLine,
        hasMgrSig: Boolean(rawMgrSig),
        hasScanLines: usedScanLines,
      };
      try {
        const authUser = auth.currentUser;
        const authProviders = Array.isArray(authUser?.providerData)
          ? authUser.providerData.map((p) => p.providerId).filter(Boolean)
          : [];
        const authPhone = authUser?.phoneNumber
          ? normalizePhoneE164Loose(authUser.phoneNumber).e164
          : '';
        diag.authProviders = authProviders;
        diag.hasPhone = Boolean(authPhone);

        const [restSnap, memberSnap, subSnap, counterDiagSnap] = await Promise.all([
          getDoc(doc(db, 'restaurants', restaurantId)).catch(() => null),
          getDoc(doc(db, 'restaurants', restaurantId, 'users', safeActorUid)).catch(() => null),
          getDoc(doc(db, 'restaurants', restaurantId, 'subscriptions', 'current')).catch(() => null),
          getDoc(counterRef).catch(() => null),
        ]);
        const restData = restSnap?.exists() ? (restSnap.data() as Record<string, any>) : null;
        const memberData = memberSnap?.exists() ? (memberSnap.data() as Record<string, any>) : null;
        const subData = subSnap?.exists() ? (subSnap.data() as Record<string, any>) : null;
        const legacySub =
          restData?.subscription && typeof restData.subscription === 'object'
            ? (restData.subscription as Record<string, any>)
            : null;
        const counterDiagData = counterDiagSnap?.exists()
          ? (counterDiagSnap.data() as Record<string, any>)
          : null;
        const isOwnerUid = Boolean(restData && restData.ownerUid === safeActorUid);
        const memberRole = normalizeUserRole(memberData?.role);
        const memberRestId = String(memberData?.restaurantId || '').trim();
        const explicitIssuePerm =
          memberData?.permissions && typeof memberData.permissions === 'object'
            ? (memberData.permissions as Record<string, any>).issue_stock
            : undefined;
        const entitlement = restData
          ? evaluateSubscriptionEntitlement(restData as any, subData as any, Date.now())
          : null;

        let hasPendingAuthLink = false;
        if (!isOwnerUid && !memberSnap?.exists()) {
          const authCol = collection(db, 'restaurants', restaurantId, 'authorizations');
          const checks: Promise<any>[] = [
            getDocs(query(authCol, where('attachedUid', '==', safeActorUid), limit(1))).catch(() => null),
            getDocs(query(authCol, where('targetUid', '==', safeActorUid), limit(1))).catch(() => null),
          ];
          if (authPhone) {
            checks.push(getDocs(query(authCol, where('phone', '==', authPhone), limit(1))).catch(() => null));
          }
          const snaps = await Promise.all(checks);
          hasPendingAuthLink = snaps.some((s) => s && !s.empty);
        }

        const describeValType = (v: unknown): string => {
          if (v === null) return 'null';
          if (v === undefined) return 'undef';
          if (typeof v === 'object' && v !== null && 'seconds' in (v as Record<string, unknown>)) {
            return 'timestamp';
          }
          return typeof v;
        };

        diag.owner = isOwnerUid;
        diag.restAcct = restData?.accountStatus ?? null;
        diag.restDel = restData?.isDeleted ?? null;
        diag.restCreatedAt = restData?.createdAt ?? null;
        diag.mExists = Boolean(memberSnap?.exists());
        diag.mRole = memberRole;
        diag.mStat = memberData?.status ?? null;
        diag.mAcct = memberData?.accountStatus ?? null;
        diag.mActive = memberData?.isActive ?? null;
        diag.mRest = memberRestId || null;
        diag.mIssuePerm = explicitIssuePerm ?? null;
        diag.subKeys = subData ? Object.keys(subData).sort() : null;
        diag.subStat = subData?.status ?? null;
        diag.subEnd = subData?.currentPeriodEnd ?? null;
        diag.subEndT = describeValType(subData?.currentPeriodEnd);
        diag.legStat = legacySub?.status ?? null;
        diag.legEnd = legacySub?.currentPeriodEnd ?? null;
        diag.legEndT = describeValType(legacySub?.currentPeriodEnd);
        diag.cntrExists = Boolean(counterDiagSnap?.exists());
        diag.cntrLast = counterDiagData?.lastNumber ?? null;
        diag.cntrLastT = describeValType(counterDiagData?.lastNumber);
        diag.cntrRest = counterDiagData?.restaurantId ?? null;
        diag.entOk = entitlement?.isEntitled ?? null;
        diag.entStat = entitlement?.status ?? null;
        diag.authPend = hasPendingAuthLink;

        if (!restSnap?.exists()) {
          diagnosticReason = 'The selected restaurant record could not be found.';
        } else if (
          restData?.isDeleted === true ||
          String(restData?.accountStatus || '').trim().toUpperCase() === 'DELETED'
        ) {
          diagnosticReason = 'This restaurant account is currently deactivated.';
        } else if (!isOwnerUid && !memberSnap?.exists()) {
          diagnosticReason = hasPendingAuthLink
            ? 'Your staff authorization is active, but your restaurant membership link has not finished syncing. Please sign out, sign back in, and retry (your unfinished draft is preserved).'
            : 'Your staff membership record for this restaurant is missing. Please ask the Restaurant Owner to re-sync your access (your unfinished draft is preserved).';
        } else if (!isOwnerUid && memberRestId && memberRestId !== restaurantId) {
          diagnosticReason = 'Your account is linked to a different restaurant workspace. Please switch to the correct restaurant and retry.';
        } else if (
          !isOwnerUid &&
          memberData &&
          !isMembershipActiveForAccess(memberData)
        ) {
          diagnosticReason = 'Your user account is currently suspended or inactive for this restaurant.';
        } else if (entitlement && !entitlement.isEntitled) {
          diagnosticReason = 'Your restaurant subscription or free trial has expired. Please renew your plan to confirm stock issues (your unfinished draft is preserved).';
        } else if (
          !isOwnerUid &&
          memberRole !== 'OWNER' &&
          explicitIssuePerm === false
        ) {
          diagnosticReason = 'Issue Stock permission is currently turned off for your account. Please ask the Restaurant Owner to enable "Issue Stock & Pre-Shift" in Team & Permissions.';
        } else if (
          !isOwnerUid &&
          memberRole === 'DEPARTMENT_STAFF' &&
          explicitIssuePerm !== true
        ) {
          diagnosticReason = 'Department Staff accounts require explicit "Issue Stock & Pre-Shift" permission from the Owner or Manager to confirm stock issues.';
        }
      } catch {
        // Keep default plain-language message if diagnostic reads fail
      }

      console.error('[IssueCreate DENIED]', JSON.stringify(diag));
      throw new Error(
        diagnosticReason
          ? `Unable to confirm this issue session. ${diagnosticReason}`
          : 'Unable to confirm this issue session due to an account access check. Your unfinished draft has been kept safe. Please refresh the page, verify you are signed in as an active Owner, Manager, or authorized Staff member, and retry.'
      );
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

export interface EditDepartmentIssueInput {
  sessionId: string;
  isLegacy?: boolean;
  legacyIssueId?: string;
  editedLines: IssueEditLineInput[];
  updatedDepartmentId: string;
  updatedDepartmentName: string;
  updatedIssueDate: string;
  updatedNotes?: string;
  correctionReason: string;
  timezone?: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole;
  hasIssueStockPermission: boolean;
  confirmedAuthorizedReview?: boolean;
  warningReasonsFromServer?: string[];
  subsequentTxnsByItemId?: Map<string, { count: number; lastAt?: string }>;
  idempotencyKey: string;
}

export interface EditDepartmentIssueResult {
  idempotentReplay: boolean;
  correction: import('../types').IssueCorrectionRecord;
  plan?: IssueEditPlanResult;
}

/**
 * Atomically edits an existing Department Issued record (both modern `issueSessions`
 * and legacy `issues` records) inside a single Firestore transaction:
 * - Deterministic idempotency guard (`issueCorrections/{correctionId}`) prevents duplicate stock adjustments
 * - Adjusts live `items/{itemId}.currentStock` strictly by the difference (never touches WAC)
 * - Strictly blocks negative stock
 * - Preserves original issue history (`originalSnapshot` + immutable `issueCorrections` + `stockTransactions` + `auditLogs`)
 */
export async function editDepartmentIssueTransaction(
  restaurantId: string,
  input: EditDepartmentIssueInput
): Promise<EditDepartmentIssueResult> {
  if (!restaurantId) {
    throw new Error('Restaurant ID is required.');
  }
  if (!input.sessionId) {
    throw new Error('Issue session ID is required.');
  }
  if (!input.actorUid || !input.actorName?.trim()) {
    throw new Error('Authenticated user identity is required to edit an issued record.');
  }
  const activeAuthUid = auth.currentUser?.uid || '';
  if (!activeAuthUid) {
    throw new Error('You must be signed in to save this issue correction. Please sign in and retry.');
  }
  if (activeAuthUid !== input.actorUid) {
    throw new Error('Your signed-in session changed. Please reload the page and retry this issue correction.');
  }
  if (!input.idempotencyKey || input.idempotencyKey.trim().length < 6) {
    throw new Error('Valid idempotency key is required.');
  }

  class IssueEditValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'IssueEditValidationError';
    }
  }

  const timezone = resolveSafeTimeZone(input.timezone);
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const todayDateKey = getLocalDateKey(nowDate, timezone);
  const isLegacy = Boolean(input.isLegacy || input.sessionId.startsWith('legacy_'));
  const resolvedLegacyId = isLegacy
    ? input.legacyIssueId || input.sessionId.replace(/^legacy_/, '')
    : undefined;

  const correctionId = buildDeterministicIssueCorrectionId(
    input.sessionId,
    input.idempotencyKey.trim()
  );
  const correctionRef = getTenantDoc(restaurantId, 'issueCorrections', correctionId);
  const deptRef = getTenantDoc(restaurantId, 'departments', input.updatedDepartmentId);

  let savedCorrection: import('../types').IssueCorrectionRecord | null = null;
  let wasReplay = false;
  let computedPlan: IssueEditPlanResult | undefined;
  let lastStep = 'init';
  let preparedWritePhase = 'none';
  let diagHasStockAdjustment = false;
  let diagIsSigned = false;
  let diagIssueDateChanged = false;
  let diagDepartmentChanged = false;
  let diagItemCount = 0;

  const ensureAuthToken = async (forceRefresh: boolean) => {
    try {
      if (auth.currentUser && typeof auth.currentUser.getIdToken === 'function') {
        await auth.currentUser.getIdToken(forceRefresh);
      }
    } catch {
      // Proceed with existing token if refresh fails transiently (e.g. offline)
    }
  };

  const executeTransaction = async () => {
    savedCorrection = null;
    wasReplay = false;
    computedPlan = undefined;
    lastStep = 'init';
    preparedWritePhase = 'none';

    await runTransaction(db, async (transaction) => {
      // =====================================================================
      // PHASE 1: ALL READS FIRST (Firestore transaction requirement)
      // =====================================================================
      lastStep = `read:issueCorrections/${correctionId}`;
      const existingCorrSnap = await transaction.get(correctionRef);
      if (existingCorrSnap.exists()) {
        savedCorrection = {
          ...(existingCorrSnap.data() as import('../types').IssueCorrectionRecord),
          id: existingCorrSnap.id,
        };
        wasReplay = true;
        return;
      }

      lastStep = `read:departments/${input.updatedDepartmentId}`;
      const deptSnap = await transaction.get(deptRef);
      if (!deptSnap.exists()) {
        throw new IssueEditValidationError('Selected department was not found for this restaurant.');
      }
      const deptData = deptSnap.data() as Department;
      if (deptData.restaurantId && deptData.restaurantId !== restaurantId) {
        throw new IssueEditValidationError('Selected department does not belong to this restaurant.');
      }
      const authoritativeDeptName = (deptData.name || input.updatedDepartmentName || '')
        .trim()
        .slice(0, 120);
      if (!authoritativeDeptName) {
        throw new IssueEditValidationError('Selected department name is missing.');
      }

      let liveSession: import('../types').IssueSession;
      let sessionRef: ReturnType<typeof getTenantDoc> | null = null;
      let legacyIssueRef: ReturnType<typeof getTenantDoc> | null = null;
      let legacyIssueDoc: Issue | null = null;

      if (isLegacy) {
        if (!resolvedLegacyId) {
          throw new IssueEditValidationError('Legacy issue document ID is missing.');
        }
        legacyIssueRef = getTenantDoc(restaurantId, 'issues', resolvedLegacyId);
        const legSnap = await transaction.get(legacyIssueRef);
        if (!legSnap.exists()) {
          throw new IssueEditValidationError('Original issued record was not found.');
        }
        legacyIssueDoc = { ...(legSnap.data() as Issue), id: legSnap.id };
        if (legacyIssueDoc.restaurantId && legacyIssueDoc.restaurantId !== restaurantId) {
          throw new IssueEditValidationError('You do not have permission to edit another restaurant’s issue record.');
        }
        const resolvedDate =
          legacyIssueDoc.issueDate && /^\d{4}-\d{2}-\d{2}$/.test(legacyIssueDoc.issueDate)
            ? legacyIssueDoc.issueDate
            : getLocalDateKey(legacyIssueDoc.createdAt, timezone);
        liveSession = {
          id: input.sessionId,
          issueNumber:
            legacyIssueDoc.issueNumber || `LEGACY-${legacyIssueDoc.id.slice(-5).toUpperCase()}`,
          issueDate: resolvedDate,
          issueTime: getLocalTimeString(legacyIssueDoc.createdAt, timezone),
          timezone,
          isBackdated: legacyIssueDoc.isBackdated,
          restaurantId: legacyIssueDoc.restaurantId,
          departmentId: legacyIssueDoc.departmentId,
          departmentName: legacyIssueDoc.departmentName,
          shift: legacyIssueDoc.shift || 'GENERAL',
          issuedByUid: legacyIssueDoc.issuedByUid,
          issuedByName: legacyIssueDoc.issuedByName,
          receivedByUid: null,
          receivedByName: legacyIssueDoc.staffName || 'Staff',
          notes: legacyIssueDoc.notes || '',
          items: [
            {
              itemId: legacyIssueDoc.itemId,
              itemName: legacyIssueDoc.itemName,
              quantity: Number(legacyIssueDoc.quantity) || 0,
              unit: legacyIssueDoc.unit || 'Unit',
              rate: Number(legacyIssueDoc.rate) || 0,
              value: Number(legacyIssueDoc.value) || 0,
              issueRecordId: legacyIssueDoc.id,
            },
          ],
          totalItems: 1,
          totalValue: Number(legacyIssueDoc.value) || 0,
          managerSignature: { status: 'PENDING' },
          receiverSignature: { status: 'PENDING' },
          editCount: legacyIssueDoc.editCount || 0,
          isLegacy: true,
          createdAt: legacyIssueDoc.createdAt,
        };
      } else {
        sessionRef = getTenantDoc(restaurantId, 'issueSessions', input.sessionId);
        const sessSnap = await transaction.get(sessionRef);
        if (!sessSnap.exists()) {
          throw new IssueEditValidationError('Issue session not found.');
        }
        liveSession = {
          ...(sessSnap.data() as import('../types').IssueSession),
          id: sessSnap.id,
        };
        if (liveSession.restaurantId && liveSession.restaurantId !== restaurantId) {
          throw new IssueEditValidationError('You do not have permission to edit another restaurant’s issue record.');
        }
      }

      diagItemCount = Array.isArray(liveSession.items) ? liveSession.items.length : 0;

      // Collect every unique itemId touched by original lines or edited lines
      const allItemIds = new Set<string>();
      for (const item of liveSession.items || []) {
        if (item.itemId) allItemIds.add(item.itemId);
      }
      for (const line of input.editedLines || []) {
        if (line.itemId) allItemIds.add(line.itemId);
      }

      const itemsById = new Map<string, Item>();
      const itemRefsById = new Map<string, ReturnType<typeof getTenantDoc>>();
      for (const itemId of allItemIds) {
        const ref = getTenantDoc(restaurantId, 'items', itemId);
        itemRefsById.set(itemId, ref);
        const snap = await transaction.get(ref);
        if (snap.exists()) {
          const itemData = { ...(snap.data() as Item), id: snap.id };
          if (!itemData.restaurantId || itemData.restaurantId === restaurantId) {
            itemsById.set(itemId, itemData);
          }
        }
      }

      // Read linked item-level `issues` docs for modern sessions so we only update ones that exist in this restaurant
      const linkedIssueSnaps = new Map<
        string,
        { ref: ReturnType<typeof getTenantDoc>; data: Issue }
      >();
      if (!isLegacy) {
        for (const origItem of liveSession.items || []) {
          if (origItem.issueRecordId) {
            const ref = getTenantDoc(restaurantId, 'issues', origItem.issueRecordId);
            const snap = await transaction.get(ref);
            if (snap.exists()) {
              const linkedData = { ...(snap.data() as Issue), id: snap.id };
              if (!linkedData.restaurantId || linkedData.restaurantId === restaurantId) {
                linkedIssueSnaps.set(origItem.issueRecordId, { ref, data: linkedData });
              }
            }
          }
        }
      }

      // =====================================================================
      // PHASE 2: STRICT IN-TRANSACTION COMPUTATION & VALIDATION
      // =====================================================================
      const plan = computeIssueEditPlan({
        session: liveSession,
        editedLines: input.editedLines,
        updatedDepartmentId: input.updatedDepartmentId,
        updatedDepartmentName: authoritativeDeptName,
        updatedIssueDate: input.updatedIssueDate,
        updatedNotes: input.updatedNotes,
        correctionReason: input.correctionReason,
        itemsById,
        todayDateKey,
        actorRole: input.actorRole,
        hasIssueStockPermission: input.hasIssueStockPermission,
        subsequentTxnsByItemId: input.subsequentTxnsByItemId,
      });

      if (!plan.valid) {
        throw new IssueEditValidationError(plan.errors[0] || 'Issue edit validation failed.');
      }

      const combinedWarnings = Array.from(
        new Set([...(input.warningReasonsFromServer || []), ...plan.warnings])
      );
      if (
        (plan.requiresAuthorizedReview || combinedWarnings.length > 0) &&
        !input.confirmedAuthorizedReview
      ) {
        throw new IssueEditValidationError(
          'Explicit confirmation is required before saving this issue correction.'
        );
      }

      computedPlan = plan;
      diagHasStockAdjustment = plan.stockAdjustments.length > 0;
      diagIsSigned = plan.isSignedSession;
      diagDepartmentChanged =
        plan.updatedDepartmentId !== String(liveSession.departmentId || '').trim();
      diagIssueDateChanged =
        plan.updatedIssueDate !== String(liveSession.issueDate || '').trim();

      // =====================================================================
      // PHASE 3: ATOMIC WRITES (Correction Record first, then Stock, Ledger,
      // Issues, Session, and Audit — all committed atomically in 1 transaction)
      // =====================================================================
      lastStep = 'commit:transaction';
      const safeActorName = (input.actorName || '').trim().slice(0, 100) || 'Authorized User';
      const rawRoleUpper = String(input.actorRole || '').trim().toUpperCase();
      const safeActorRole: UserRole =
        rawRoleUpper === 'OWNER' ||
        rawRoleUpper === 'MANAGER' ||
        rawRoleUpper === 'STOREKEEPER' ||
        rawRoleUpper === 'DEPARTMENT_STAFF'
          ? rawRoleUpper
          : 'MANAGER';
      const rawEditCount = liveSession.editCount;
      const nextEditCount =
        typeof rawEditCount === 'number' && Number.isFinite(rawEditCount) && rawEditCount >= 0
          ? Math.floor(rawEditCount) + 1
          : 1;
      const safeUpdatedDeptName = String(plan.updatedDepartmentName || '').trim().slice(0, 120);
      const safeUpdatedNotes = String(plan.updatedNotes || '').slice(0, 400);
      const safeCorrectionReason = String(plan.correctionReason || '').trim().slice(0, 400);
      const safeOriginalIssueDate =
        typeof liveSession.issueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(liveSession.issueDate.trim())
          ? liveSession.issueDate.trim()
          : getLocalDateKey(liveSession.createdAt, timezone);
      const issueDateChanged = plan.updatedIssueDate !== safeOriginalIssueDate;

      const stripUndefined = <T,>(val: T): T => {
        if (Array.isArray(val)) return val.map((item) => stripUndefined(item)) as unknown as T;
        if (val !== null && typeof val === 'object') {
          if (
            val instanceof Date ||
            typeof (val as { toDate?: unknown }).toDate === 'function'
          ) {
            return val;
          }
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (v !== undefined) out[k] = stripUndefined(v);
          }
          return out as T;
        }
        return val;
      };

      // Pre-build deterministic stock transaction IDs & finalized adjustments so the
      // immutable correction document is written BEFORE stock updates in the transaction.
      const stockTransactionIds: string[] = [];
      const finalizedStockAdjustments: import('../types').IssueCorrectionStockAdjustment[] = [];
      const pendingStockTxns: Array<{
        adj: import('../types').IssueCorrectionStockAdjustment;
        itemRef: ReturnType<typeof getTenantDoc>;
        txnRef: ReturnType<typeof getTenantDoc>;
        stockTxn: StockTransaction;
      }> = [];

      for (let idx = 0; idx < plan.stockAdjustments.length; idx += 1) {
        const adj = plan.stockAdjustments[idx];
        const itemRef = itemRefsById.get(adj.itemId);
        if (!itemRef) {
          throw new IssueEditValidationError(`Inventory item reference missing for ${adj.itemName}.`);
        }

        // Deterministic stock transaction ID prevents duplicate ledger entries on retries
        const txnId = `stxn_${correctionId}_${idx}`.slice(0, 120);
        const txnRef = getTenantDoc(restaurantId, 'stockTransactions', txnId);
        const movementLabel =
          adj.stockDelta > 0
            ? `Returned +${adj.stockDelta} ${adj.unit} to store`
            : `Deducted ${Math.abs(adj.stockDelta)} ${adj.unit} from store`;

        const stockTxn: StockTransaction = {
          id: txnId,
          itemId: adj.itemId,
          itemName: adj.itemName,
          unit: adj.unit,
          type: 'ISSUE_CORRECTION',
          quantity: adj.stockDelta,
          previousStock: adj.previousStock,
          newStock: adj.newStock,
          rate: adj.rate,
          value: adj.value,
          departmentId: plan.updatedDepartmentId,
          departmentName: plan.updatedDepartmentName,
          staffUid: liveSession.receivedByUid || input.actorUid,
          staffName: liveSession.receivedByName,
          actorUid: input.actorUid,
          actorName: safeActorName,
          reason: `Issue #${liveSession.issueNumber} correction (${movementLabel}): ${plan.correctionReason}`,
          referenceId: correctionId,
          restaurantId,
          createdAt: nowIso,
        };

        stockTransactionIds.push(txnId);
        finalizedStockAdjustments.push({
          ...adj,
          stockTransactionId: txnId,
        });
        pendingStockTxns.push({ adj, itemRef, txnRef, stockTxn });
      }

      // 1. Write immutable correction record FIRST inside the atomic transaction
      const correctionRecord: import('../types').IssueCorrectionRecord = stripUndefined({
        id: correctionId,
        restaurantId,
        issueSessionId: liveSession.id,
        issueNumber: String(liveSession.issueNumber || 'ISSUE').slice(0, 40),
        isLegacyIssue: isLegacy,
        ...(resolvedLegacyId ? { legacyIssueId: resolvedLegacyId } : {}),
        correctionType: 'QUANTITY_OR_DETAILS',
        originalDepartmentId: String(liveSession.departmentId || '').slice(0, 128),
        originalDepartmentName: String(liveSession.departmentName || '').slice(0, 120),
        updatedDepartmentId: String(plan.updatedDepartmentId || '').slice(0, 128),
        updatedDepartmentName: safeUpdatedDeptName,
        originalIssueDate: safeOriginalIssueDate,
        updatedIssueDate: plan.updatedIssueDate,
        originalNotes: String(liveSession.notes || '').slice(0, 400),
        updatedNotes: safeUpdatedNotes,
        originalItems: liveSession.items,
        updatedItems: plan.updatedItems,
        originalTotalValue: plan.originalTotalValue,
        updatedTotalValue: plan.updatedTotalValue,
        itemDeltas: plan.itemDeltas,
        stockAdjustments: finalizedStockAdjustments,
        stockAdjusted: finalizedStockAdjustments.length > 0,
        stockTransactionIds,
        hadHistoricalOrSignedWarning: combinedWarnings.length > 0,
        warningReasons: combinedWarnings,
        correctionReason: safeCorrectionReason,
        editedByUid: input.actorUid,
        editedByName: safeActorName,
        editedByRole: safeActorRole,
        idempotencyKey: input.idempotencyKey.trim().slice(0, 120),
        createdAt: nowIso,
      });
      preparedWritePhase = `issueCorrections/${correctionId}`;
      lastStep = 'commit:transaction';
      transaction.set(correctionRef, correctionRecord);
      savedCorrection = correctionRecord;

      // 2. Apply inventory stock deltas and immutable stock transaction ledger entries
      preparedWritePhase = 'items+stockTransactions';
      for (const entry of pendingStockTxns) {
        // Update ONLY currentStock & updatedAt (never alters WAC or lastPurchaseRate)
        transaction.update(entry.itemRef, {
          currentStock: entry.adj.newStock,
          updatedAt: nowIso,
        });
        transaction.set(entry.txnRef, stripUndefined(entry.stockTxn));
      }

      // 3. Update legacy issue or modern issueSession (+ linked item-level issues)
      if (isLegacy && legacyIssueRef) {
        preparedWritePhase = `issues/${resolvedLegacyId}`;
        const updatedLine = plan.updatedItems[0];
        const legacyUpdatePayload: Record<string, unknown> = {
          departmentId: plan.updatedDepartmentId,
          departmentName: safeUpdatedDeptName,
          notes: safeUpdatedNotes,
          editCount: nextEditCount,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: safeCorrectionReason,
          updatedAt: nowIso,
        };
        if (issueDateChanged) {
          legacyUpdatePayload.issueDate = plan.updatedIssueDate;
          legacyUpdatePayload.isBackdated = plan.updatedIsBackdated;
        }
        if (plan.hasItemOrQtyChanges) {
          legacyUpdatePayload.itemId = updatedLine.itemId;
          legacyUpdatePayload.itemName = updatedLine.itemName;
          legacyUpdatePayload.unit = updatedLine.unit;
          legacyUpdatePayload.quantity = updatedLine.quantity;
          legacyUpdatePayload.rate = updatedLine.rate;
          legacyUpdatePayload.value = updatedLine.value;
        }
        if (
          issueDateChanged &&
          (typeof legacyIssueDoc?.originalIssueDate !== 'string' ||
            !legacyIssueDoc.originalIssueDate.trim())
        ) {
          legacyUpdatePayload.originalIssueDate = safeOriginalIssueDate;
        }
        transaction.update(legacyIssueRef, stripUndefined(legacyUpdatePayload));
      } else if (sessionRef) {
        // Update linked item-level `issues` docs so reports & analytics stay 100% consistent
        preparedWritePhase = 'linkedIssues';
        for (let idx = 0; idx < plan.updatedItems.length; idx += 1) {
          const updatedLine = plan.updatedItems[idx];
          const delta = plan.itemDeltas[idx];
          if (updatedLine.issueRecordId && linkedIssueSnaps.has(updatedLine.issueRecordId)) {
            const linked = linkedIssueSnaps.get(updatedLine.issueRecordId)!;
            const linkedUpdatePayload: Record<string, unknown> = {
              departmentId: plan.updatedDepartmentId,
              departmentName: safeUpdatedDeptName,
              notes: safeUpdatedNotes,
              editCount: nextEditCount,
              lastEditedAt: nowIso,
              lastEditedByUid: input.actorUid,
              lastEditedByName: safeActorName,
              lastEditReason: safeCorrectionReason,
              updatedAt: nowIso,
            };
            if (issueDateChanged) {
              linkedUpdatePayload.issueDate = plan.updatedIssueDate;
              linkedUpdatePayload.isBackdated = plan.updatedIsBackdated;
            }
            const lineChanged =
              Boolean(delta?.itemChanged) ||
              Math.abs((delta?.updatedQuantity ?? 0) - (delta?.originalQuantity ?? 0)) > 0.0001;
            if (lineChanged) {
              linkedUpdatePayload.itemId = updatedLine.itemId;
              linkedUpdatePayload.itemName = updatedLine.itemName;
              linkedUpdatePayload.unit = updatedLine.unit;
              linkedUpdatePayload.quantity = updatedLine.quantity;
              linkedUpdatePayload.rate = updatedLine.rate;
              linkedUpdatePayload.value = updatedLine.value;
            }
            if (
              issueDateChanged &&
              (typeof linked.data.originalIssueDate !== 'string' ||
                !linked.data.originalIssueDate.trim())
            ) {
              linkedUpdatePayload.originalIssueDate = safeOriginalIssueDate;
            }
            transaction.update(linked.ref, stripUndefined(linkedUpdatePayload));
          }
        }

        preparedWritePhase = `issueSessions/${input.sessionId}`;
        const sessionUpdatePayload: Record<string, unknown> = {
          departmentId: plan.updatedDepartmentId,
          departmentName: safeUpdatedDeptName,
          notes: safeUpdatedNotes,
          editCount: nextEditCount,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: safeCorrectionReason,
          updatedAt: nowIso,
        };
        if (issueDateChanged) {
          sessionUpdatePayload.issueDate = plan.updatedIssueDate;
          sessionUpdatePayload.isBackdated = plan.updatedIsBackdated;
        }
        if (plan.hasItemOrQtyChanges) {
          sessionUpdatePayload.items = stripUndefined(plan.updatedItems);
          sessionUpdatePayload.totalItems = plan.updatedItems.length;
          sessionUpdatePayload.totalValue = plan.updatedTotalValue;
        }

        // Capture immutable original baseline on the very first edit (or if existing value is null/non-object)
        if (!liveSession.originalSnapshot || typeof liveSession.originalSnapshot !== 'object') {
          sessionUpdatePayload.originalSnapshot = stripUndefined({
            issueDate: safeOriginalIssueDate,
            departmentId: liveSession.departmentId,
            departmentName: liveSession.departmentName,
            notes: String(liveSession.notes || '').slice(0, 400),
            items: liveSession.items,
            totalValue: plan.originalTotalValue,
            capturedAt: nowIso,
          });
        }

        transaction.update(sessionRef, stripUndefined(sessionUpdatePayload));
      }

      // 4. Write immutable audit log entry
      const stockSummary =
        finalizedStockAdjustments.length > 0
          ? finalizedStockAdjustments
              .map(
                (a) =>
                  `${a.itemName}: ${a.stockDelta > 0 ? '+' : ''}${a.stockDelta} ${a.unit} (${a.previousStock} -> ${a.newStock})`
              )
              .join('; ')
          : 'No stock quantity change';

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: input.actorUid,
        actorName: safeActorName,
        actorRole: safeActorRole,
        action: 'DEPARTMENT_ISSUE_EDITED',
        entity: 'IssueCorrection',
        entityId: correctionId,
        details: `Edited Issue #${liveSession.issueNumber} (${liveSession.departmentName} -> ${plan.updatedDepartmentName}, Date: ${safeOriginalIssueDate} -> ${plan.updatedIssueDate}). Stock adjustments: ${stockSummary}. Reason: ${plan.correctionReason}`,
        restaurantId,
        createdAt: nowIso,
      };
      preparedWritePhase = `auditLogs/${auditRef.id}`;
      lastStep = 'commit:transaction';
      transaction.set(auditRef, audit);
    });
  };

  try {
    await ensureAuthToken(false);
    try {
      await executeTransaction();
    } catch (firstErr) {
      const firstCode = String((firstErr as { code?: string } | null)?.code || '').toLowerCase();
      const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const isPermErr =
        firstCode === 'permission-denied' ||
        /missing or insufficient permissions|permission_denied/i.test(firstMsg);
      if (isPermErr) {
        // Retry exactly once with a fresh ID token in case claims or membership were just updated
        await ensureAuthToken(true);
        await executeTransaction();
      } else {
        throw firstErr;
      }
    }

    if (!savedCorrection) {
      throw new Error('Failed to persist issue correction.');
    }

    return {
      idempotentReplay: wasReplay,
      correction: savedCorrection,
      plan: computedPlan,
    };
  } catch (err) {
    if (err instanceof IssueEditValidationError) {
      throw err;
    }
    const errCode = String((err as { code?: string } | null)?.code || '').toLowerCase();
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (
      errCode === 'permission-denied' ||
      /missing or insufficient permissions|permission_denied/i.test(rawMsg)
    ) {
      // Read-only diagnostics to give the authorized user an exact plain-language reason without weakening rules
      let diagnosticReason = '';
      let diagDetails: Record<string, unknown> = {};
      try {
        const targetIssueRef =
          isLegacy && resolvedLegacyId
            ? getTenantDoc(restaurantId, 'issues', resolvedLegacyId)
            : getTenantDoc(restaurantId, 'issueSessions', input.sessionId);
        const [restSnap, memberSnap, subSnap, targetIssueSnap] = await Promise.all([
          getDoc(doc(db, 'restaurants', restaurantId)).catch(() => null),
          getDoc(doc(db, 'restaurants', restaurantId, 'users', activeAuthUid)).catch(() => null),
          getDoc(doc(db, 'restaurants', restaurantId, 'subscriptions', 'current')).catch(() => null),
          getDoc(targetIssueRef).catch(() => null),
        ]);
        const restData = restSnap?.exists() ? restSnap.data() : null;
        const memberData = memberSnap?.exists() ? memberSnap.data() : null;
        const subData = subSnap?.exists() ? subSnap.data() : null;
        const targetIssueData = targetIssueSnap?.exists() ? targetIssueSnap.data() : null;
        const isOwnerUid = restData?.ownerUid === activeAuthUid;
        const authEmail = (auth.currentUser?.email || '').trim().toLowerCase();
        const authPhone = auth.currentUser?.phoneNumber || '';
        const authProviders = (auth.currentUser?.providerData || []).map((p) => p.providerId);
        const isPlatformAdminEmail =
          authEmail === 'kjass7577@gmail.com' && Boolean(auth.currentUser?.emailVerified);
        const memberRole = String(memberData?.role || '').trim().toUpperCase();
        const memberRestId = String(memberData?.restaurantId || '').trim();
        const legacySub =
          restData?.subscription && typeof restData.subscription === 'object'
            ? restData.subscription
            : null;
        const entitlement = restData
          ? evaluateSubscriptionEntitlement(restData as any, subData as any, Date.now())
          : null;

        let hasPendingAuthLink = false;
        if (!isPlatformAdminEmail && !isOwnerUid && !memberSnap?.exists()) {
          const authCol = collection(db, 'restaurants', restaurantId, 'authorizations');
          const authChecks: Array<Promise<any>> = [
            getDocs(query(authCol, where('attachedUid', '==', activeAuthUid))).catch(() => null),
          ];
          if (authEmail) {
            authChecks.push(getDocs(query(authCol, where('email', '==', authEmail))).catch(() => null));
          }
          if (authPhone) {
            authChecks.push(getDocs(query(authCol, where('phone', '==', authPhone))).catch(() => null));
          }
          const authSnaps = await Promise.all(authChecks);
          hasPendingAuthLink = authSnaps.some(
            (s) =>
              s &&
              !s.empty &&
              s.docs.some((d: any) => isMembershipActiveForAccess(d.data()))
          );
        }

        const linkedIssueProblems: Array<Record<string, unknown>> = [];
        if (!isLegacy && Array.isArray(targetIssueData?.items)) {
          for (const it of targetIssueData.items) {
            if (it?.issueRecordId) {
              const liSnap = await getDoc(
                getTenantDoc(restaurantId, 'issues', it.issueRecordId)
              ).catch(() => null);
              if (!liSnap?.exists()) {
                linkedIssueProblems.push({ id: it.issueRecordId, exists: false });
              } else {
                const li = liSnap.data();
                const badRest =
                  Boolean(li?.restaurantId) &&
                  String(li.restaurantId).trim() !== '' &&
                  String(li.restaurantId).trim() !== restaurantId;
                const badOrigDate =
                  typeof li?.originalIssueDate === 'string' &&
                  li.originalIssueDate.trim() !== '' &&
                  li.originalIssueDate !== li.issueDate;
                if (badRest || badOrigDate) {
                  linkedIssueProblems.push({
                    id: it.issueRecordId,
                    restaurantId: li?.restaurantId ?? null,
                    issueDate: li?.issueDate ?? null,
                    originalIssueDate: li?.originalIssueDate ?? null,
                    deptId: li?.departmentId ?? null,
                  });
                }
              }
            }
          }
        }

        diagDetails = {
          errCode: errCode || null,
          errMsg: rawMsg.slice(0, 180),
          nowIso: new Date().toISOString(),
          authProviders,
          hasVerifiedEmail: Boolean(auth.currentUser?.emailVerified),
          hasPhoneNumber: Boolean(authPhone),
          restExists: Boolean(restSnap?.exists()),
          restAccountStatus: restData?.accountStatus ?? null,
          restIsDeleted: restData?.isDeleted ?? null,
          restOwnerUid: restData?.ownerUid ?? null,
          isOwnerUid,
          memberExists: Boolean(memberSnap?.exists()),
          memberRole: memberRole || null,
          memberStatus: memberData?.status ?? null,
          memberAccountStatus: memberData?.accountStatus ?? null,
          memberIsActive: memberData?.isActive ?? null,
          memberRestId: memberRestId || null,
          subExists: Boolean(subSnap?.exists()),
          subKeys: subData ? Object.keys(subData).sort() : null,
          subStatus: subData?.status ?? null,
          subPeriodEnd: subData?.currentPeriodEnd ?? null,
          subPeriodEndType: subData?.currentPeriodEnd ? typeof subData.currentPeriodEnd : null,
          legacySubStatus: legacySub?.status ?? null,
          legacySubPeriodEnd: legacySub?.currentPeriodEnd ?? null,
          legacySubPeriodEndType: legacySub?.currentPeriodEnd ? typeof legacySub.currentPeriodEnd : null,
          entitlementOk: entitlement?.isEntitled ?? null,
          entitlementStatus: entitlement?.status ?? null,
          entitlementRawStatus: entitlement?.rawStatus ?? null,
          targetIssueExists: Boolean(targetIssueSnap?.exists()),
          targetIssueRestId: targetIssueData?.restaurantId ?? null,
          targetIssueNumber: targetIssueData?.issueNumber ?? null,
          targetIssueDeptId: targetIssueData?.departmentId ?? null,
          targetIssueDeptNameLen:
            typeof targetIssueData?.departmentName === 'string'
              ? targetIssueData.departmentName.length
              : null,
          targetIssueNotesLen:
            typeof targetIssueData?.notes === 'string' ? targetIssueData.notes.length : null,
          targetIssueOrigSnapType:
            targetIssueData?.originalSnapshot !== undefined
              ? targetIssueData.originalSnapshot === null
                ? 'null'
                : typeof targetIssueData.originalSnapshot
              : null,
          targetIssueMgrSig: targetIssueData?.managerSignature?.status ?? null,
          targetIssueRcvSig: targetIssueData?.receiverSignature?.status ?? null,
          targetIssueCreatedAtType:
            targetIssueData?.createdAt !== undefined ? typeof targetIssueData.createdAt : null,
          targetIssueEditCountType:
            targetIssueData?.editCount !== undefined ? typeof targetIssueData.editCount : null,
          targetIssueEditCount: targetIssueData?.editCount ?? null,
          targetIssueDate: targetIssueData?.issueDate ?? null,
          targetIssueOrigDate: targetIssueData?.originalIssueDate ?? null,
          targetIssueItemsCount: Array.isArray(targetIssueData?.items)
            ? targetIssueData.items.length
            : null,
          targetIssueHasValidCorrId: /^[a-zA-Z0-9_-]{1,128}$/.test(correctionId),
          correctionReasonLen: String(input.correctionReason || '').trim().length,
          actorNameLen: String(input.actorName || '').trim().length,
          updatedDeptNameLen: String(input.updatedDepartmentName || '').trim().length,
          updatedNotesLen: String(input.updatedNotes || '').length,
          linkedIssueProblems,
          hasPendingAuthLink,
        };

        if (!restSnap?.exists()) {
          diagnosticReason = 'The selected restaurant record could not be found.';
        } else if (
          restData?.isDeleted === true ||
          String(restData?.accountStatus || '').trim().toUpperCase() === 'DELETED'
        ) {
          diagnosticReason = 'This restaurant account is currently deactivated.';
        } else if (!isPlatformAdminEmail && !isOwnerUid && !memberSnap?.exists()) {
          diagnosticReason = hasPendingAuthLink
            ? 'Your staff invitation is active, but your restaurant membership link has not finished syncing. Please sign out, sign back in, and retry.'
            : 'Your staff membership record for this restaurant is missing. Please ask the Restaurant Owner to re-sync your access or sign in with the invited account.';
        } else if (
          !isPlatformAdminEmail &&
          memberRestId &&
          memberRestId !== restaurantId
        ) {
          diagnosticReason =
            'Your account is linked to a different restaurant workspace. Please switch to the correct restaurant and retry.';
        } else if (
          !isPlatformAdminEmail &&
          memberData &&
          (memberData.isActive === false || !isMembershipActiveForAccess(memberData))
        ) {
          diagnosticReason = 'Your user account is currently suspended or inactive for this restaurant.';
        } else if (!isPlatformAdminEmail && entitlement && !entitlement.isEntitled) {
          diagnosticReason =
            'Your restaurant subscription or free trial has expired. Please renew your plan to save issue corrections.';
        } else if (
          targetIssueData?.restaurantId &&
          String(targetIssueData.restaurantId).trim() &&
          String(targetIssueData.restaurantId).trim() !== restaurantId
        ) {
          diagnosticReason =
            'This issue record belongs to a different restaurant ID than the currently active workspace.';
        } else if (diagItemCount > 50) {
          diagnosticReason =
            'This issue record contains more than 50 line items and cannot be updated in a single correction.';
        } else if (!/^[a-zA-Z0-9_-]{1,128}$/.test(correctionId)) {
          diagnosticReason = 'The generated correction reference ID has an invalid format.';
        } else if (
          !isPlatformAdminEmail &&
          !isOwnerUid &&
          memberRole !== 'OWNER' &&
          memberRole !== 'MANAGER' &&
          (diagIssueDateChanged || diagIsSigned)
        ) {
          diagnosticReason =
            'Only an authorized Restaurant Owner or Manager can change the issue date or edit a signed issue record.';
        } else if (
          !isPlatformAdminEmail &&
          !isOwnerUid &&
          memberRole !== 'OWNER' &&
          memberRole !== 'MANAGER' &&
          input.hasIssueStockPermission === false
        ) {
          diagnosticReason =
            'Your role does not include permission to adjust issued stock. Please ask a Restaurant Owner or Manager to save this correction.';
        } else if (
          !isPlatformAdminEmail &&
          !isOwnerUid &&
          memberRole === 'DEPARTMENT_STAFF' &&
          diagDepartmentChanged
        ) {
          diagnosticReason =
            'Department staff cannot move issued items to another department. Please ask a Restaurant Owner or Manager to make this change.';
        } else if (
          !isPlatformAdminEmail &&
          entitlement?.isEntitled &&
          subData?.status &&
          String(subData.status).toUpperCase() === 'TRIALING' &&
          legacySub?.status &&
          String(legacySub.status).toUpperCase() === 'ACTIVE'
        ) {
          diagnosticReason =
            'Your subscription document is out of sync with the restaurant record. Please refresh the page and retry.';
        }
      } catch {
        // Keep default message if diagnostic read fails
      }

      const compactDiag = {
        phase: preparedWritePhase,
        isLeg: isLegacy,
        dateChg: diagIssueDateChanged,
        deptChg: diagDepartmentChanged,
        stkAdj: diagHasStockAdjustment,
        signed: diagIsSigned,
        cnt: diagItemCount,
        reason: diagnosticReason || null,
        owner: diagDetails.isOwnerUid ?? null,
        mRole: diagDetails.memberRole ?? null,
        mStat: diagDetails.memberStatus ?? null,
        mAcct: diagDetails.memberAccountStatus ?? null,
        subEnd: diagDetails.subPeriodEnd ?? null,
        origSnap: diagDetails.targetIssueOrigSnapType ?? null,
        editCnt: diagDetails.targetIssueEditCount ?? null,
        editCntT: diagDetails.targetIssueEditCountType ?? null,
        notesL: diagDetails.targetIssueNotesLen ?? null,
        deptNL: diagDetails.targetIssueDeptNameLen ?? null,
        mgrSig: diagDetails.targetIssueMgrSig ?? null,
        rcvSig: diagDetails.targetIssueRcvSig ?? null,
        crT: diagDetails.targetIssueCreatedAtType ?? null,
        oDate: diagDetails.targetIssueOrigDate ?? null,
        rLen: diagDetails.correctionReasonLen ?? null,
        aLen: diagDetails.actorNameLen ?? null,
        uDeptL: diagDetails.updatedDeptNameLen ?? null,
        uNotesL: diagDetails.updatedNotesLen ?? null,
        liBad: Array.isArray(diagDetails.linkedIssueProblems)
          ? diagDetails.linkedIssueProblems
          : [],
      };
      console.error('[IssueEdit DENIED]', JSON.stringify(compactDiag));
      throw new Error(
        diagnosticReason
          ? `Unable to save this issue correction. ${diagnosticReason}`
          : 'Unable to save this issue correction due to an account access check. Please verify you are signed in as an active Restaurant Owner or Manager for this restaurant, refresh the page, and retry.'
      );
    }
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `restaurants/${restaurantId}/issueCorrections/${correctionId}`
    );
  }
}

export interface EditDepartmentIssuePriceInput {
  sessionId: string;
  isLegacy: boolean;
  legacyIssueId?: string;
  editedPrices: IssuePriceEditLineInput[];
  correctionReason: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole;
  hasManageInventoryPermission: boolean;
  timezone?: string;
  idempotencyKey: string;
  confirmedPriceChange: boolean;
}

export interface EditDepartmentIssuePriceResult {
  idempotentReplay: boolean;
  correction: import('../types').IssueCorrectionRecord;
  plan?: IssuePriceEditPlanResult;
}

/**
 * Atomically edits prices/rates on an already-issued Department record
 * (both modern `issueSessions` and legacy `issues` records) inside a single Firestore transaction:
 * - Strictly price-only: NEVER modifies `items`, `currentStock`, `currentItemRate`, `averageStockRate`, or `lastPurchaseRate`
 * - Strictly NEVER creates any `stockTransactions` entry or duplicate `issues`/`issueSessions` doc
 * - Preserves original baseline rates (`originalSnapshot` on sessions + `originalRate`/`originalValue` on lines & legacy issues)
 * - Updates linked `issues` records in the same transaction so department-wise & item-wise reports update immediately
 * - Writes an immutable `issueCorrections` record (`correctionType: 'PRICE_ONLY'`, `stockAdjusted: false`) and `auditLogs` entry
 */
export async function editDepartmentIssuePriceTransaction(
  restaurantId: string,
  input: EditDepartmentIssuePriceInput
): Promise<EditDepartmentIssuePriceResult> {
  if (!restaurantId) {
    throw new Error('Restaurant ID is required.');
  }
  if (!input.sessionId) {
    throw new Error('Issue session ID is required.');
  }
  if (!input.actorUid || !input.actorName?.trim()) {
    throw new Error('Authenticated user identity is required to edit issued item prices.');
  }
  if (!input.idempotencyKey || input.idempotencyKey.trim().length < 6) {
    throw new Error('Valid idempotency key is required.');
  }
  if (!input.confirmedPriceChange) {
    throw new Error('Please confirm the price change before saving.');
  }

  class IssuePriceEditValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'IssuePriceEditValidationError';
    }
  }

  const timezone = resolveSafeTimeZone(input.timezone);
  const nowIso = new Date().toISOString();
  const isLegacy = Boolean(input.isLegacy || input.sessionId.startsWith('legacy_'));
  const resolvedLegacyId = isLegacy
    ? input.legacyIssueId || input.sessionId.replace(/^legacy_/, '')
    : undefined;

  const correctionId = buildDeterministicIssueCorrectionId(
    input.sessionId,
    input.idempotencyKey.trim()
  );
  const correctionRef = getTenantDoc(restaurantId, 'issueCorrections', correctionId);

  let savedCorrection: import('../types').IssueCorrectionRecord | null = null;
  let wasReplay = false;
  let computedPlan: IssuePriceEditPlanResult | undefined;

  try {
    await runTransaction(db, async (transaction) => {
      // =====================================================================
      // PHASE 1: ALL READS FIRST (NO `items` reads/writes at all!)
      // =====================================================================
      const existingCorrSnap = await transaction.get(correctionRef);
      if (existingCorrSnap.exists()) {
        savedCorrection = {
          ...(existingCorrSnap.data() as import('../types').IssueCorrectionRecord),
          id: existingCorrSnap.id,
        };
        wasReplay = true;
        return;
      }

      let liveSession: import('../types').IssueSession;
      let sessionRef: ReturnType<typeof getTenantDoc> | null = null;
      let legacyIssueRef: ReturnType<typeof getTenantDoc> | null = null;
      let legacyIssueDoc: Issue | null = null;

      if (isLegacy) {
        if (!resolvedLegacyId) {
          throw new IssuePriceEditValidationError('Legacy issue document ID is missing.');
        }
        legacyIssueRef = getTenantDoc(restaurantId, 'issues', resolvedLegacyId);
        const legSnap = await transaction.get(legacyIssueRef);
        if (!legSnap.exists()) {
          throw new IssuePriceEditValidationError('Original issued record was not found.');
        }
        legacyIssueDoc = { ...(legSnap.data() as Issue), id: legSnap.id };
        if (legacyIssueDoc.restaurantId !== restaurantId) {
          throw new IssuePriceEditValidationError(
            'You do not have permission to edit another restaurant’s issue record.'
          );
        }
        const resolvedDate =
          legacyIssueDoc.issueDate && /^\d{4}-\d{2}-\d{2}$/.test(legacyIssueDoc.issueDate)
            ? legacyIssueDoc.issueDate
            : getLocalDateKey(legacyIssueDoc.createdAt, timezone);
        liveSession = {
          id: input.sessionId,
          issueNumber:
            legacyIssueDoc.issueNumber || `LEGACY-${legacyIssueDoc.id.slice(-5).toUpperCase()}`,
          issueDate: resolvedDate,
          issueTime: getLocalTimeString(legacyIssueDoc.createdAt, timezone),
          timezone,
          isBackdated: legacyIssueDoc.isBackdated,
          restaurantId: legacyIssueDoc.restaurantId,
          departmentId: legacyIssueDoc.departmentId,
          departmentName: legacyIssueDoc.departmentName,
          shift: legacyIssueDoc.shift || 'GENERAL',
          issuedByUid: legacyIssueDoc.issuedByUid,
          issuedByName: legacyIssueDoc.issuedByName,
          receivedByUid: null,
          receivedByName: legacyIssueDoc.staffName || 'Staff',
          notes: legacyIssueDoc.notes || '',
          items: [
            {
              itemId: legacyIssueDoc.itemId,
              itemName: legacyIssueDoc.itemName,
              quantity: Number(legacyIssueDoc.quantity) || 0,
              unit: legacyIssueDoc.unit || 'Unit',
              rate: Number(legacyIssueDoc.rate) || 0,
              value: Number(legacyIssueDoc.value) || 0,
              ...(typeof legacyIssueDoc.originalRate === 'number'
                ? { originalRate: legacyIssueDoc.originalRate }
                : {}),
              ...(typeof legacyIssueDoc.originalValue === 'number'
                ? { originalValue: legacyIssueDoc.originalValue }
                : {}),
              issueRecordId: legacyIssueDoc.id,
            },
          ],
          totalItems: 1,
          totalValue: Number(legacyIssueDoc.value) || 0,
          managerSignature: { status: 'PENDING' },
          receiverSignature: { status: 'PENDING' },
          editCount: legacyIssueDoc.editCount || 0,
          isLegacy: true,
          createdAt: legacyIssueDoc.createdAt,
        };
      } else {
        sessionRef = getTenantDoc(restaurantId, 'issueSessions', input.sessionId);
        const sessSnap = await transaction.get(sessionRef);
        if (!sessSnap.exists()) {
          throw new IssuePriceEditValidationError('Issue session not found.');
        }
        liveSession = {
          ...(sessSnap.data() as import('../types').IssueSession),
          id: sessSnap.id,
        };
        if (liveSession.restaurantId !== restaurantId) {
          throw new IssuePriceEditValidationError(
            'You do not have permission to edit another restaurant’s issue record.'
          );
        }
      }

      // Read linked item-level `issues` docs for modern sessions so reports update atomically
      const linkedIssueDocs = new Map<
        string,
        { ref: ReturnType<typeof getTenantDoc>; data: Issue }
      >();
      if (!isLegacy) {
        for (const origItem of liveSession.items || []) {
          if (origItem.issueRecordId) {
            const ref = getTenantDoc(restaurantId, 'issues', origItem.issueRecordId);
            const snap = await transaction.get(ref);
            if (snap.exists()) {
              linkedIssueDocs.set(origItem.issueRecordId, {
                ref,
                data: { ...(snap.data() as Issue), id: snap.id },
              });
            }
          }
        }
      }

      // =====================================================================
      // PHASE 2: STRICT IN-TRANSACTION COMPUTATION & VALIDATION
      // =====================================================================
      const plan = computeIssuePriceEditPlan({
        session: liveSession,
        editedPrices: input.editedPrices,
        correctionReason: input.correctionReason,
        actorRole: input.actorRole,
        hasManageInventoryPermission: input.hasManageInventoryPermission,
      });

      if (!plan.valid) {
        throw new IssuePriceEditValidationError(
          plan.errors[0] || 'Issued price edit validation failed.'
        );
      }

      computedPlan = plan;

      // =====================================================================
      // PHASE 3: ATOMIC PRICE-ONLY WRITES (ZERO stock / ledger writes!)
      // =====================================================================
      const nextEditCount = Number(liveSession.editCount || 0) + 1;

      if (isLegacy && legacyIssueRef && legacyIssueDoc) {
        const updatedLine = plan.updatedItems[0];
        const rowMeta = plan.priceChangeRows[0];
        const legacyUpdate: Record<string, unknown> = {
          rate: updatedLine.rate,
          value: updatedLine.value,
          editCount: nextEditCount,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: input.actorName.trim(),
          lastEditReason: plan.correctionReason,
          updatedAt: nowIso,
        };
        if (typeof legacyIssueDoc.originalRate !== 'number') {
          legacyUpdate.originalRate = rowMeta.originalBaselineRate;
          legacyUpdate.originalValue = rowMeta.originalBaselineValue;
        }
        transaction.update(legacyIssueRef, legacyUpdate);
      } else if (sessionRef) {
        // Update linked item-level `issues` docs so dept/item consumption reports stay 100% live
        for (let idx = 0; idx < plan.updatedItems.length; idx += 1) {
          const updatedLine = plan.updatedItems[idx];
          const rowMeta = plan.priceChangeRows[idx];
          if (
            rowMeta.changed &&
            updatedLine.issueRecordId &&
            linkedIssueDocs.has(updatedLine.issueRecordId)
          ) {
            const linked = linkedIssueDocs.get(updatedLine.issueRecordId)!;
            const linkedUpdate: Record<string, unknown> = {
              rate: updatedLine.rate,
              value: updatedLine.value,
              editCount: Number(linked.data.editCount || 0) + 1,
              lastEditedAt: nowIso,
              lastEditedByUid: input.actorUid,
              lastEditedByName: input.actorName.trim(),
              lastEditReason: plan.correctionReason,
              updatedAt: nowIso,
            };
            if (typeof linked.data.originalRate !== 'number') {
              linkedUpdate.originalRate = rowMeta.originalBaselineRate;
              linkedUpdate.originalValue = rowMeta.originalBaselineValue;
            }
            transaction.update(linked.ref, linkedUpdate);
          }
        }

        const sessionUpdatePayload: Record<string, unknown> = {
          items: plan.updatedItems,
          totalValue: plan.updatedTotalValue,
          editCount: nextEditCount,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: input.actorName.trim(),
          lastEditReason: plan.correctionReason,
          updatedAt: nowIso,
        };

        // Preserve immutable original baseline snapshot on the very first edit (or if non-object)
        if (!liveSession.originalSnapshot || typeof liveSession.originalSnapshot !== 'object') {
          sessionUpdatePayload.originalSnapshot = {
            issueDate: liveSession.issueDate,
            departmentId: liveSession.departmentId,
            departmentName: liveSession.departmentName,
            notes: liveSession.notes || '',
            items: liveSession.items,
            totalValue: plan.previousTotalValue,
            capturedAt: nowIso,
          };
        }

        transaction.update(sessionRef, sessionUpdatePayload);
      }

      const correctionRecord: import('../types').IssueCorrectionRecord = {
        id: correctionId,
        restaurantId,
        issueSessionId: liveSession.id,
        issueNumber: liveSession.issueNumber,
        isLegacyIssue: isLegacy,
        ...(resolvedLegacyId ? { legacyIssueId: resolvedLegacyId } : {}),
        correctionType: 'PRICE_ONLY',
        originalDepartmentId: liveSession.departmentId,
        originalDepartmentName: liveSession.departmentName,
        updatedDepartmentId: liveSession.departmentId,
        updatedDepartmentName: liveSession.departmentName,
        originalIssueDate: liveSession.issueDate,
        updatedIssueDate: liveSession.issueDate,
        originalNotes: liveSession.notes || '',
        updatedNotes: liveSession.notes || '',
        originalItems: liveSession.items,
        updatedItems: plan.updatedItems,
        originalTotalValue: plan.previousTotalValue,
        updatedTotalValue: plan.updatedTotalValue,
        itemDeltas: plan.itemDeltas,
        stockAdjustments: [],
        stockAdjusted: false,
        stockTransactionIds: [],
        hadHistoricalOrSignedWarning: plan.warnings.length > 0,
        warningReasons: plan.warnings,
        correctionReason: plan.correctionReason,
        editedByUid: input.actorUid,
        editedByName: input.actorName.trim(),
        editedByRole: input.actorRole,
        idempotencyKey: input.idempotencyKey.trim(),
        createdAt: nowIso,
      };
      transaction.set(correctionRef, correctionRecord);
      savedCorrection = correctionRecord;

      const changedSummary = plan.priceChangeRows
        .filter((r) => r.changed)
        .map(
          (r) =>
            `${r.itemName}: ${r.previousRate.toFixed(2)} -> ${r.updatedRate.toFixed(2)} /${r.unit} (Qty ${r.quantity}, Value ${r.previousValue.toFixed(2)} -> ${r.updatedValue.toFixed(2)})`
        )
        .join('; ');

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: input.actorUid,
        actorName: input.actorName.trim(),
        actorRole: input.actorRole,
        action: 'ISSUE_PRICE_UPDATED',
        entity: 'IssueCorrection',
        entityId: correctionId,
        details: `Updated issued item prices on Issue #${liveSession.issueNumber} (${liveSession.departmentName}, ${liveSession.issueDate}). No stock quantity or ledger change. Changes: ${changedSummary}. Total: ${plan.previousTotalValue.toFixed(2)} -> ${plan.updatedTotalValue.toFixed(2)}. Reason: ${plan.correctionReason}`,
        restaurantId,
        createdAt: nowIso,
      };
      transaction.set(auditRef, audit);
    });

    if (!savedCorrection) {
      throw new Error('Failed to persist issued price correction.');
    }

    return {
      idempotentReplay: wasReplay,
      correction: savedCorrection,
      plan: computedPlan,
    };
  } catch (err) {
    if (err instanceof IssuePriceEditValidationError) {
      throw err;
    }
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `restaurants/${restaurantId}/issueCorrections/${correctionId}`
    );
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

      const rate = getCurrentItemValuationRate(item);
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
    supplyType?: GstSupplyType;
    roundOffMode?: RoundOffMode;
    manualRoundOff?: number;
    items: {
      itemId: string;
      itemName: string;
      unit: string;
      orderedQty: number;
      estimatedRate: number;
      estimatedAmount?: number;
      hsnSac?: string;
      discountEnabled?: boolean;
      discountType?: DiscountType;
      discountValue?: number;
      gstEnabled?: boolean;
      gstPercent?: number;
      reason?: string;
    }[];
    actorUid: string;
    actorName: string;
  }
): Promise<string> {
  const poRef = doc(getTenantCol(restaurantId, 'purchaseOrders'));
  const now = new Date().toISOString();
  const supplyType = normalizeSupplyType(poData.supplyType);
  const roundOffMode: RoundOffMode = poData.roundOffMode
    ? normalizeRoundOffMode(poData.roundOffMode)
    : 'AUTO';

  const computedLines = [];
  const normalizedPoItems = poData.items.map((i) => {
    const qty = Number(i.orderedQty) || 0;
    const rate = Number(i.estimatedRate) || 0;
    const check = validatePurchaseLineTaxDiscountInput(
      {
        quantity: qty,
        rate,
        discountEnabled: Boolean(i.discountEnabled),
        discountType: normalizeDiscountType(i.discountType),
        discountValue: Number(i.discountValue ?? 0),
        gstEnabled: Boolean(i.gstEnabled),
        gstPercent: Number(i.gstPercent ?? 0),
        hsnSac: sanitizeHsnSac(i.hsnSac),
        supplyType,
      },
      i.itemName
    );
    if (!check.valid) {
      throw new Error(check.errors[0]);
    }

    const calc = computePurchaseLineTaxDiscount({
      quantity: qty,
      rate,
      discountEnabled: Boolean(i.discountEnabled),
      discountType: normalizeDiscountType(i.discountType),
      discountValue: Number(i.discountValue ?? 0),
      gstEnabled: Boolean(i.gstEnabled),
      gstPercent: Number(i.gstPercent ?? 0),
      hsnSac: sanitizeHsnSac(i.hsnSac),
      supplyType,
    });
    computedLines.push(calc);

    return {
      itemId: i.itemId,
      itemName: i.itemName,
      unit: i.unit,
      orderedQty: calc.quantity,
      recommendedQuantity: calc.quantity,
      estimatedRate: calc.rate,
      estimatedAmount: calc.finalAmount,
      hsnSac: calc.hsnSac,
      grossAmount: calc.grossAmount,
      discountEnabled: calc.discountEnabled,
      discountType: calc.discountType,
      discountValue: calc.discountValue,
      discountAmount: calc.discountAmount,
      taxableAmount: calc.taxableAmount,
      gstEnabled: calc.gstEnabled,
      gstPercent: calc.gstPercent,
      supplyType,
      cgstPercent: calc.cgstPercent,
      sgstPercent: calc.sgstPercent,
      igstPercent: calc.igstPercent,
      cgstAmount: calc.cgstAmount,
      sgstAmount: calc.sgstAmount,
      igstAmount: calc.igstAmount,
      gstAmount: calc.gstAmount,
      finalAmount: calc.finalAmount,
      reason: i.reason || 'Store replenishment',
      receivedQty: 0,
      missingQty: calc.quantity,
      previouslyReceivedQty: 0,
      itemStatus: 'MISSING' as const,
    };
  });

  const poTotals = computePurchaseDocumentTotals(computedLines, {
    supplyType,
    roundOffMode,
    manualRoundOff: Number(poData.manualRoundOff ?? 0),
  });
  const totalEstimated = poTotals.finalTotal;

  const po: PurchaseOrder = {
    id: poRef.id,
    poNumber: poData.poNumber || `PO-${Date.now().toString().slice(-6)}`,
    vendorId: poData.vendorId,
    vendorName: poData.vendorName,
    vendorPhone: poData.vendorPhone || '',
    status: 'DRAFT',
    items: normalizedPoItems,
    itemCount: normalizedPoItems.length,
    supplyType,
    totalQuantity: poTotals.totalQuantity,
    grossSubtotal: poTotals.grossSubtotal,
    totalDiscount: poTotals.totalDiscount,
    taxableValue: poTotals.taxableValue,
    cgstTotal: poTotals.cgstTotal,
    sgstTotal: poTotals.sgstTotal,
    igstTotal: poTotals.igstTotal,
    totalGst: poTotals.totalGst,
    roundOffMode: poTotals.roundOffMode,
    roundOff: poTotals.roundOff,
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
      `Created Purchase Order ${po.poNumber} for vendor ${po.vendorName} (${po.items.length} items, estimated total ₹${totalEstimated.toFixed(2)})`
    );
    return poRef.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/purchaseOrders`);
    throw err;
  }
}

/**
 * Updates items (quantities, rates, GST & discount) on a DRAFT Purchase Order.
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
    hsnSac?: string;
    discountEnabled?: boolean;
    discountType?: DiscountType;
    discountValue?: number;
    gstEnabled?: boolean;
    gstPercent?: number;
    reason?: string;
  }[],
  actorUid: string,
  actorName: string,
  options?: {
    supplyType?: GstSupplyType;
    roundOffMode?: RoundOffMode;
    manualRoundOff?: number;
  }
): Promise<void> {
  const poRef = getTenantDoc(restaurantId, 'purchaseOrders', poId);
  const now = new Date().toISOString();
  const supplyType = normalizeSupplyType(options?.supplyType);
  const roundOffMode: RoundOffMode = options?.roundOffMode
    ? normalizeRoundOffMode(options.roundOffMode)
    : 'AUTO';

  const computedLines = [];
  const normalizedItems = items
    .filter((i) => (Number(i.orderedQty) || 0) > 0)
    .map((i) => {
      const qty = Number(i.orderedQty) || 0;
      const rate = Math.max(0, Number(i.estimatedRate) || 0);
      const check = validatePurchaseLineTaxDiscountInput(
        {
          quantity: qty,
          rate,
          discountEnabled: Boolean(i.discountEnabled),
          discountType: normalizeDiscountType(i.discountType),
          discountValue: Number(i.discountValue ?? 0),
          gstEnabled: Boolean(i.gstEnabled),
          gstPercent: Number(i.gstPercent ?? 0),
          hsnSac: sanitizeHsnSac(i.hsnSac),
          supplyType,
        },
        i.itemName
      );
      if (!check.valid) {
        throw new Error(check.errors[0]);
      }

      const calc = computePurchaseLineTaxDiscount({
        quantity: qty,
        rate,
        discountEnabled: Boolean(i.discountEnabled),
        discountType: normalizeDiscountType(i.discountType),
        discountValue: Number(i.discountValue ?? 0),
        gstEnabled: Boolean(i.gstEnabled),
        gstPercent: Number(i.gstPercent ?? 0),
        hsnSac: sanitizeHsnSac(i.hsnSac),
        supplyType,
      });
      computedLines.push(calc);

      return {
        itemId: i.itemId,
        itemName: i.itemName,
        unit: i.unit,
        orderedQty: calc.quantity,
        recommendedQuantity: calc.quantity,
        estimatedRate: calc.rate,
        estimatedAmount: calc.finalAmount,
        hsnSac: calc.hsnSac,
        grossAmount: calc.grossAmount,
        discountEnabled: calc.discountEnabled,
        discountType: calc.discountType,
        discountValue: calc.discountValue,
        discountAmount: calc.discountAmount,
        taxableAmount: calc.taxableAmount,
        gstEnabled: calc.gstEnabled,
        gstPercent: calc.gstPercent,
        supplyType,
        cgstPercent: calc.cgstPercent,
        sgstPercent: calc.sgstPercent,
        igstPercent: calc.igstPercent,
        cgstAmount: calc.cgstAmount,
        sgstAmount: calc.sgstAmount,
        igstAmount: calc.igstAmount,
        gstAmount: calc.gstAmount,
        finalAmount: calc.finalAmount,
        reason: i.reason || 'Store replenishment',
        receivedQty: 0,
        missingQty: calc.quantity,
        previouslyReceivedQty: 0,
        itemStatus: 'MISSING' as const,
      };
    });

  if (normalizedItems.length === 0) {
    throw new Error('Purchase Order must contain at least one item with quantity greater than 0.');
  }

  const poTotals = computePurchaseDocumentTotals(computedLines, {
    supplyType,
    roundOffMode,
    manualRoundOff: Number(options?.manualRoundOff ?? 0),
  });
  const grandTotal = poTotals.finalTotal;

  try {
    await updateDoc(poRef, {
      items: normalizedItems,
      itemCount: normalizedItems.length,
      supplyType,
      totalQuantity: poTotals.totalQuantity,
      grossSubtotal: poTotals.grossSubtotal,
      totalDiscount: poTotals.totalDiscount,
      taxableValue: poTotals.taxableValue,
      cgstTotal: poTotals.cgstTotal,
      sgstTotal: poTotals.sgstTotal,
      igstTotal: poTotals.igstTotal,
      totalGst: poTotals.totalGst,
      roundOffMode: poTotals.roundOffMode,
      roundOff: poTotals.roundOff,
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
      `Updated Purchase Order ${poNumber} (${normalizedItems.length} items, estimated total ₹${grandTotal.toFixed(2)})`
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
  category?: string;
  orderedQty: number;
  newlyReceivedQty: number; // strictly what is arriving now
  actualRate: number;       // vendor invoice rate
  estimatedRate: number;    // original PO estimate
  estimatedAmount: number;
  // Actual Supplier Invoice GST & Discount fields
  hsnSac?: string;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  itemStatus: 'RECEIVED' | 'PARTIALLY_RECEIVED' | 'MISSING';
  // Bill Verification Add / Delete support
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

export interface ReceiveOrderTransactionParams {
  restaurantId: string;
  poId: string;
  billNumber: string;
  billDate: string;
  vendorInvoiceTotal: number;
  supplyType?: GstSupplyType;
  roundOffMode?: RoundOffMode;
  manualRoundOff?: number;
  invoicePricingMode?: ReceiveInvoicePricingMode;
  isOverride: boolean;
  overrideReason?: string;
  invoiceImageUrl?: string;
  invoiceImagePath?: string;
  invoiceFileName?: string;
  invoiceMimeType?: string;
  overallDiscountAmount?: number;
  aiScanUsed?: boolean;
  aiScanConfidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  items: ReceiveOrderLineItem[];
  removedItems?: RemovedVerificationItemSnapshot[];
  billVerificationAuditHistory?: BillVerificationAuditEntry[];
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
    supplyType: rawSupplyType,
    roundOffMode: rawRoundOffMode,
    manualRoundOff,
    invoicePricingMode = 'ACTUAL_SUPPLIER_INVOICE',
    isOverride,
    overrideReason,
    invoiceImageUrl,
    invoiceImagePath,
    invoiceFileName,
    invoiceMimeType,
    overallDiscountAmount,
    aiScanUsed,
    aiScanConfidence,
    items,
    removedItems = [],
    billVerificationAuditHistory = [],
    recordedByUid,
    recordedByName,
    priceHikeThresholdPercent = 2.0,
    receiveSubmissionId,
  } = params;

  try {
    // Check duplicate invoice numbers against recorded bills before transaction
    if (billNumber?.trim()) {
      const prePoSnap = await getDoc(getTenantDoc(restaurantId, 'purchaseOrders', poId));
      if (prePoSnap.exists()) {
        const prePo = prePoSnap.data() as PurchaseOrder;
        if (prePo.vendorId) {
          const existingBillsSnap = await getDocs(
            query(
              getTenantCol(restaurantId, 'purchases'),
              where('vendorId', '==', prePo.vendorId)
            )
          );
          const existingBills = existingBillsSnap.docs.map(
            (d) => ({ ...(d.data() as Purchase), id: d.id })
          );
          const dupCheck = findDuplicatePurchaseBill({
            billNumber,
            vendorId: prePo.vendorId,
            vendorName: prePo.vendorName,
            purchases: existingBills,
          });
          if (dupCheck.isDuplicate) {
            throw new Error(dupCheck.reason);
          }
        }
      }
    }

    return await runTransaction(db, async (transaction) => {
      const now = new Date().toISOString();
      const poRef = getTenantDoc(restaurantId, 'purchaseOrders', poId);
      const poSnap = await transaction.get(poRef);

      if (!poSnap.exists()) {
        throw new Error(`Purchase Order ${poId} not found.`);
      }

      const poData = poSnap.data() as PurchaseOrder;
      const supplyType = normalizeSupplyType(rawSupplyType || poData.supplyType);
      const roundOffMode: RoundOffMode = rawRoundOffMode
        ? normalizeRoundOffMode(rawRoundOffMode)
        : poData.roundOffMode
        ? normalizeRoundOffMode(poData.roundOffMode)
        : 'AUTO';

      const existingReceivingHistory = Array.isArray(poData.receivingHistory)
        ? poData.receivingHistory
        : [];

      if (
        receiveSubmissionId &&
        (poData.lastReceiveSubmissionId === receiveSubmissionId ||
          existingReceivingHistory.some((h) => h.receiveSubmissionId === receiveSubmissionId))
      ) {
        throw new Error(`Delivery receipt for ${poData.poNumber} has already been recorded.`);
      }
      if (poData.status === 'RECEIVED' || poData.status === 'FULFILLED') {
        throw new Error(`Purchase Order ${poData.poNumber} has already been fully received and locked.`);
      }
      if (poData.status === 'CANCELLED') {
        throw new Error(`Purchase Order ${poData.poNumber} was cancelled and cannot be received.`);
      }

      // Read vendor (Phase 1 reads)
      const vendorRef = getTenantDoc(restaurantId, 'vendors', poData.vendorId);
      const vendorSnap = await transaction.get(vendorRef);
      if (!vendorSnap.exists()) {
        throw new Error(`Vendor ${poData.vendorId} not found.`);
      }
      const vendorData = vendorSnap.data() as Vendor;

      // Active bill items exclude any item removed during bill verification and require qty > 0
      const activeReceivedItems = items.filter(
        (i) => !i.removedFromBillVerification && Number(i.newlyReceivedQty) > 0
      );
      if (activeReceivedItems.length === 0) {
        throw new Error(
          'Please specify a received quantity greater than 0 for at least one non-removed item.'
        );
      }

      const existingPoItems = poData.items || [];
      const poItemById = new Map(existingPoItems.map((it) => [it.itemId, it]));

      // Validate and compute each active line using unified GST & discount engine
      const computedByLineIndex = new Map<number, ReturnType<typeof computePurchaseLineTaxDiscount>>();
      const computedByPoItemId = new Map<string, ReturnType<typeof computePurchaseLineTaxDiscount>>();

      activeReceivedItems.forEach((row, idx) => {
        const lineValidation = validatePurchaseLineTaxDiscountInput(
          {
            quantity: row.newlyReceivedQty,
            rate: row.actualRate,
            discountEnabled: Boolean(row.discountEnabled),
            discountType: normalizeDiscountType(row.discountType),
            discountValue: Number(row.discountValue ?? 0),
            gstEnabled: Boolean(row.gstEnabled),
            gstPercent: Number(row.gstPercent ?? 0),
            hsnSac: sanitizeHsnSac(row.hsnSac),
            supplyType,
          },
          row.itemName
        );
        if (!lineValidation.valid) {
          throw new Error(lineValidation.errors[0]);
        }
        const calc = computePurchaseLineTaxDiscount({
          quantity: row.newlyReceivedQty,
          rate: row.actualRate,
          discountEnabled: Boolean(row.discountEnabled),
          discountType: normalizeDiscountType(row.discountType),
          discountValue: Number(row.discountValue ?? 0),
          gstEnabled: Boolean(row.gstEnabled),
          gstPercent: Number(row.gstPercent ?? 0),
          hsnSac: sanitizeHsnSac(row.hsnSac),
          supplyType,
        });
        computedByLineIndex.set(idx, calc);
        if (!row.addedDuringBillVerification && poItemById.has(row.itemId)) {
          computedByPoItemId.set(row.itemId, calc);
        }
      });

      // Read all referenced existing inventory item documents ONCE before any writes
      const existingItemStateMap = new Map<
        string,
        { itemRef: any; itemDoc: Item; runningStock: number; runningRate: number }
      >();

      interface ResolvedActiveLine {
        input: ReceiveOrderLineItem;
        calc: ReturnType<typeof computePurchaseLineTaxDiscount>;
        shouldPostStock: boolean;
        stockTreatment: PurchaseStockTreatment;
        willCreateNewInventoryMaster: boolean;
        effectiveItemId: string;
        newItemRef: any | null;
      }

      const resolvedActiveLines: ResolvedActiveLine[] = [];

      for (let idx = 0; idx < activeReceivedItems.length; idx += 1) {
        const row = activeReceivedItems[idx];
        const poLine = !row.addedDuringBillVerification ? poItemById.get(row.itemId) : undefined;
        const calc = computedByLineIndex.get(idx)!;

        const eligibility = resolveStockPostEligibility({
          itemId: row.itemId,
          newlyReceivedQty: row.newlyReceivedQty,
          removedFromBillVerification: row.removedFromBillVerification,
          isCustomItem: Boolean(row.isCustomItem ?? poLine?.isCustomItem),
          createInventoryMaster: Boolean(row.createInventoryMaster),
          existingStockTreatment: poLine?.stockTreatment,
        });

        if (eligibility.willCreateNewInventoryMaster) {
          const newItemRef = doc(getTenantCol(restaurantId, 'items'));
          resolvedActiveLines.push({
            input: row,
            calc,
            shouldPostStock: true,
            stockTreatment: 'ADD_TO_INVENTORY',
            willCreateNewInventoryMaster: true,
            effectiveItemId: newItemRef.id,
            newItemRef,
          });
          continue;
        }

        if (!eligibility.shouldPostStock) {
          resolvedActiveLines.push({
            input: row,
            calc,
            shouldPostStock: false,
            stockTreatment: 'BILL_RECORD_ONLY',
            willCreateNewInventoryMaster: false,
            effectiveItemId: row.itemId,
            newItemRef: null,
          });
          continue;
        }

        if (!existingItemStateMap.has(row.itemId)) {
          const itemRef = getTenantDoc(restaurantId, 'items', row.itemId);
          const itemSnap = await transaction.get(itemRef);
          if (!itemSnap.exists()) {
            throw new Error(`Item ${row.itemName} (${row.itemId}) not found in database.`);
          }
          const itemDoc = itemSnap.data() as Item;
          const initialStock = getAuthoritativeAvailableStock(itemDoc);
          const initialRate = getAuthoritativeAverageRate(itemDoc);
          existingItemStateMap.set(row.itemId, {
            itemRef,
            itemDoc,
            runningStock: initialStock,
            runningRate: initialRate,
          });
        }

        resolvedActiveLines.push({
          input: row,
          calc,
          shouldPostStock: true,
          stockTreatment: 'ADD_TO_INVENTORY',
          willCreateNewInventoryMaster: false,
          effectiveItemId: row.itemId,
          newItemRef: null,
        });
      }

      // Phase 2: Pure computations & document preparation (all transaction.get calls complete)
      const purchaseRef = doc(getTenantCol(restaurantId, 'purchases'));
      const purchaseId = purchaseRef.id;

      // Update PO items preserving ORIGINAL PO estimated fields untouched and marking any removed PO items
      const poLineUpdates = existingPoItems.map((orig) => {
        const matched = items.find(
          (i) => !i.addedDuringBillVerification && i.itemId === orig.itemId
        );
        const calc = computedByPoItemId.get(orig.itemId);
        return {
          itemId: orig.itemId,
          newlyReceivedQty: matched?.removedFromBillVerification
            ? 0
            : Number(matched?.newlyReceivedQty || 0),
          actualRate: Number(matched?.actualRate ?? orig.actualRate ?? orig.estimatedRate ?? 0),
          removedFromBillVerification: Boolean(matched?.removedFromBillVerification),
          removalReason: matched?.removalReason,
          removedByUid: matched?.removedByUid || recordedByUid,
          removedByName: matched?.removedByName || recordedByName,
          removedAt: matched?.removedAt || now,
          calc,
        };
      });

      const { updatedPoItems, poStatus } = planUpdatedPoItemsAfterVerification({
        existingPoItems,
        lineUpdates: poLineUpdates,
        currentStatus: poData.status,
        purchaseId,
        billNumber,
      });

      // Compute full document-level invoice totals & PO reconciliation from active lines only
      const invoiceTotals = computePurchaseDocumentTotals(
        resolvedActiveLines.map((s) => s.calc),
        {
          supplyType,
          roundOffMode,
          manualRoundOff: Number(manualRoundOff ?? 0),
        }
      );
      const calculatedInvoiceTotal = invoiceTotals.finalTotal;
      const poEstimatedTotal = roundCurrency(
        Number(poData.estimatedTotal ?? poData.totalEstimatedAmount ?? 0)
      );
      const reconciliation = computePoVsInvoiceReconciliation({
        poEstimatedTotal,
        invoiceTotals,
        enteredVendorInvoiceTotal: vendorInvoiceTotal,
      });

      let stockPurchaseSubtotal = 0;
      let nonStockPurchaseSubtotal = 0;
      let customItemsCount = 0;
      let addedVerificationItemsCount = 0;
      const purchaseItemRows: PurchaseItemRow[] = [];
      const newExtraBilledItems: PurchaseOrderExtraBilledItem[] = [];
      const priceHikesDetected: { name: string; oldRate: number; newRate: number; pct: number }[] = [];
      const newInventoryItemsToWrite: { ref: any; doc: Item }[] = [];
      const stockTransactionsToWrite: { ref: any; doc: StockTransaction }[] = [];

      for (const resolved of resolvedActiveLines) {
        const {
          input,
          calc,
          shouldPostStock,
          willCreateNewInventoryMaster,
          effectiveItemId,
          newItemRef,
        } = resolved;
        const poLine = !input.addedDuringBillVerification
          ? poItemById.get(input.itemId)
          : undefined;
        const isAddedDuringVerification = Boolean(input.addedDuringBillVerification);
        const isCustomItem = Boolean(input.isCustomItem ?? poLine?.isCustomItem);

        if (isAddedDuringVerification) {
          addedVerificationItemsCount += 1;
        }
        if (isCustomItem) {
          customItemsCount += 1;
        }

        const effectiveUnitCost = calc.effectiveUnitCost;

        if (!shouldPostStock) {
          // Bill Record Only (no stock posted, no inventory master created)
          nonStockPurchaseSubtotal = roundCurrency(nonStockPurchaseSubtotal + calc.finalAmount);
          purchaseItemRows.push({
            itemId: effectiveItemId,
            itemName: input.itemName,
            category: poLine?.category || input.category || 'Custom / Non-Stock',
            unit: input.unit,
            quantity: calc.quantity,
            rate: calc.rate,
            purchaseRate: calc.rate,
            taxPercent: calc.gstPercent,
            taxAmount: calc.gstAmount,
            total: calc.finalAmount,
            amount: calc.finalAmount,
            hsnSac: calc.hsnSac,
            grossAmount: calc.grossAmount,
            discountEnabled: calc.discountEnabled,
            discountType: calc.discountType,
            discountValue: calc.discountValue,
            discountAmount: calc.discountAmount,
            taxableAmount: calc.taxableAmount,
            gstEnabled: calc.gstEnabled,
            gstPercent: calc.gstPercent,
            supplyType,
            cgstPercent: calc.cgstPercent,
            sgstPercent: calc.sgstPercent,
            igstPercent: calc.igstPercent,
            cgstAmount: calc.cgstAmount,
            sgstAmount: calc.sgstAmount,
            igstAmount: calc.igstAmount,
            gstAmount: calc.gstAmount,
            finalAmount: calc.finalAmount,
            effectiveUnitCost,
            poOrderedQty: isAddedDuringVerification ? 0 : (poLine?.orderedQty ?? input.orderedQty),
            poEstimatedRate: isAddedDuringVerification ? 0 : (poLine?.estimatedRate ?? input.estimatedRate),
            poEstimatedAmount: isAddedDuringVerification ? 0 : (poLine?.estimatedAmount ?? input.estimatedAmount),
            poDiscountAmount: isAddedDuringVerification ? 0 : (poLine?.discountAmount ?? 0),
            poGstPercent: isAddedDuringVerification ? 0 : (poLine?.gstPercent ?? 0),
            poGstAmount: isAddedDuringVerification ? 0 : (poLine?.gstAmount ?? 0),
            stockTreatment: 'BILL_RECORD_ONLY',
            isCustomItem: true,
            ...(isAddedDuringVerification
              ? {
                  addedDuringBillVerification: true,
                  addedReason: input.addedReason || 'Added during supplier bill verification',
                  addedByUid: input.addedByUid || recordedByUid,
                  addedByName: input.addedByName || recordedByName,
                  addedAt: input.addedAt || now,
                  createdInventoryMasterOnConfirm: false,
                }
              : {}),
            previousRate: input.estimatedRate,
            priceHikeAbsolute: 0,
            priceHikePercent: 0,
            isPriceHike: false,
            currentStock: 0,
            targetStockDays: 0,
            isAboveTarget: false,
          });
        } else if (willCreateNewInventoryMaster && newItemRef) {
          // Confirmed new custom inventory item: create master doc + initial stock + ledger entry
          stockPurchaseSubtotal = roundCurrency(stockPurchaseSubtotal + calc.finalAmount);

          const newItemDoc: Item = {
            id: effectiveItemId,
            name: input.itemName.trim(),
            category: input.category?.trim() || 'General',
            unit: input.unit.trim() || 'Unit',
            primaryVendorId: poData.vendorId,
            primaryVendorName: poData.vendorName,
            currentStock: Number(calc.quantity.toFixed(2)),
            minimumStock: 0,
            maximumStock: Math.max(100, Math.ceil(calc.quantity * 3)),
            targetStockDays: 7,
            currentItemRate: effectiveUnitCost,
            lastPurchaseRate: effectiveUnitCost,
            averageStockRate: effectiveUnitCost,
            taxPercent: calc.gstPercent,
            reorderLevel: 0,
            status: 'active',
            restaurantId,
            updatedAt: now,
          };
          newInventoryItemsToWrite.push({ ref: newItemRef, doc: newItemDoc });

          const stockTxRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
          stockTransactionsToWrite.push({
            ref: stockTxRef,
            doc: {
              id: stockTxRef.id,
              itemId: effectiveItemId,
              itemName: newItemDoc.name,
              unit: newItemDoc.unit,
              type: 'PURCHASE_RECEIVE',
              quantity: calc.quantity,
              previousStock: 0,
              newStock: newItemDoc.currentStock,
              rate: effectiveUnitCost,
              value: calc.finalAmount,
              referenceId: purchaseId,
              reason: `PO ${poData.poNumber} Receive (New Item Added & Confirmed on Bill #${billNumber})`,
              restaurantId,
              createdAt: now,
              actorUid: recordedByUid,
              actorName: recordedByName,
            },
          });

          purchaseItemRows.push({
            itemId: effectiveItemId,
            itemName: newItemDoc.name,
            category: newItemDoc.category,
            unit: newItemDoc.unit,
            quantity: calc.quantity,
            rate: calc.rate,
            purchaseRate: calc.rate,
            taxPercent: calc.gstPercent,
            taxAmount: calc.gstAmount,
            total: calc.finalAmount,
            amount: calc.finalAmount,
            hsnSac: calc.hsnSac,
            grossAmount: calc.grossAmount,
            discountEnabled: calc.discountEnabled,
            discountType: calc.discountType,
            discountValue: calc.discountValue,
            discountAmount: calc.discountAmount,
            taxableAmount: calc.taxableAmount,
            gstEnabled: calc.gstEnabled,
            gstPercent: calc.gstPercent,
            supplyType,
            cgstPercent: calc.cgstPercent,
            sgstPercent: calc.sgstPercent,
            igstPercent: calc.igstPercent,
            cgstAmount: calc.cgstAmount,
            sgstAmount: calc.sgstAmount,
            igstAmount: calc.igstAmount,
            gstAmount: calc.gstAmount,
            finalAmount: calc.finalAmount,
            effectiveUnitCost,
            poOrderedQty: 0,
            poEstimatedRate: 0,
            poEstimatedAmount: 0,
            poDiscountAmount: 0,
            poGstPercent: 0,
            poGstAmount: 0,
            stockTreatment: 'ADD_TO_INVENTORY',
            isCustomItem: true,
            addedDuringBillVerification: true,
            addedReason: input.addedReason || 'Added during supplier bill verification',
            addedByUid: input.addedByUid || recordedByUid,
            addedByName: input.addedByName || recordedByName,
            addedAt: input.addedAt || now,
            createdInventoryMasterOnConfirm: true,
            previousRate: effectiveUnitCost,
            priceHikeAbsolute: 0,
            priceHikePercent: 0,
            isPriceHike: false,
            currentStock: 0,
            targetStockDays: 7,
            isAboveTarget: false,
          });
        } else {
          // Existing inventory item
          const itemState = existingItemStateMap.get(effectiveItemId)!;
          const itemDoc = itemState.itemDoc;
          stockPurchaseSubtotal = roundCurrency(stockPurchaseSubtotal + calc.finalAmount);

          const prevRate =
            itemDoc.lastPurchaseRate || itemDoc.averageStockRate || input.estimatedRate;
          const hikeAbs = Math.max(0, effectiveUnitCost - prevRate);
          const hikePct = prevRate > 0 ? (hikeAbs / prevRate) * 100 : 0;
          const isHike = !isAddedDuringVerification && hikePct >= priceHikeThresholdPercent;

          const currentStock = itemState.runningStock;
          const currentRate = itemState.runningRate || effectiveUnitCost;
          const newAverageStockRate = calculateWeightedAverageCost(
            currentStock,
            currentRate,
            calc.quantity,
            effectiveUnitCost
          );
          const newStock = Number((currentStock + calc.quantity).toFixed(2));

          // Update running state so even multiple rows referencing the same itemId accumulate cleanly
          itemState.runningStock = newStock;
          itemState.runningRate = newAverageStockRate;

          const stockTxRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
          stockTransactionsToWrite.push({
            ref: stockTxRef,
            doc: {
              id: stockTxRef.id,
              itemId: effectiveItemId,
              itemName: input.itemName,
              unit: input.unit || itemDoc.unit,
              type: 'PURCHASE_RECEIVE',
              quantity: calc.quantity,
              previousStock: currentStock,
              newStock,
              rate: effectiveUnitCost,
              value: calc.finalAmount,
              referenceId: purchaseId,
              reason: isAddedDuringVerification
                ? `PO ${poData.poNumber} Receive (Added During Bill Verification #${billNumber})`
                : `PO ${poData.poNumber} Receive (Bill #${billNumber})`,
              restaurantId,
              createdAt: now,
              actorUid: recordedByUid,
              actorName: recordedByName,
            },
          });

          purchaseItemRows.push({
            itemId: effectiveItemId,
            itemName: input.itemName,
            category: itemDoc.category || 'General',
            unit: input.unit,
            quantity: calc.quantity,
            rate: calc.rate,
            purchaseRate: calc.rate,
            taxPercent: calc.gstPercent,
            taxAmount: calc.gstAmount,
            total: calc.finalAmount,
            amount: calc.finalAmount,
            hsnSac: calc.hsnSac,
            grossAmount: calc.grossAmount,
            discountEnabled: calc.discountEnabled,
            discountType: calc.discountType,
            discountValue: calc.discountValue,
            discountAmount: calc.discountAmount,
            taxableAmount: calc.taxableAmount,
            gstEnabled: calc.gstEnabled,
            gstPercent: calc.gstPercent,
            supplyType,
            cgstPercent: calc.cgstPercent,
            sgstPercent: calc.sgstPercent,
            igstPercent: calc.igstPercent,
            cgstAmount: calc.cgstAmount,
            sgstAmount: calc.sgstAmount,
            igstAmount: calc.igstAmount,
            gstAmount: calc.gstAmount,
            finalAmount: calc.finalAmount,
            effectiveUnitCost,
            poOrderedQty: isAddedDuringVerification ? 0 : (poLine?.orderedQty ?? input.orderedQty),
            poEstimatedRate: isAddedDuringVerification ? 0 : (poLine?.estimatedRate ?? input.estimatedRate),
            poEstimatedAmount: isAddedDuringVerification ? 0 : (poLine?.estimatedAmount ?? input.estimatedAmount),
            poDiscountAmount: isAddedDuringVerification ? 0 : (poLine?.discountAmount ?? 0),
            poGstPercent: isAddedDuringVerification ? 0 : (poLine?.gstPercent ?? 0),
            poGstAmount: isAddedDuringVerification ? 0 : (poLine?.gstAmount ?? 0),
            stockTreatment: 'ADD_TO_INVENTORY',
            ...(isAddedDuringVerification
              ? {
                  addedDuringBillVerification: true,
                  addedReason: input.addedReason || 'Added during supplier bill verification',
                  addedByUid: input.addedByUid || recordedByUid,
                  addedByName: input.addedByName || recordedByName,
                  addedAt: input.addedAt || now,
                  createdInventoryMasterOnConfirm: false,
                }
              : {}),
            previousRate: prevRate,
            priceHikeAbsolute: Number(hikeAbs.toFixed(2)),
            priceHikePercent: Number(hikePct.toFixed(2)),
            isPriceHike: isHike,
            currentStock,
            targetStockDays: itemDoc.targetStockDays || 15,
            isAboveTarget: newStock > (itemDoc.maximumStock || 9999),
          });

          if (!isAddedDuringVerification) {
            const baselineRate = itemDoc.lastPurchaseRate || input.estimatedRate;
            if (baselineRate > 0 && effectiveUnitCost > baselineRate) {
              const hikePctCheck = ((effectiveUnitCost - baselineRate) / baselineRate) * 100;
              if (hikePctCheck >= priceHikeThresholdPercent) {
                priceHikesDetected.push({
                  name: input.itemName,
                  oldRate: baselineRate,
                  newRate: effectiveUnitCost,
                  pct: Number(hikePctCheck.toFixed(2)),
                });
              }
            }
          }
        }

        if (isAddedDuringVerification) {
          newExtraBilledItems.push({
            itemId: effectiveItemId,
            itemName: input.itemName.trim(),
            unit: input.unit.trim() || 'Unit',
            quantity: calc.quantity,
            actualRate: calc.rate,
            hsnSac: calc.hsnSac,
            discountEnabled: calc.discountEnabled,
            discountType: calc.discountType,
            discountValue: calc.discountValue,
            discountAmount: calc.discountAmount,
            taxableAmount: calc.taxableAmount,
            gstEnabled: calc.gstEnabled,
            gstPercent: calc.gstPercent,
            cgstAmount: calc.cgstAmount,
            sgstAmount: calc.sgstAmount,
            igstAmount: calc.igstAmount,
            gstAmount: calc.gstAmount,
            finalAmount: calc.finalAmount,
            stockTreatment: resolved.stockTreatment,
            isCustomItem,
            ...(willCreateNewInventoryMaster ? { createdInventoryMasterOnConfirm: true } : {}),
            addedDuringBillVerification: true,
            addedReason: input.addedReason || 'Added during supplier bill verification',
            addedByUid: input.addedByUid || recordedByUid,
            addedByName: input.addedByName || recordedByName,
            addedAt: input.addedAt || now,
            purchaseId,
            billNumber,
          });
        }
      }

      // Build consolidated removed verification items snapshot for this bill
      const removedSnapshotsFromLines: RemovedVerificationItemSnapshot[] = items
        .filter((i) => i.removedFromBillVerification && !i.addedDuringBillVerification)
        .map((i) => ({
          itemId: i.itemId,
          itemName: i.itemName,
          unit: i.unit,
          orderedQty: Number(i.orderedQty) || 0,
          estimatedRate: Number(i.estimatedRate) || 0,
          estimatedAmount: Number(i.estimatedAmount) || 0,
          removalReason: i.removalReason || 'Removed from supplier bill verification',
          removedByUid: i.removedByUid || recordedByUid,
          removedByName: i.removedByName || recordedByName,
          removedAt: i.removedAt || now,
          wasAddedDuringVerification: false,
        }));

      const removedByKey = new Map<string, RemovedVerificationItemSnapshot>();
      [...removedSnapshotsFromLines, ...removedItems].forEach((snap) => {
        const k = `${snap.itemId}_${snap.wasAddedDuringVerification ? 'added' : 'po'}`;
        if (!removedByKey.has(k)) removedByKey.set(k, snap);
      });
      const consolidatedRemovedItems = Array.from(removedByKey.values());
      const removedVerificationItemsCount = consolidatedRemovedItems.length;

      const combinedAuditHistory: BillVerificationAuditEntry[] = [
        ...(Array.isArray(poData.billVerificationAuditHistory)
          ? poData.billVerificationAuditHistory
          : []),
        ...billVerificationAuditHistory,
      ];

      // Phase 3: Execute all Firestore writes atomically
      for (const newItem of newInventoryItemsToWrite) {
        transaction.set(newItem.ref, newItem.doc);
      }

      for (const [itemId, itemState] of existingItemStateMap.entries()) {
        // Compute final effectiveUnitCost for lastPurchaseRate from last resolved line for this itemId
        const matchingLines = resolvedActiveLines.filter(
          (l) => !l.willCreateNewInventoryMaster && l.shouldPostStock && l.effectiveItemId === itemId
        );
        const lastEffCost =
          matchingLines[matchingLines.length - 1]?.calc.effectiveUnitCost ??
          itemState.itemDoc.lastPurchaseRate;
        transaction.update(itemState.itemRef, {
          currentStock: itemState.runningStock,
          averageStockRate: itemState.runningRate,
          lastPurchaseRate: lastEffCost,
          updatedAt: now,
        });
      }

      for (const tx of stockTransactionsToWrite) {
        transaction.set(tx.ref, tx.doc);
      }

      // Total difference check against printed vendor bill total
      const totalDifference = reconciliation.vendorTotalVsComputedDifferenceAbs;

      // Update Vendor Due & Total Purchases
      const currentVendorPurchases = vendorData.totalPurchases || 0;
      const currentVendorDue = vendorData.currentDue || 0;
      transaction.update(vendorRef, {
        totalPurchases: roundCurrency(currentVendorPurchases + calculatedInvoiceTotal),
        currentDue: roundCurrency(currentVendorDue + calculatedInvoiceTotal),
        updatedAt: now,
      });

      const receivingBatchNumber = existingReceivingHistory.length + 1;
      const billStatus: import('../types').PurchaseBillStatus =
        poStatus === 'RECEIVED' ? 'LOCKED' : 'PARTIALLY_RECEIVED';

      // Create Automatically Locked Purchase Record with complete GST, Discount, Reconciliation & Verification Audit
      const purchaseRecord: Purchase = {
        id: purchaseId,
        billNumber,
        billDate,
        vendorId: poData.vendorId,
        vendorName: poData.vendorName,
        totalAmount: calculatedInvoiceTotal,
        subtotalAmount: invoiceTotals.taxableValue,
        originalTotalAmount: calculatedInvoiceTotal,
        supplyType,
        totalQuantity: invoiceTotals.totalQuantity,
        grossSubtotal: invoiceTotals.grossSubtotal,
        totalDiscount: invoiceTotals.totalDiscount,
        taxableValue: invoiceTotals.taxableValue,
        cgstTotal: invoiceTotals.cgstTotal,
        sgstTotal: invoiceTotals.sgstTotal,
        igstTotal: invoiceTotals.igstTotal,
        totalGst: invoiceTotals.totalGst,
        taxAmount: invoiceTotals.totalGst,
        roundOffMode: invoiceTotals.roundOffMode,
        roundOff: invoiceTotals.roundOff,
        netAmount: calculatedInvoiceTotal,
        invoicePricingMode,
        poEstimatedTotal,
        vendorEnteredInvoiceTotal: roundCurrency(vendorInvoiceTotal),
        poVsActualDifference: reconciliation.poVsActualDifference,
        paidAmount: 0,
        remainingAmount: calculatedInvoiceTotal,
        paymentStatus: 'UNPAID',
        source: 'PURCHASE_ORDER',
        stockPurchaseSubtotal,
        nonStockPurchaseSubtotal,
        customItemsCount,
        addedVerificationItemsCount,
        removedVerificationItemsCount,
        ...(consolidatedRemovedItems.length > 0
          ? { removedVerificationItems: consolidatedRemovedItems }
          : {}),
        ...(combinedAuditHistory.length > 0
          ? { billVerificationAuditHistory: combinedAuditHistory }
          : {}),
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
        receivingBatchNumber,
        isLocked: true,
        billStatus,
        lockedAt: now,
        lockedByUid: recordedByUid,
        lockedByName: recordedByName,
        lockedReason:
          poStatus === 'RECEIVED'
            ? `Automatically locked upon full receipt of PO #${poData.poNumber}`
            : `Confirmed partial receipt #${receivingBatchNumber} of PO #${poData.poNumber} protected from direct edits`,
        invoiceImageUrl: invoiceImageUrl || '',
        invoiceImagePath: invoiceImagePath || '',
        ...(invoiceFileName ? { invoiceFileName } : {}),
        ...(invoiceMimeType ? { invoiceMimeType } : {}),
        ...(overallDiscountAmount && overallDiscountAmount > 0 ? { overallDiscountAmount } : {}),
        ...(aiScanUsed ? { aiScanUsed: true } : {}),
        ...(aiScanConfidence ? { aiScanConfidence } : {}),
        recordedByUid,
        recordedByName,
        restaurantId,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(purchaseRef, purchaseRecord);

      // Append protected receiving history entry on PO
      const receivingHistoryEntry: import('../types').PurchaseOrderReceivingEntry = {
        id: `rcv_${receivingBatchNumber}_${purchaseId.slice(0, 8)}`,
        purchaseId,
        billNumber,
        billDate,
        receivedAt: now,
        receivedByUid: recordedByUid,
        receivedByName: recordedByName,
        itemsReceivedCount: purchaseItemRows.length,
        ...(addedVerificationItemsCount > 0 ? { addedVerificationItemsCount } : {}),
        ...(removedVerificationItemsCount > 0 ? { removedVerificationItemsCount } : {}),
        receivedAmount: calculatedInvoiceTotal,
        vendorInvoiceTotal,
        supplyType,
        invoicePricingMode,
        grossSubtotal: invoiceTotals.grossSubtotal,
        totalDiscount: invoiceTotals.totalDiscount,
        taxableValue: invoiceTotals.taxableValue,
        cgstTotal: invoiceTotals.cgstTotal,
        sgstTotal: invoiceTotals.sgstTotal,
        igstTotal: invoiceTotals.igstTotal,
        totalGst: invoiceTotals.totalGst,
        roundOff: invoiceTotals.roundOff,
        poEstimatedTotal,
        poVsActualDifference: reconciliation.poVsActualDifference,
        poStatusAfter: poStatus,
        ...(receiveSubmissionId ? { receiveSubmissionId } : {}),
      };

      const existingExtraBilledItems = Array.isArray(poData.extraBilledItems)
        ? poData.extraBilledItems
        : [];
      const mergedExtraBilledItems = [...existingExtraBilledItems, ...newExtraBilledItems];

      const poUpdates: Partial<PurchaseOrder> & Record<string, any> = {
        status: poStatus,
        items: updatedPoItems,
        ...(mergedExtraBilledItems.length > 0 ? { extraBilledItems: mergedExtraBilledItems } : {}),
        ...(combinedAuditHistory.length > 0
          ? { billVerificationAuditHistory: combinedAuditHistory }
          : {}),
        purchaseId,
        invoiceId: billNumber,
        billNumber,
        receivedAt: now,
        receivedByUid: recordedByUid,
        receivedByName: recordedByName,
        actualReceivedTotal: roundCurrency((poData.actualReceivedTotal || 0) + calculatedInvoiceTotal),
        invoiceTotal: vendorInvoiceTotal,
        calculatedInvoiceTotal,
        totalDifference,
        receivingHistory: [...existingReceivingHistory, receivingHistoryEntry],
        ...(receiveSubmissionId ? { lastReceiveSubmissionId: receiveSubmissionId } : {}),
        ...(poStatus === 'RECEIVED'
          ? {
              lockedAt: now,
              lockedByUid: recordedByUid,
              lockedByName: recordedByName,
            }
          : {}),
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
        action:
          poStatus === 'RECEIVED'
            ? 'PURCHASE_ORDER_RECEIVED_AND_LOCKED'
            : 'PURCHASE_ORDER_PARTIALLY_RECEIVED',
        entity: 'PurchaseOrder',
        entityId: poData.id,
        details: `Received inward delivery for ${poData.poNumber} (Bill #${billNumber}, ₹${calculatedInvoiceTotal.toFixed(
          2
        )}). PO Status: ${poStatus}. Bill Status: ${billStatus} (Locked). Added Items: ${addedVerificationItemsCount}, Removed Items: ${removedVerificationItemsCount}.`,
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

      if (addedVerificationItemsCount > 0) {
        const auditAddRef = doc(getTenantCol(restaurantId, 'auditLogs'));
        transaction.set(auditAddRef, {
          id: auditAddRef.id,
          actorUid: recordedByUid,
          actorName: recordedByName,
          action: 'BILL_VERIFICATION_ITEMS_ADDED',
          entity: 'Purchase',
          entityId: purchaseId,
          details: `Added ${addedVerificationItemsCount} item(s) during Bill #${billNumber} verification for ${poData.poNumber}: ${newExtraBilledItems
            .map(
              (x) =>
                `${x.itemName} (${x.quantity} ${x.unit}${
                  x.createdInventoryMasterOnConfirm
                    ? ' · New Inventory Master'
                    : x.stockTreatment === 'BILL_RECORD_ONLY'
                    ? ' · Bill Only'
                    : ''
                })`
            )
            .join(', ')}`,
          restaurantId,
          createdAt: now,
        });
      }

      if (removedVerificationItemsCount > 0) {
        const auditRemRef = doc(getTenantCol(restaurantId, 'auditLogs'));
        transaction.set(auditRemRef, {
          id: auditRemRef.id,
          actorUid: recordedByUid,
          actorName: recordedByName,
          action: 'BILL_VERIFICATION_ITEMS_REMOVED',
          entity: 'PurchaseOrder',
          entityId: poData.id,
          details: `Removed ${removedVerificationItemsCount} item(s) from Bill #${billNumber} verification (original PO items preserved): ${consolidatedRemovedItems
            .map((r) => `${r.itemName} [${r.removalReason}]`)
            .join(', ')}`,
          restaurantId,
          createdAt: now,
        });
      }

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

// ============================================================================
// AUTHORIZED DIRECT-ACTIVE TEAM MEMBERS, ACCOUNT LOOKUP & MULTI-RESTAURANT SYNC
// ============================================================================

export async function upsertAccountDirectoryEntries(params: {
  uid: string;
  displayName?: string | null;
  email?: string | null;
  phone?: string | null;
  restaurantCount?: number;
}): Promise<void> {
  if (!params.uid) return;
  const now = new Date().toISOString();
  const count = Math.max(0, Number(params.restaurantCount || 0));
  const belongs = count > 0;
  const safeName = (params.displayName || 'STOQO User').trim().slice(0, 80);

  const lookupIds: string[] = [buildUidLookupId(params.uid)];
  const normEmail = normalizeEmailAddress(params.email);
  if (normEmail) {
    lookupIds.push(await buildEmailLookupId(normEmail));
  }
  const phoneRes = params.phone ? normalizePhoneE164Loose(params.phone) : null;
  if (phoneRes?.valid && phoneRes.e164) {
    lookupIds.push(await buildPhoneLookupId(phoneRes.e164));
  }

  for (const lookupId of lookupIds) {
    try {
      const entryRef = doc(db, 'accountDirectory', lookupId);
      const entry: AccountDirectoryEntry = {
        lookupId,
        uid: params.uid,
        displayName: safeName,
        hasAccount: true,
        belongsToAnyRestaurant: belongs,
        restaurantCount: count,
        updatedAt: now,
      };
      await setDoc(entryRef, entry, { merge: true });
    } catch (err) {
      // Non-fatal: directory entry sync may fail for restricted/non-self writes
      console.warn(`[upsertAccountDirectoryEntries] Skipped ${lookupId}:`, err);
    }
  }
}

async function syncMemberAccountLinks(params: {
  restaurantId: string;
  authorizationId: string;
  email?: string | null;
  phone?: string | null;
  targetUid?: string | null;
  role: UserRole;
  status: 'ACTIVE' | 'INVITED' | 'INACTIVE' | 'SUSPENDED';
  accountStatus: 'ACTIVE' | 'SUSPENDED';
  deleteLink?: boolean;
}): Promise<void> {
  const now = new Date().toISOString();
  const normEmail = normalizeEmailAddress(params.email);
  const phoneRes = params.phone ? normalizePhoneE164Loose(params.phone) : null;
  const normPhone = phoneRes?.valid ? phoneRes.e164 : '';
  const targetUid = params.targetUid ? params.targetUid.trim() : '';

  const lookupTargets: string[] = [];
  if (normEmail) lookupTargets.push(await buildEmailLookupId(normEmail));
  if (normPhone) lookupTargets.push(await buildPhoneLookupId(normPhone));
  if (targetUid) lookupTargets.push(buildUidLookupId(targetUid));

  for (const lookupId of lookupTargets) {
    try {
      const linkRef = doc(db, 'accountLinks', lookupId, 'restaurants', params.restaurantId);
      if (params.deleteLink) {
        await deleteDoc(linkRef);
      } else {
        await setDoc(
          linkRef,
          {
            lookupId,
            restaurantId: params.restaurantId,
            authorizationId: params.authorizationId,
            email: normEmail,
            phone: normPhone,
            targetUid: targetUid || null,
            role: params.role,
            status: params.status,
            accountStatus: params.accountStatus,
            updatedAt: now,
          },
          { merge: true }
        );
      }
    } catch (err) {
      console.warn(`[syncMemberAccountLinks] Warning for ${lookupId}:`, err);
    }
  }
}

export type MemberLookupCase =
  | 'ALREADY_IN_RESTAURANT'
  | 'EXISTS_OTHER_RESTAURANT'
  | 'EXISTS_UNASSIGNED'
  | 'NEW_USER';

export interface MemberLookupResult {
  success: boolean;
  lookupCase?: MemberLookupCase;
  message?: string;
  error?: string;
  identifierKind?: MemberIdentifierKind;
  normalizedIdentifier?: string;
  resolvedUid?: string | null;
  resolvedDisplayName?: string | null;
  existingMembershipStatus?: 'ACTIVE' | 'INVITED' | 'SUSPENDED' | null;
}

export async function lookupTeamMemberCandidate(
  restaurantId: string,
  params: {
    mode: MemberIdentifierKind;
    identifier: string;
    countryCode?: CountryDialOption['code'];
  }
): Promise<MemberLookupResult> {
  if (!restaurantId) {
    return { success: false, error: 'Restaurant ID is required.' };
  }

  const parsed = await parseAndBuildIdentifierLookup({
    mode: params.mode,
    value: params.identifier,
    countryCode: params.countryCode,
  });

  if (parsed.error || !parsed.lookupId) {
    return { success: false, error: parsed.error || 'Invalid identifier.' };
  }

  try {
    // 1. Check accountDirectory first (single-doc get; never lists or exposes other restaurant names/data)
    let directoryMatch: AccountDirectoryEntry | null = null;
    try {
      const dirSnap = await getDoc(doc(db, 'accountDirectory', parsed.lookupId));
      if (dirSnap.exists()) {
        directoryMatch = dirSnap.data() as AccountDirectoryEntry;
      }
    } catch (dirErr) {
      console.warn('[lookupTeamMemberCandidate] Directory lookup skipped:', dirErr);
    }

    const matchedUid = directoryMatch?.uid || parsed.targetUid || null;

    // 2. Check current restaurant's users, authorizations, and invitations (Case A)
    const [usersSnap, authsSnap, invsSnap] = await Promise.all([
      getDocs(collection(db, 'restaurants', restaurantId, 'users')),
      getDocs(collection(db, 'restaurants', restaurantId, 'authorizations')),
      getDocs(collection(db, 'restaurants', restaurantId, 'invitations')),
    ]);

    const matchesIdentifier = (candidate: {
      uid?: string | null;
      attachedUid?: string | null;
      targetUid?: string | null;
      email?: string | null;
      phone?: string | null;
    }): boolean => {
      if (parsed.email && normalizeEmailAddress(candidate.email) === parsed.email) {
        return true;
      }
      if (parsed.phone) {
        const candPhone = candidate.phone ? normalizePhoneE164Loose(candidate.phone) : null;
        if (candPhone?.valid && candPhone.e164 === parsed.phone) return true;
      }
      if (matchedUid) {
        if (
          candidate.uid === matchedUid ||
          candidate.attachedUid === matchedUid ||
          candidate.targetUid === matchedUid
        ) {
          return true;
        }
      }
      return false;
    };

    const existingUser = usersSnap.docs.find((d) => {
      const data = d.data() as RestaurantUser;
      return matchesIdentifier({ ...data, uid: data.uid || d.id });
    });

    const existingAuth = authsSnap.docs.find((d) => {
      const data = d.data() as StaffAuthorization;
      return matchesIdentifier(data);
    });

    const existingInv = invsSnap.docs.find((d) => {
      const data = d.data() as StaffInvitation;
      return (data.status === 'PENDING' || data.status === 'ACCEPTED') && matchesIdentifier(data);
    });

    if (existingUser || existingAuth || existingInv) {
      const uData = existingUser?.data() as RestaurantUser | undefined;
      const aData = existingAuth?.data() as StaffAuthorization | undefined;
      const status = normalizeMembershipStatus(
        aData?.status || uData?.status || (existingInv ? 'INVITED' : 'ACTIVE'),
        aData?.accountStatus || uData?.accountStatus
      );
      return {
        success: true,
        lookupCase: 'ALREADY_IN_RESTAURANT',
        identifierKind: parsed.kind,
        normalizedIdentifier: parsed.normalizedValue,
        resolvedUid: uData?.uid || aData?.attachedUid || aData?.targetUid || matchedUid,
        resolvedDisplayName: uData?.name || aData?.fullName || directoryMatch?.displayName || null,
        existingMembershipStatus: status,
        message: 'This member is already added to your restaurant.',
      };
    }

    // 3. Check if existing STOQO account belongs to another restaurant (Case B)
    if (directoryMatch && directoryMatch.hasAccount) {
      if (directoryMatch.belongsToAnyRestaurant || (directoryMatch.restaurantCount ?? 0) > 0) {
        return {
          success: true,
          lookupCase: 'EXISTS_OTHER_RESTAURANT',
          identifierKind: parsed.kind,
          normalizedIdentifier: parsed.normalizedValue,
          resolvedUid: directoryMatch.uid,
          resolvedDisplayName: directoryMatch.displayName || null,
          existingMembershipStatus: null,
          message: 'This user already has a STOQO account and belongs to another restaurant.',
        };
      }
      return {
        success: true,
        lookupCase: 'EXISTS_UNASSIGNED',
        identifierKind: parsed.kind,
        normalizedIdentifier: parsed.normalizedValue,
        resolvedUid: directoryMatch.uid,
        resolvedDisplayName: directoryMatch.displayName || null,
        existingMembershipStatus: null,
        message: 'This user already has a STOQO account and can be linked directly to your restaurant.',
      };
    }

    // If explicitly added by UID (not yet indexed in directory), treat as direct UID linkable account
    if (parsed.kind === 'UID' && parsed.targetUid) {
      return {
        success: true,
        lookupCase: 'EXISTS_UNASSIGNED',
        identifierKind: 'UID',
        normalizedIdentifier: parsed.targetUid,
        resolvedUid: parsed.targetUid,
        resolvedDisplayName: null,
        existingMembershipStatus: null,
        message: 'User ID ready to authorize. Access will activate immediately for this User ID.',
      };
    }

    // 4. Case C - New user
    return {
      success: true,
      lookupCase: 'NEW_USER',
      identifierKind: parsed.kind,
      normalizedIdentifier: parsed.normalizedValue,
      resolvedUid: null,
      resolvedDisplayName: null,
      existingMembershipStatus: null,
      message: 'New user — an authorization invite will be created and activated automatically on their first sign-in.',
    };
  } catch (err: any) {
    console.error('[lookupTeamMemberCandidate] Error:', err);
    return {
      success: false,
      error: err?.message || 'Unable to verify team member account right now.',
    };
  }
}

export async function addActiveTeamMember(
  restaurantId: string,
  restaurantName: string,
  caller: { uid: string; name: string; role: UserRole },
  params: {
    fullName: string;
    email?: string;
    phone?: string;
    targetUid?: string;
    identifierMode?: MemberIdentifierKind;
    countryCode?: CountryDialOption['code'];
    role: UserRole;
    permissions?: CustomPermissionsMap;
    departmentId?: string | null;
    departmentName?: string | null;
    confirmExistingAccount?: boolean;
  }
): Promise<{
  success: boolean;
  memberId?: string;
  membershipStatus?: 'ACTIVE' | 'INVITED';
  lookupCase?: MemberLookupCase;
  requiresExistingAccountConfirmation?: boolean;
  resolvedUid?: string | null;
  resolvedDisplayName?: string | null;
  error?: string;
}> {
  if (!restaurantId) {
    return { success: false, error: 'Restaurant ID is required' };
  }

  const fullName = params.fullName.trim();
  if (!fullName || fullName.length < 2) {
    return { success: false, error: 'Please enter a valid staff full name.' };
  }

  const normalizedEmail = normalizeEmailAddress(params.email);
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (params.email && params.email.trim() && !emailRegex.test(normalizedEmail)) {
    return { success: false, error: 'Please enter a valid email address.' };
  }

  let normalizedPhone = '';
  if (params.phone && params.phone.trim()) {
    const phoneCheck = normalizePhoneE164Loose(params.phone, params.countryCode || 'IN');
    if (!phoneCheck.valid || !phoneCheck.e164) {
      return { success: false, error: phoneCheck.error || 'Please enter a valid phone number.' };
    }
    normalizedPhone = phoneCheck.e164;
  }

  const rawTargetUid = params.targetUid ? params.targetUid.trim() : '';
  if (rawTargetUid && !/^[a-zA-Z0-9_-]{6,128}$/.test(rawTargetUid)) {
    return { success: false, error: 'Please enter a valid Firebase User ID.' };
  }

  if (!normalizedEmail && !normalizedPhone && !rawTargetUid) {
    return {
      success: false,
      error: 'Please enter an email address, phone number, or user ID.',
    };
  }

  if (!VALID_USER_ROLES.has(params.role)) {
    return { success: false, error: 'Invalid staff role specified.' };
  }

  const roleCheck = canCallerAssignRole(caller.role, params.role);
  if (!roleCheck.allowed) {
    return { success: false, error: roleCheck.error };
  }

  const primaryMode: MemberIdentifierKind =
    params.identifierMode || (normalizedEmail ? 'EMAIL' : normalizedPhone ? 'PHONE' : 'UID');
  const primaryValue =
    primaryMode === 'EMAIL'
      ? normalizedEmail
      : primaryMode === 'PHONE'
      ? normalizedPhone
      : rawTargetUid;

  try {
    // 1. Run primary + secondary Case A/B/C account checks
    const lookupChecks: MemberLookupResult[] = [];
    if (primaryValue) {
      lookupChecks.push(
        await lookupTeamMemberCandidate(restaurantId, {
          mode: primaryMode,
          identifier: primaryValue,
          countryCode: params.countryCode,
        })
      );
    }
    if (normalizedEmail && primaryMode !== 'EMAIL') {
      lookupChecks.push(
        await lookupTeamMemberCandidate(restaurantId, { mode: 'EMAIL', identifier: normalizedEmail })
      );
    }
    if (normalizedPhone && primaryMode !== 'PHONE') {
      lookupChecks.push(
        await lookupTeamMemberCandidate(restaurantId, {
          mode: 'PHONE',
          identifier: normalizedPhone,
          countryCode: params.countryCode,
        })
      );
    }
    if (rawTargetUid && primaryMode !== 'UID') {
      lookupChecks.push(
        await lookupTeamMemberCandidate(restaurantId, { mode: 'UID', identifier: rawTargetUid })
      );
    }

    const failedCheck = lookupChecks.find((c) => !c.success);
    if (failedCheck) {
      return { success: false, error: failedCheck.error || 'Unable to verify user identity.' };
    }

    const duplicateHit = lookupChecks.find((c) => c.lookupCase === 'ALREADY_IN_RESTAURANT');
    if (duplicateHit) {
      return {
        success: false,
        lookupCase: 'ALREADY_IN_RESTAURANT',
        error: 'This member is already added to your restaurant.',
      };
    }

    const otherRestaurantHit = lookupChecks.find((c) => c.lookupCase === 'EXISTS_OTHER_RESTAURANT');
    if (otherRestaurantHit && !params.confirmExistingAccount) {
      return {
        success: false,
        lookupCase: 'EXISTS_OTHER_RESTAURANT',
        requiresExistingAccountConfirmation: true,
        resolvedUid: otherRestaurantHit.resolvedUid || null,
        resolvedDisplayName: otherRestaurantHit.resolvedDisplayName || null,
        error: 'This user already has a STOQO account and belongs to another restaurant.',
      };
    }

    const knownAccountHit =
      otherRestaurantHit || lookupChecks.find((c) => c.lookupCase === 'EXISTS_UNASSIGNED');
    const resolvedUid = rawTargetUid || knownAccountHit?.resolvedUid || null;
    const isExistingAccount = Boolean(resolvedUid);
    const membershipStatus: 'ACTIVE' | 'INVITED' = isExistingAccount ? 'ACTIVE' : 'INVITED';

    const now = new Date().toISOString();
    const batch = writeBatch(db);
    const authColRef = collection(db, 'restaurants', restaurantId, 'authorizations');
    const targetAuthRef = doc(authColRef);

    const authData: StaffAuthorization = {
      id: targetAuthRef.id,
      restaurantId,
      restaurantName: restaurantName || 'Restaurant',
      email: normalizedEmail,
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      ...(resolvedUid ? { targetUid: resolvedUid, attachedUid: resolvedUid } : {}),
      fullName,
      role: params.role,
      ...(params.permissions && Object.keys(params.permissions).length > 0
        ? { permissions: params.permissions }
        : {}),
      departmentId: params.departmentId || null,
      departmentName: params.departmentName || null,
      status: membershipStatus,
      accountStatus: 'ACTIVE',
      authorizedByUid: caller.uid,
      authorizedByName: caller.name || 'Authorized Manager',
      authorizedByRole: caller.role,
      authorizedAt: now,
      invitedAt: now,
    };

    batch.set(targetAuthRef, authData);

    // If the user already has a verified STOQO UID, immediately activate their restaurant/users doc too
    if (resolvedUid) {
      const userMemberRef = doc(db, 'restaurants', restaurantId, 'users', resolvedUid);
      const existingMemberSnap = await getDoc(userMemberRef);
      const memberDoc: RestaurantUser = {
        uid: resolvedUid,
        name: fullName,
        ...(normalizedEmail ? { email: normalizedEmail } : {}),
        ...(normalizedPhone ? { phone: normalizedPhone } : {}),
        role: params.role,
        ...(params.permissions && Object.keys(params.permissions).length > 0
          ? { permissions: params.permissions }
          : {}),
        departmentId: params.departmentId || null,
        departmentName: params.departmentName || null,
        restaurantId,
        status: 'ACTIVE',
        accountStatus: 'ACTIVE',
        authorizedByUid: caller.uid,
        authorizedByName: caller.name || 'Authorized Manager',
        authorizedAt: now,
        authorizationId: targetAuthRef.id,
        createdAt: existingMemberSnap.exists()
          ? (existingMemberSnap.data() as RestaurantUser).createdAt || now
          : now,
      };
      batch.set(userMemberRef, memberDoc, { merge: true });
    }

    // Immutable Audit Log
    const identitySummary = [normalizedEmail, normalizedPhone, resolvedUid ? `UID:${resolvedUid}` : '']
      .filter(Boolean)
      .join(' / ');
    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name || 'Authorized Manager',
      actorRole: caller.role,
      action: isExistingAccount ? 'TEAM_MEMBER_LINKED' : 'TEAM_MEMBER_INVITED',
      entity: 'TeamMember',
      entityId: resolvedUid || targetAuthRef.id,
      details: `${isExistingAccount ? 'Authorized existing STOQO user' : 'Invited new team member'} ${fullName} (${identitySummary}) with role ${params.role}${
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

    // Index accountLinks so user sees this restaurant on next sign-in or refresh without collectionGroup index dependency
    await syncMemberAccountLinks({
      restaurantId,
      authorizationId: targetAuthRef.id,
      email: normalizedEmail,
      phone: normalizedPhone,
      targetUid: resolvedUid,
      role: params.role,
      status: membershipStatus,
      accountStatus: 'ACTIVE',
    });

    // If UID was explicitly attached, also ensure accountDirectory knows they belong to a restaurant
    if (resolvedUid) {
      upsertAccountDirectoryEntries({
        uid: resolvedUid,
        displayName: fullName,
        email: normalizedEmail || null,
        phone: normalizedPhone || null,
        restaurantCount: 1,
      }).catch(() => {});
    }

    return {
      success: true,
      memberId: resolvedUid || targetAuthRef.id,
      membershipStatus,
      lookupCase: knownAccountHit?.lookupCase || 'NEW_USER',
      resolvedUid,
    };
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

    if (!userSnap.exists() && authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      const linkedUid = authData.attachedUid || authData.targetUid;
      if (linkedUid) {
        const linkedUserRef = doc(db, 'restaurants', restaurantId, 'users', linkedUid);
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
    permissions?: CustomPermissionsMap;
    departmentId?: string | null;
    departmentName?: string | null;
    status?: 'ACTIVE' | 'INVITED' | 'INACTIVE' | 'SUSPENDED';
    accountStatus?: 'ACTIVE' | 'SUSPENDED';
  },
  caller: { uid: string; name: string; role: UserRole }
): Promise<{ success: boolean; error?: string }> {
  try {
    if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
      return { success: false, error: 'Only Owners or Managers can update team members.' };
    }

    if (updates.role) {
      const roleCheck = canCallerAssignRole(caller.role, updates.role);
      if (!roleCheck.allowed) {
        return { success: false, error: roleCheck.error };
      }
    }

    // Locate both user doc and authorization doc regardless of whether memberId is uid or authId
    let userRef = doc(db, 'restaurants', restaurantId, 'users', memberId);
    let userSnap = await getDoc(userRef);

    let authRef = doc(db, 'restaurants', restaurantId, 'authorizations', memberId);
    let authSnap = await getDoc(authRef);

    if (!authSnap.exists()) {
      const authQuery = query(
        collection(db, 'restaurants', restaurantId, 'authorizations'),
        where('attachedUid', '==', memberId),
        limit(1)
      );
      const authQuerySnap = await getDocs(authQuery);
      if (!authQuerySnap.empty) {
        authSnap = authQuerySnap.docs[0];
        authRef = authSnap.ref;
      }
    }

    if (!userSnap.exists() && authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      const linkedUid = authData.attachedUid || authData.targetUid;
      if (linkedUid) {
        const linkedRef = doc(db, 'restaurants', restaurantId, 'users', linkedUid);
        const linkedSnap = await getDoc(linkedRef);
        if (linkedSnap.exists()) {
          userSnap = linkedSnap;
          userRef = linkedRef;
        }
      }
    }

    if (!userSnap.exists() && !authSnap.exists()) {
      return { success: false, error: 'Team member record not found.' };
    }

    const userData = userSnap.exists() ? (userSnap.data() as RestaurantUser) : null;
    const authData = authSnap.exists() ? (authSnap.data() as StaffAuthorization) : null;
    const targetRole: UserRole = userData?.role || authData?.role || 'DEPARTMENT_STAFF';
    const targetUid = userData?.uid || authData?.attachedUid || authData?.targetUid || null;

    const manageCheck = canCallerManageMember({
      callerRole: caller.role,
      callerUid: caller.uid,
      targetRole,
      targetUid,
      targetMemberId: memberId,
    });
    if (!manageCheck.allowed) {
      return { success: false, error: manageCheck.error };
    }

    const normalizedUpdates: Record<string, any> = { ...updates };
    if (updates.status === 'INACTIVE' || updates.status === 'SUSPENDED') {
      normalizedUpdates.status = updates.status;
      normalizedUpdates.accountStatus = 'SUSPENDED';
    } else if (updates.status === 'ACTIVE') {
      normalizedUpdates.status = 'ACTIVE';
      normalizedUpdates.accountStatus = 'ACTIVE';
    } else if (updates.status === 'INVITED') {
      normalizedUpdates.status = 'INVITED';
      normalizedUpdates.accountStatus = updates.accountStatus || 'ACTIVE';
    } else if (updates.accountStatus) {
      normalizedUpdates.accountStatus = updates.accountStatus;
      normalizedUpdates.status = updates.accountStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
    }

    const batch = writeBatch(db);
    const now = new Date().toISOString();
    const updatedName = userData?.name || authData?.fullName || 'Team Member';
    const updatedEmail = userData?.email || authData?.email || '';
    const updatedPhone = userData?.phone || authData?.phone || '';

    if (userSnap.exists()) {
      batch.update(userRef, normalizedUpdates);
    }
    if (authSnap.exists()) {
      batch.update(authRef, normalizedUpdates);
    }

    const effectiveRole = (normalizedUpdates.role as UserRole | undefined) || targetRole;
    const effectiveStatus =
      (normalizedUpdates.status as 'ACTIVE' | 'INVITED' | 'INACTIVE' | 'SUSPENDED' | undefined) ||
      (authData?.status || 'ACTIVE');
    const effectiveAccountStatus =
      (normalizedUpdates.accountStatus as 'ACTIVE' | 'SUSPENDED' | undefined) ||
      (authData?.accountStatus || 'ACTIVE');

    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditData: AuditLog = {
      id: auditRef.id,
      actorUid: caller.uid,
      actorName: caller.name,
      actorRole: caller.role,
      action: 'TEAM_MEMBER_UPDATED',
      entity: 'TeamMember',
      entityId: targetUid || memberId,
      details: `Updated team member ${updatedName} (${updatedEmail || updatedPhone || memberId}) - Role: ${
        updates.role || 'unchanged'
      }, Status: ${effectiveStatus}${updates.permissions ? ', Permissions updated' : ''}`,
      targetEmail: updatedEmail,
      targetRole: effectiveRole,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();

    if (authSnap.exists() || targetUid) {
      await syncMemberAccountLinks({
        restaurantId,
        authorizationId: authSnap.exists() ? authSnap.id : memberId,
        email: updatedEmail,
        phone: updatedPhone,
        targetUid,
        role: effectiveRole,
        status: effectiveStatus,
        accountStatus: effectiveAccountStatus,
      });
    }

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
    const manageCheck = canCallerManageMember({
      callerRole: caller.role,
      callerUid: caller.uid,
      targetRole: invData.requestedRole,
      targetUid: invData.acceptedByUid || null,
      targetMemberId: invitationId,
    });
    if (!manageCheck.allowed) {
      return { success: false, error: manageCheck.error };
    }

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
    let targetPhone = '';
    let targetUid: string | null = null;
    let targetRole: UserRole = 'DEPARTMENT_STAFF';

    let memberRef = doc(db, 'restaurants', restaurantId, 'users', memberId);
    let memberSnap = await getDoc(memberRef);

    let authRef = doc(db, 'restaurants', restaurantId, 'authorizations', memberId);
    let authSnap = await getDoc(authRef);

    if (!authSnap.exists()) {
      const authQuery = query(
        collection(db, 'restaurants', restaurantId, 'authorizations'),
        where('attachedUid', '==', memberId)
      );
      const authQuerySnap = await getDocs(authQuery);
      if (!authQuerySnap.empty) {
        authSnap = authQuerySnap.docs[0];
        authRef = authSnap.ref;
      }
    }

    if (!memberSnap.exists() && authSnap.exists()) {
      const aData = authSnap.data() as StaffAuthorization;
      const linkedUid = aData.attachedUid || aData.targetUid;
      if (linkedUid) {
        const linkedRef = doc(db, 'restaurants', restaurantId, 'users', linkedUid);
        const linkedSnap = await getDoc(linkedRef);
        if (linkedSnap.exists()) {
          memberSnap = linkedSnap;
          memberRef = linkedRef;
        }
      }
    }

    if (memberSnap.exists()) {
      const memberData = memberSnap.data() as RestaurantUser;
      targetRole = memberData.role;
      targetUid = memberData.uid || memberSnap.id;
      targetEmail = memberData.email || '';
      targetPhone = memberData.phone || '';
    }

    if (authSnap.exists()) {
      const authData = authSnap.data() as StaffAuthorization;
      targetRole = memberSnap.exists() ? targetRole : authData.role;
      targetUid = targetUid || authData.attachedUid || authData.targetUid || null;
      targetEmail = targetEmail || authData.email || '';
      targetPhone = targetPhone || authData.phone || '';
    }

    if (targetRole === 'OWNER') {
      return { success: false, error: 'Cannot remove restaurant owner.' };
    }

    const manageCheck = canCallerManageMember({
      callerRole: caller.role,
      callerUid: caller.uid,
      targetRole,
      targetUid,
      targetMemberId: memberId,
    });
    if (!manageCheck.allowed) {
      return { success: false, error: manageCheck.error };
    }

    if (memberSnap.exists()) {
      batch.delete(memberRef);
    }
    if (authSnap.exists()) {
      batch.delete(authRef);
    }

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
      entityId: targetUid || memberId,
      details: `Removed team member ${memberName} (${targetEmail || targetPhone || memberId}) [Role: ${targetRole}]`,
      targetEmail,
      targetRole,
      restaurantId,
      createdAt: now,
    };
    batch.set(auditRef, auditData);

    await batch.commit();

    // Clean up accountLinks so user immediately loses discovery link on next login
    await syncMemberAccountLinks({
      restaurantId,
      authorizationId: authSnap.exists() ? authSnap.id : memberId,
      email: targetEmail,
      phone: targetPhone,
      targetUid,
      role: targetRole,
      status: 'SUSPENDED',
      accountStatus: 'SUSPENDED',
      deleteLink: true,
    });

    return { success: true };
  } catch (err) {
    console.error('[removeTeamMember] Technical diagnostic error:', err);
    return { success: false, error: 'Unable to remove team member. Please try again.' };
  }
}

export async function syncUserAuthorizations(user: {
  uid: string;
  email?: string | null;
  phone?: string | null;
  displayName?: string | null;
}): Promise<{ activatedRestaurantIds: string[]; suspendedRestaurantIds: string[] }> {
  const normalizedEmail = normalizeEmailAddress(user.email);
  const phoneCheck = user.phone ? normalizePhoneE164Loose(user.phone) : null;
  const normalizedPhone = phoneCheck?.valid ? phoneCheck.e164 : '';

  const activatedRestaurantIds: string[] = [];
  const suspendedRestaurantIds: string[] = [];
  const seenAuthKeys = new Set<string>();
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
    const rootUserData = rootUserSnap.exists() ? (rootUserSnap.data() as UserProfile) : null;

    const matchedAuthDocs: Array<{ id: string; ref: any; data: StaffAuthorization }> = [];

    const collectAuthDoc = (docSnap: { id: string; ref: any; data: () => any }) => {
      const data = docSnap.data() as StaffAuthorization;
      const rId = data?.restaurantId;
      if (!rId) return;
      const key = `${rId}:${docSnap.id}`;
      if (seenAuthKeys.has(key)) return;
      seenAuthKeys.add(key);
      matchedAuthDocs.push({ id: docSnap.id, ref: docSnap.ref, data });
    };

    // 1A. Primary index-free discovery via /accountLinks/{lookupId}/restaurants
    const lookupQueries: Array<Promise<any>> = [
      getDocs(collection(db, 'accountLinks', buildUidLookupId(user.uid), 'restaurants')).catch(() => null),
    ];

    if (normalizedEmail) {
      const emailLookupId = await buildEmailLookupId(normalizedEmail);
      lookupQueries.push(
        getDocs(
          query(
            collection(db, 'accountLinks', emailLookupId, 'restaurants'),
            where('email', '==', normalizedEmail)
          )
        ).catch(() => null)
      );
    }

    if (normalizedPhone) {
      const phoneLookupId = await buildPhoneLookupId(normalizedPhone);
      lookupQueries.push(
        getDocs(
          query(
            collection(db, 'accountLinks', phoneLookupId, 'restaurants'),
            where('phone', '==', normalizedPhone)
          )
        ).catch(() => null)
      );
    }

    const linkResults = await Promise.all(lookupQueries);
    const linkPairs: Array<{ restaurantId: string; authorizationId: string }> = [];
    for (const snap of linkResults) {
      if (!snap) continue;
      snap.docs.forEach((d: any) => {
        const lData = d.data();
        if (lData?.restaurantId && lData?.authorizationId) {
          linkPairs.push({
            restaurantId: lData.restaurantId,
            authorizationId: lData.authorizationId,
          });
        }
      });
    }

    for (const pair of linkPairs) {
      try {
        const authDocSnap = await getDoc(
          doc(db, 'restaurants', pair.restaurantId, 'authorizations', pair.authorizationId)
        );
        if (authDocSnap.exists()) {
          collectAuthDoc(authDocSnap);
        }
      } catch (err) {
        console.warn(`[Staff Sync] Could not read linked authorization ${pair.restaurantId}/${pair.authorizationId}:`, err);
      }
    }

    // 1B. CollectionGroup fallbacks (handles legacy records before accountLinks existed)
    const cgPromises: Array<Promise<void>> = [
      getDocs(query(collectionGroup(db, 'authorizations'), where('attachedUid', '==', user.uid)))
        .then((snap) => snap.docs.forEach((d) => collectAuthDoc(d)))
        .catch(() => {}),
      getDocs(query(collectionGroup(db, 'authorizations'), where('targetUid', '==', user.uid)))
        .then((snap) => snap.docs.forEach((d) => collectAuthDoc(d)))
        .catch(() => {}),
    ];

    if (normalizedEmail) {
      cgPromises.push(
        getDocs(query(collectionGroup(db, 'authorizations'), where('email', '==', normalizedEmail)))
          .then((snap) => snap.docs.forEach((d) => collectAuthDoc(d)))
          .catch(() => {})
      );
    }
    if (normalizedPhone) {
      cgPromises.push(
        getDocs(query(collectionGroup(db, 'authorizations'), where('phone', '==', normalizedPhone)))
          .then((snap) => snap.docs.forEach((d) => collectAuthDoc(d)))
          .catch(() => {})
      );
    }

    await Promise.all(cgPromises);

    // 2. Process all discovered authorization docs
    for (const authEntry of matchedAuthDocs) {
      const authData = authEntry.data;
      const rId = authData.restaurantId;
      const statusNorm = normalizeMembershipStatus(authData.status, authData.accountStatus);

      if (statusNorm === 'SUSPENDED') {
        suspendedRestaurantIds.push(rId);
        continue;
      }

      try {
        const userMemberRef = doc(db, 'restaurants', rId, 'users', user.uid);
        let existingMemberData: RestaurantUser | null = null;
        try {
          const existingMemberSnap = await getDoc(userMemberRef);
          if (existingMemberSnap.exists()) {
            existingMemberData = existingMemberSnap.data() as RestaurantUser;
          }
        } catch {
          existingMemberData = null;
        }

        // If the member's subcollection doc explicitly suspended them, respect suspension
        if (existingMemberData && !isMembershipActiveForAccess(existingMemberData)) {
          suspendedRestaurantIds.push(rId);
          continue;
        }

        const freshest = pickFreshestName([
          { name: existingMemberData?.name, updatedAt: existingMemberData?.nameUpdatedAt },
          { name: rootUserData?.name, updatedAt: rootUserData?.nameUpdatedAt },
          { name: authData.fullName, updatedAt: authData.nameUpdatedAt },
          { name: user.displayName, updatedAt: undefined },
        ]);

        const batch = writeBatch(db);

        const hasVerifiedEmail = Boolean(
          auth.currentUser?.emailVerified &&
            normalizedEmail &&
            (auth.currentUser?.email || '').trim().toLowerCase() === normalizedEmail
        );
        const safeFreshestName =
          freshest.name && validateDisplayName(freshest.name).valid ? freshest.name : '';

        if (existingMemberData) {
          const memberUpdates: Partial<RestaurantUser> = {
            lastLoginAt: now,
          };
          if (safeFreshestName && safeFreshestName !== existingMemberData.name) {
            memberUpdates.name = safeFreshestName;
          }
          if (
            safeFreshestName &&
            freshest.nameUpdatedAt &&
            freshest.nameUpdatedAt !== existingMemberData.nameUpdatedAt
          ) {
            memberUpdates.nameUpdatedAt = freshest.nameUpdatedAt;
          }
          if (existingMemberData.authorizationId !== authEntry.id) {
            memberUpdates.authorizationId = authEntry.id;
          }
          if (hasVerifiedEmail && !existingMemberData.email) {
            memberUpdates.email = normalizedEmail;
          }
          if (normalizedPhone && !existingMemberData.phone) {
            memberUpdates.phone = normalizedPhone;
          }
          if (String(existingMemberData.status || '').trim().toUpperCase() !== 'ACTIVE') {
            memberUpdates.status = 'ACTIVE';
          }
          batch.update(userMemberRef, memberUpdates);
        } else {
          const newMember: RestaurantUser = {
            uid: user.uid,
            name: safeFreshestName || authData.fullName || user.displayName || 'Staff Member',
            ...(freshest.nameUpdatedAt ? { nameUpdatedAt: freshest.nameUpdatedAt } : {}),
            ...(normalizedEmail || authData.email ? { email: normalizedEmail || authData.email } : {}),
            ...(normalizedPhone || authData.phone ? { phone: normalizedPhone || authData.phone } : {}),
            role: String(authData.role || 'DEPARTMENT_STAFF').trim().toUpperCase() as UserRole,
            ...(authData.permissions &&
            typeof authData.permissions === 'object' &&
            Object.keys(authData.permissions).length > 0
              ? { permissions: authData.permissions }
              : {}),
            departmentId: authData.departmentId ? authData.departmentId : null,
            departmentName: authData.departmentName ? authData.departmentName : null,
            restaurantId: rId,
            status: 'ACTIVE',
            accountStatus: 'ACTIVE',
            authorizedByUid: authData.authorizedByUid,
            authorizedByName: authData.authorizedByName,
            authorizedAt: authData.authorizedAt,
            authorizationId: authEntry.id,
            lastLoginAt: now,
            createdAt: now,
          };
          batch.set(userMemberRef, newMember);
        }

        const authUpdates: Partial<StaffAuthorization> = {
          lastLoginAt: now,
        };
        if (String(authData.status || '').trim().toUpperCase() !== 'ACTIVE') {
          authUpdates.status = 'ACTIVE';
        }
        if (authData.attachedUid !== user.uid) {
          authUpdates.attachedUid = user.uid;
        }
        if (
          safeFreshestName &&
          safeFreshestName !== authData.fullName &&
          freshest.nameUpdatedAt
        ) {
          authUpdates.fullName = safeFreshestName;
          authUpdates.nameUpdatedAt = freshest.nameUpdatedAt;
        }
        batch.update(authEntry.ref, authUpdates);

        // Always include uid so merge-create succeeds even when /users/{uid} does not exist yet
        batch.set(
          rootUserRef,
          {
            uid: user.uid,
            restaurantIds: arrayUnion(rId),
          },
          { merge: true }
        );

        try {
          await batch.commit();
        } catch (combinedErr) {
          // Sync membership, root user profile, and authorization metadata independently so one
          // optional metadata failure never blocks or rolls back the staff membership link.
          console.warn(
            `[Staff Sync] Combined batch failed for ${authEntry.id} in ${rId}; syncing independently:`,
            combinedErr
          );

          if (existingMemberData) {
            const fallbackUpdates: Partial<RestaurantUser> = {
              lastLoginAt: now,
            };
            if (existingMemberData.authorizationId !== authEntry.id) {
              fallbackUpdates.authorizationId = authEntry.id;
            }
            if (hasVerifiedEmail && !existingMemberData.email) {
              fallbackUpdates.email = normalizedEmail;
            }
            if (normalizedPhone && !existingMemberData.phone) {
              fallbackUpdates.phone = normalizedPhone;
            }
            if (String(existingMemberData.status || '').trim().toUpperCase() !== 'ACTIVE') {
              fallbackUpdates.status = 'ACTIVE';
            }
            await updateDoc(userMemberRef, fallbackUpdates);
          } else {
            const fallbackMember: RestaurantUser = {
              uid: user.uid,
              name: safeFreshestName || authData.fullName || user.displayName || 'Staff Member',
              ...(freshest.nameUpdatedAt ? { nameUpdatedAt: freshest.nameUpdatedAt } : {}),
              ...(normalizedEmail || authData.email ? { email: normalizedEmail || authData.email } : {}),
              ...(normalizedPhone || authData.phone ? { phone: normalizedPhone || authData.phone } : {}),
              role: String(authData.role || 'DEPARTMENT_STAFF').trim().toUpperCase() as UserRole,
              ...(authData.permissions &&
              typeof authData.permissions === 'object' &&
              Object.keys(authData.permissions).length > 0
                ? { permissions: authData.permissions }
                : {}),
              departmentId: authData.departmentId ? authData.departmentId : null,
              departmentName: authData.departmentName ? authData.departmentName : null,
              restaurantId: rId,
              status: 'ACTIVE',
              accountStatus: 'ACTIVE',
              authorizedByUid: authData.authorizedByUid,
              authorizedByName: authData.authorizedByName,
              authorizedAt: authData.authorizedAt,
              authorizationId: authEntry.id,
              lastLoginAt: now,
              createdAt: now,
            };
            await setDoc(userMemberRef, fallbackMember);
          }

          try {
            await setDoc(
              rootUserRef,
              {
                uid: user.uid,
                restaurantIds: arrayUnion(rId),
              },
              { merge: true }
            );
          } catch (rootUserErr) {
            console.warn(
              `[Staff Sync] Could not update root user profile for ${user.uid} in ${rId}:`,
              rootUserErr
            );
          }

          try {
            const safeAuthUpdates: Partial<StaffAuthorization> = { lastLoginAt: now };
            if (String(authData.status || '').trim().toUpperCase() !== 'ACTIVE') {
              safeAuthUpdates.status = 'ACTIVE';
            }
            if (authData.attachedUid !== user.uid) {
              safeAuthUpdates.attachedUid = user.uid;
            }
            await updateDoc(authEntry.ref, safeAuthUpdates);
          } catch (authMetaErr) {
            console.warn(
              `[Staff Sync] Could not update authorization metadata ${authEntry.id} in ${rId}:`,
              authMetaErr
            );
          }
        }
        activatedRestaurantIds.push(rId);
      } catch (authLinkErr) {
        const errCode = (authLinkErr as { code?: string } | null)?.code || null;
        console.warn(`[Staff Sync] Skipping authorization link ${authEntry.id} in ${rId}:`, {
          code: errCode,
          error: authLinkErr instanceof Error ? authLinkErr.message : String(authLinkErr),
        });
      }
    }

    // 3. Sync from any legacy invitations (by email or phone)
    const invQueries: Array<Promise<any>> = [];
    if (normalizedEmail) {
      invQueries.push(
        getDocs(query(collectionGroup(db, 'invitations'), where('email', '==', normalizedEmail))).catch(() => null)
      );
    }
    if (normalizedPhone) {
      invQueries.push(
        getDocs(query(collectionGroup(db, 'invitations'), where('phone', '==', normalizedPhone))).catch(() => null)
      );
    }
    const invSnaps = await Promise.all(invQueries);
    for (const invSnap of invSnaps) {
      if (!invSnap) continue;
      for (const d of invSnap.docs) {
        const inv = d.data() as StaffInvitation;
        const rId = inv.restaurantId;
        if (!rId || activatedRestaurantIds.includes(rId) || suspendedRestaurantIds.includes(rId)) continue;
        if (inv.status !== 'PENDING' && inv.status !== 'ACCEPTED') continue;

        try {
          const userMemberRef = doc(db, 'restaurants', rId, 'users', user.uid);
          const existingMemberSnap = await getDoc(userMemberRef).catch(() => null);
          const existingMemberData =
            existingMemberSnap && existingMemberSnap.exists()
              ? (existingMemberSnap.data() as RestaurantUser)
              : null;

          if (existingMemberData && !isMembershipActiveForAccess(existingMemberData)) {
            suspendedRestaurantIds.push(rId);
            continue;
          }

          const freshest = pickFreshestName([
            { name: existingMemberData?.name, updatedAt: existingMemberData?.nameUpdatedAt },
            { name: rootUserData?.name, updatedAt: rootUserData?.nameUpdatedAt },
            { name: user.displayName, updatedAt: undefined },
            { name: inv.fullName, updatedAt: undefined },
          ]);

          const batch = writeBatch(db);
          if (existingMemberData) {
            batch.update(userMemberRef, {
              lastLoginAt: now,
              ...(freshest.name && freshest.name !== existingMemberData.name ? { name: freshest.name } : {}),
            });
          } else {
            const newMember: RestaurantUser = {
              uid: user.uid,
              name: freshest.name || user.displayName || inv.fullName || 'Staff Member',
              ...(freshest.nameUpdatedAt ? { nameUpdatedAt: freshest.nameUpdatedAt } : {}),
              ...(normalizedEmail ? { email: normalizedEmail } : {}),
              ...(normalizedPhone ? { phone: normalizedPhone } : {}),
              role: inv.requestedRole,
              ...(inv.permissions ? { permissions: inv.permissions } : {}),
              departmentId: inv.departmentId || null,
              departmentName: inv.departmentName || null,
              restaurantId: rId,
              status: 'ACTIVE',
              accountStatus: 'ACTIVE',
              authorizedByUid: inv.invitedByUid,
              authorizedByName: inv.invitedByName,
              authorizedAt: inv.invitedAt,
              lastLoginAt: now,
              createdAt: now,
            };
            batch.set(userMemberRef, newMember);
          }

          batch.update(d.ref, {
            status: 'ACCEPTED',
            acceptedAt: now,
            acceptedByUid: user.uid,
          });

          batch.set(rootUserRef, { restaurantIds: arrayUnion(rId) }, { merge: true });
          await batch.commit();
          activatedRestaurantIds.push(rId);
        } catch (legacyErr) {
          console.error('[Legacy Invitation Sync] Error:', legacyErr);
        }
      }
    }

    // 4. Sync from collectionGroup('users') where uid == user.uid (recovers orphaned member docs without authorization doc)
    try {
      const directMemberSnap = await getDocs(
        query(collectionGroup(db, 'users'), where('uid', '==', user.uid))
      );
      for (const mDoc of directMemberSnap.docs) {
        const mData = mDoc.data() as RestaurantUser;
        const rId = mData.restaurantId;
        if (!rId) continue;
        if (!isMembershipActiveForAccess(mData)) {
          if (!suspendedRestaurantIds.includes(rId)) suspendedRestaurantIds.push(rId);
          continue;
        }
        if (!activatedRestaurantIds.includes(rId)) {
          activatedRestaurantIds.push(rId);
          await setDoc(rootUserRef, { restaurantIds: arrayUnion(rId) }, { merge: true }).catch(() => {});
        }
        await updateDoc(mDoc.ref, { lastLoginAt: now }).catch(() => {});
      }
    } catch {
      // Collection group index optional fallback
    }
  } catch (err) {
    console.error('[syncUserAuthorizations] Error syncing authorizations:', err);
  }

  return {
    activatedRestaurantIds: Array.from(new Set(activatedRestaurantIds)),
    suspendedRestaurantIds: Array.from(new Set(suspendedRestaurantIds)),
  };
}

// Backward-compatible alias for existing call sites
export async function activatePendingInvitationsForUser(user: {
  uid: string;
  email?: string | null;
  phone?: string | null;
  displayName?: string | null;
}): Promise<string[]> {
  const res = await syncUserAuthorizations(user);
  return res.activatedRestaurantIds;
}

export interface LegacyMigrationSummary {
  repairedUsersCount: number;
  repairedAuthorizationsCount: number;
  migratedInvitationsCount: number;
  indexedLinksCount: number;
  skippedCount: number;
}

/**
 * Safe, idempotent migration helper for existing restaurants:
 * - Normalizes lowercase email & E.164 phone on users/authorizations
 * - Ensures uid & status fields exist on restaurants/{rid}/users/{uid}
 * - Links matching users & authorizations (attaching UIDs cleanly without creating duplicates)
 * - Migrates legacy ACCEPTED/PENDING invitations into authorizations
 * - Backfills /accountLinks and /accountDirectory entries for fast lookup & multi-restaurant switching
 * Never deletes or resets user accounts, never alters existing business records, never auto-grants OWNER.
 */
export async function migrateLegacyTeamMembersForRestaurant(
  restaurantId: string,
  restaurantName: string,
  ownerUid: string,
  caller: { uid: string; name: string; role: UserRole }
): Promise<LegacyMigrationSummary> {
  const summary: LegacyMigrationSummary = {
    repairedUsersCount: 0,
    repairedAuthorizationsCount: 0,
    migratedInvitationsCount: 0,
    indexedLinksCount: 0,
    skippedCount: 0,
  };

  if (!restaurantId || (caller.role !== 'OWNER' && caller.role !== 'MANAGER')) {
    return summary;
  }

  const now = new Date().toISOString();
  const [usersSnap, authsSnap, invsSnap] = await Promise.all([
    getDocs(collection(db, 'restaurants', restaurantId, 'users')),
    getDocs(collection(db, 'restaurants', restaurantId, 'authorizations')),
    getDocs(collection(db, 'restaurants', restaurantId, 'invitations')),
  ]);

  const usersByEmail = new Map<string, { id: string; ref: any; data: RestaurantUser }>();
  const usersByPhone = new Map<string, { id: string; ref: any; data: RestaurantUser }>();
  const usersByUid = new Map<string, { id: string; ref: any; data: RestaurantUser }>();

  // 1. Repair user docs in restaurants/{rid}/users
  for (const uDoc of usersSnap.docs) {
    const raw = uDoc.data() as RestaurantUser;
    const uid = raw.uid || uDoc.id;
    const normEmail = normalizeEmailAddress(raw.email);
    const phoneRes = raw.phone ? normalizePhoneE164Loose(raw.phone) : null;
    const normPhone = phoneRes?.valid ? phoneRes.e164 : '';
    const updates: Record<string, any> = {};

    if (raw.uid !== uid) updates.uid = uid;
    if (raw.restaurantId !== restaurantId) updates.restaurantId = restaurantId;
    if (raw.email && raw.email !== normEmail) updates.email = normEmail;
    if (normPhone && raw.phone !== normPhone) updates.phone = normPhone;
    if (raw.status === 'active') updates.status = 'ACTIVE';
    if (raw.status === 'inactive') updates.status = 'INACTIVE';
    if (!raw.accountStatus) {
      updates.accountStatus =
        raw.status === 'inactive' || raw.status === 'INACTIVE' || raw.status === 'SUSPENDED'
          ? 'SUSPENDED'
          : 'ACTIVE';
    }

    // Safety check: only restaurant ownerUid may hold OWNER role via migration repair if status missing; never escalate staff
    if (Object.keys(updates).length > 0) {
      try {
        await updateDoc(uDoc.ref, updates);
        summary.repairedUsersCount += 1;
      } catch {
        summary.skippedCount += 1;
      }
    }

    const merged: RestaurantUser = { ...raw, ...updates, uid };
    usersByUid.set(uid, { id: uDoc.id, ref: uDoc.ref, data: merged });
    if (normEmail) usersByEmail.set(normEmail, { id: uDoc.id, ref: uDoc.ref, data: merged });
    if (normPhone) usersByPhone.set(normPhone, { id: uDoc.id, ref: uDoc.ref, data: merged });

    await upsertAccountDirectoryEntries({
      uid,
      displayName: merged.name,
      email: normEmail || null,
      phone: normPhone || null,
      restaurantCount: 1,
    });
  }

  // 2. Repair authorizations and backfill /accountLinks
  const knownAuthEmails = new Set<string>();
  const knownAuthPhones = new Set<string>();
  const knownAuthUids = new Set<string>();

  for (const aDoc of authsSnap.docs) {
    const raw = aDoc.data() as StaffAuthorization;
    const normEmail = normalizeEmailAddress(raw.email);
    const phoneRes = raw.phone ? normalizePhoneE164Loose(raw.phone) : null;
    const normPhone = phoneRes?.valid ? phoneRes.e164 : '';
    const matchedUser =
      (raw.attachedUid ? usersByUid.get(raw.attachedUid) : undefined) ||
      (raw.targetUid ? usersByUid.get(raw.targetUid) : undefined) ||
      (normEmail ? usersByEmail.get(normEmail) : undefined) ||
      (normPhone ? usersByPhone.get(normPhone) : undefined);

    const resolvedUid = raw.attachedUid || raw.targetUid || matchedUser?.data.uid || null;
    const updates: Record<string, any> = {};

    if (raw.email && raw.email !== normEmail) updates.email = normEmail;
    if (normPhone && raw.phone !== normPhone) updates.phone = normPhone;
    if (resolvedUid && !raw.attachedUid) updates.attachedUid = resolvedUid;
    if (!raw.restaurantName && restaurantName) updates.restaurantName = restaurantName;

    if (Object.keys(updates).length > 0) {
      try {
        await updateDoc(aDoc.ref, updates);
        summary.repairedAuthorizationsCount += 1;
      } catch {
        summary.skippedCount += 1;
      }
    }

    // Also link authorizationId onto matching user doc if missing
    if (matchedUser && matchedUser.data.authorizationId !== aDoc.id) {
      await updateDoc(matchedUser.ref, { authorizationId: aDoc.id }).catch(() => {});
    }

    if (normEmail) knownAuthEmails.add(normEmail);
    if (normPhone) knownAuthPhones.add(normPhone);
    if (resolvedUid) knownAuthUids.add(resolvedUid);

    await syncMemberAccountLinks({
      restaurantId,
      authorizationId: aDoc.id,
      email: normEmail,
      phone: normPhone,
      targetUid: resolvedUid,
      role: raw.role,
      status: raw.status,
      accountStatus: raw.accountStatus || 'ACTIVE',
    });
    summary.indexedLinksCount += 1;
  }

  // 3. Ensure every non-owner member in restaurants/{rid}/users who lacks an authorization doc gets a matching one + accountLink
  for (const [, userEntry] of usersByUid) {
    const u = userEntry.data;
    if (u.uid === ownerUid && u.role === 'OWNER') {
      await syncMemberAccountLinks({
        restaurantId,
        authorizationId: u.authorizationId || u.uid,
        email: u.email,
        phone: u.phone,
        targetUid: u.uid,
        role: 'OWNER',
        status: 'ACTIVE',
        accountStatus: 'ACTIVE',
      });
      summary.indexedLinksCount += 1;
      continue;
    }

    const emailKey = normalizeEmailAddress(u.email);
    const phoneRes = u.phone ? normalizePhoneE164Loose(u.phone) : null;
    const normPhone = phoneRes?.valid ? phoneRes.e164 : '';
    const hasAuth =
      knownAuthUids.has(u.uid) ||
      (emailKey && knownAuthEmails.has(emailKey)) ||
      (normPhone && knownAuthPhones.has(normPhone));

    if (!hasAuth && (caller.role === 'OWNER' || (u.role !== 'OWNER' && u.role !== 'MANAGER'))) {
      try {
        const authRef = doc(collection(db, 'restaurants', restaurantId, 'authorizations'));
        const isActive = isMembershipActiveForAccess(u);
        const newAuth: StaffAuthorization = {
          id: authRef.id,
          restaurantId,
          restaurantName: restaurantName || 'Restaurant',
          email: emailKey,
          ...(normPhone ? { phone: normPhone } : {}),
          targetUid: u.uid,
          attachedUid: u.uid,
          fullName: u.name || 'Staff Member',
          role: u.role,
          ...(u.permissions ? { permissions: u.permissions } : {}),
          departmentId: u.departmentId || null,
          departmentName: u.departmentName || null,
          status: isActive ? 'ACTIVE' : 'SUSPENDED',
          accountStatus: isActive ? 'ACTIVE' : 'SUSPENDED',
          authorizedByUid: u.authorizedByUid || caller.uid,
          authorizedByName: u.authorizedByName || caller.name,
          authorizedAt: u.authorizedAt || u.createdAt || now,
        };
        await setDoc(authRef, newAuth);
        await updateDoc(userEntry.ref, { authorizationId: authRef.id }).catch(() => {});
        await syncMemberAccountLinks({
          restaurantId,
          authorizationId: authRef.id,
          email: emailKey,
          phone: normPhone,
          targetUid: u.uid,
          role: u.role,
          status: newAuth.status,
          accountStatus: newAuth.accountStatus,
        });
        summary.repairedAuthorizationsCount += 1;
        summary.indexedLinksCount += 1;
      } catch {
        summary.skippedCount += 1;
      }
    }
  }

  // 4. Migrate legacy PENDING / ACCEPTED invitations missing an authorization record
  for (const invDoc of invsSnap.docs) {
    const inv = invDoc.data() as StaffInvitation;
    if (inv.status !== 'PENDING' && inv.status !== 'ACCEPTED') continue;
    const normEmail = normalizeEmailAddress(inv.email);
    const phoneRes = inv.phone ? normalizePhoneE164Loose(inv.phone) : null;
    const normPhone = phoneRes?.valid ? phoneRes.e164 : '';

    if ((normEmail && knownAuthEmails.has(normEmail)) || (normPhone && knownAuthPhones.has(normPhone))) {
      continue;
    }

    if (caller.role !== 'OWNER' && (inv.requestedRole === 'OWNER' || inv.requestedRole === 'MANAGER')) {
      summary.skippedCount += 1;
      continue;
    }

    try {
      const authRef = doc(db, 'restaurants', restaurantId, 'authorizations', invDoc.id);
      const authSnap = await getDoc(authRef);
      if (!authSnap.exists()) {
        const status: 'ACTIVE' | 'INVITED' = inv.acceptedByUid ? 'ACTIVE' : 'INVITED';
        const migratedAuth: StaffAuthorization = {
          id: authRef.id,
          restaurantId,
          restaurantName: restaurantName || inv.restaurantName || 'Restaurant',
          email: normEmail,
          ...(normPhone ? { phone: normPhone } : {}),
          ...(inv.acceptedByUid ? { attachedUid: inv.acceptedByUid, targetUid: inv.acceptedByUid } : {}),
          fullName: inv.fullName || 'Team Member',
          role: inv.requestedRole,
          ...(inv.permissions ? { permissions: inv.permissions } : {}),
          departmentId: inv.departmentId || null,
          departmentName: inv.departmentName || null,
          status,
          accountStatus: 'ACTIVE',
          authorizedByUid: inv.invitedByUid || caller.uid,
          authorizedByName: inv.invitedByName || caller.name,
          authorizedAt: inv.invitedAt || now,
          invitedAt: inv.invitedAt || now,
        };
        await setDoc(authRef, migratedAuth);
        await syncMemberAccountLinks({
          restaurantId,
          authorizationId: authRef.id,
          email: normEmail,
          phone: normPhone,
          targetUid: inv.acceptedByUid || null,
          role: inv.requestedRole,
          status,
          accountStatus: 'ACTIVE',
        });
        summary.migratedInvitationsCount += 1;
        summary.indexedLinksCount += 1;
      }
    } catch {
      summary.skippedCount += 1;
    }
  }

  return summary;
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

// ============================================================================
// BARCODE & QR CODE MANAGEMENT, PACKAGING UNITS & SCAN HISTORY
// ============================================================================

export interface AssignItemBarcodeInput {
  itemId: string;
  barcode: string;
  format: BarcodeFormat;
  internalItemCode?: string;
  packageUnitLabel?: string;
  packageConversionFactor?: number;
  actorUid: string;
  actorName: string;
  actorRole?: UserRole;
  actorPermissions?: CustomPermissionsMap | null;
}

export interface AssignItemBarcodeResult {
  itemId: string;
  itemName: string;
  barcode: string;
  format: BarcodeFormat;
  internalItemCode: string;
  packageUnitLabel: string;
  packageConversionFactor: number;
  wasReplacement: boolean;
}

/**
 * Atomically assigns or replaces an inventory item's Barcode / QR Code + Packaging Conversion.
 * - Enforces RBAC: STOREKEEPER can assign an unassigned barcode; only OWNER/MANAGER (or manage_inventory) can replace an existing barcode.
 * - Enforces strict 1:1 barcode-to-item uniqueness inside `restaurants/{restaurantId}/barcodes/{key}`.
 * - Writes ScanHistory + AuditLog atomically.
 */
export async function assignItemBarcodeTransaction(
  restaurantId: string,
  input: AssignItemBarcodeInput
): Promise<AssignItemBarcodeResult> {
  if (!restaurantId || !input.itemId) {
    throw new Error('Restaurant and inventory item are required.');
  }

  const normalizedBarcode = normalizeBarcodeValue(input.barcode);
  const validation = validateBarcodeByFormat(normalizedBarcode, input.format);
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid barcode value.');
  }

  if (!canRegisterItemBarcode(input.actorRole, input.actorPermissions)) {
    throw new Error('Permission denied: You are not authorized to assign barcodes.');
  }

  const conversionFactor = Number(input.packageConversionFactor ?? 1);
  if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
    throw new Error('Package conversion value must be greater than 0.');
  }
  const cleanConversionFactor = Number(conversionFactor.toFixed(4));

  const newBarcodeKey = buildBarcodeRegistryKey(normalizedBarcode);
  const itemRef = getTenantDoc(restaurantId, 'items', input.itemId);
  const newLockRef = getTenantDoc(restaurantId, 'barcodes', newBarcodeKey);
  const now = new Date().toISOString();

  class BarcodeValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'BarcodeValidationError';
    }
  }

  let committedResult: AssignItemBarcodeResult | null = null;

  try {
    await runTransaction(db, async (transaction) => {
      // 1. READ PHASE
      const itemSnap = await transaction.get(itemRef);
      if (!itemSnap.exists()) {
        throw new BarcodeValidationError('Inventory item not found.');
      }
      const liveItem = { ...(itemSnap.data() as Item), id: itemSnap.id };
      if (liveItem.restaurantId && liveItem.restaurantId !== restaurantId) {
        throw new BarcodeValidationError('Cross-restaurant inventory access is not allowed.');
      }

      const previousBarcode = normalizeBarcodeValue(liveItem.barcode || '');
      const previousKey = previousBarcode ? buildBarcodeRegistryKey(previousBarcode) : '';
      const isReplacingExistingBarcode =
        Boolean(previousBarcode) && previousKey !== newBarcodeKey;

      if (
        isReplacingExistingBarcode &&
        !canReplaceExistingBarcode(input.actorRole, input.actorPermissions)
      ) {
        throw new BarcodeValidationError(
          'Permission denied: Only Owner or Manager can edit or replace an already-assigned barcode.'
        );
      }

      const newLockSnap = await transaction.get(newLockRef);
      if (newLockSnap.exists()) {
        const existingLock = newLockSnap.data() as BarcodeRegistryEntry;
        if (existingLock.itemId !== input.itemId) {
          throw new BarcodeValidationError(
            `Barcode "${normalizedBarcode}" is already assigned to "${existingLock.itemName}". Duplicate barcodes across items are not allowed.`
          );
        }
      }

      let oldLockRefToDelete: ReturnType<typeof getTenantDoc> | null = null;
      if (isReplacingExistingBarcode && previousKey) {
        const oldRef = getTenantDoc(restaurantId, 'barcodes', previousKey);
        const oldSnap = await transaction.get(oldRef);
        if (oldSnap.exists()) {
          const oldData = oldSnap.data() as BarcodeRegistryEntry;
          if (oldData.itemId === input.itemId) {
            oldLockRefToDelete = oldRef;
          }
        }
      }

      // 2. WRITE PHASE
      const cleanPackUnit =
        String(input.packageUnitLabel || '').trim() ||
        liveItem.packageUnitLabel ||
        liveItem.unit ||
        'packet';
      const internalItemCode =
        String(input.internalItemCode || liveItem.internalItemCode || '').trim() ||
        generateInternalItemCode(liveItem.name);

      if (oldLockRefToDelete) {
        transaction.delete(oldLockRefToDelete);
      }

      const lockDoc: BarcodeRegistryEntry = {
        key: newBarcodeKey,
        barcode: normalizedBarcode,
        format: input.format,
        itemId: liveItem.id,
        itemName: liveItem.name,
        packageUnitLabel: cleanPackUnit,
        conversionFactor: cleanConversionFactor,
        isPrimary: true,
        restaurantId,
        assignedByUid: input.actorUid,
        assignedByName: input.actorName,
        createdAt: newLockSnap.exists()
          ? (newLockSnap.data() as BarcodeRegistryEntry).createdAt || now
          : now,
        updatedAt: now,
      };
      transaction.set(newLockRef, lockDoc);

      transaction.update(itemRef, {
        barcode: normalizedBarcode,
        barcodeFormat: input.format,
        internalItemCode,
        packageUnitLabel: cleanPackUnit,
        packageConversionFactor: cleanConversionFactor,
        barcodeAssignedAt: now,
        barcodeAssignedByUid: input.actorUid,
        barcodeAssignedByName: input.actorName,
        updatedAt: now,
      });

      const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
      const scanRecord: ScanHistoryRecord = {
        id: scanRef.id,
        restaurantId,
        itemId: liveItem.id,
        itemName: liveItem.name,
        barcode: normalizedBarcode,
        barcodeFormat: input.format,
        scannedQuantity: 1,
        packageUnitLabel: cleanPackUnit,
        conversionFactor: cleanConversionFactor,
        convertedStockQuantity: cleanConversionFactor,
        stockUnit: liveItem.unit,
        transactionType: isReplacingExistingBarcode ? 'BARCODE_UPDATED' : 'BARCODE_ASSIGNED',
        transactionStatus: 'SUCCESS',
        referenceId: liveItem.id,
        referenceNumber: internalItemCode,
        scannedByUid: input.actorUid,
        scannedByName: input.actorName,
        ...(input.actorRole ? { scannedByRole: input.actorRole } : {}),
        notes: isReplacingExistingBarcode
          ? `Replaced barcode "${previousBarcode}" -> "${normalizedBarcode}" (${input.format})`
          : `Assigned barcode "${normalizedBarcode}" (${input.format}) | 1 ${cleanPackUnit} = ${cleanConversionFactor} ${liveItem.unit}`,
        createdAt: now,
      };
      transaction.set(scanRef, scanRecord);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: input.actorUid,
        actorName: input.actorName,
        ...(input.actorRole ? { actorRole: input.actorRole } : {}),
        action: isReplacingExistingBarcode ? 'ITEM_BARCODE_REPLACED' : 'ITEM_BARCODE_ASSIGNED',
        entity: 'Item',
        entityId: liveItem.id,
        details: `${
          isReplacingExistingBarcode ? 'Replaced' : 'Assigned'
        } ${input.format} barcode "${normalizedBarcode}" on "${liveItem.name}" (1 ${cleanPackUnit} = ${cleanConversionFactor} ${liveItem.unit})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);

      committedResult = {
        itemId: liveItem.id,
        itemName: liveItem.name,
        barcode: normalizedBarcode,
        format: input.format,
        internalItemCode,
        packageUnitLabel: cleanPackUnit,
        packageConversionFactor: cleanConversionFactor,
        wasReplacement: isReplacingExistingBarcode,
      };
    });

    if (!committedResult) {
      throw new Error('Failed to save barcode details.');
    }
    return committedResult;
  } catch (err) {
    if (err instanceof BarcodeValidationError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/items/${input.itemId}`);
  }
}

export interface CreateBarcodeInventoryItemInput {
  name: string;
  category: string;
  unit: string;
  departmentId?: string;
  departmentName?: string;
  primaryVendorId?: string;
  primaryVendorName?: string;
  barcode: string;
  barcodeFormat: BarcodeFormat;
  internalItemCode?: string;
  packageUnitLabel?: string;
  packageConversionFactor?: number;
  scannedOpeningPacks: number;
  unitRate: number;
  minimumStock?: number;
  maximumStock?: number;
  actorUid: string;
  actorName: string;
  actorRole?: UserRole;
  actorPermissions?: CustomPermissionsMap | null;
}

export interface CreateBarcodeInventoryItemResult {
  item: Item;
  openingStockAdded: number;
}

/**
 * Registers a brand-new inventory item from an unknown scanned barcode in Current Stock,
 * claims its unique barcode lock atomically, and posts optional opening/received stock.
 */
export async function createBarcodeInventoryItemTransaction(
  restaurantId: string,
  input: CreateBarcodeInventoryItemInput
): Promise<CreateBarcodeInventoryItemResult> {
  if (!restaurantId) {
    throw new Error('Active restaurant context is required.');
  }
  if (!canRegisterItemBarcode(input.actorRole, input.actorPermissions)) {
    throw new Error('Permission denied: You are not allowed to register inventory items/barcodes.');
  }

  const trimmedName = String(input.name || '').trim();
  const trimmedUnit = String(input.unit || '').trim() || 'Pcs';
  if (!trimmedName || trimmedName.length > 150) {
    throw new Error('Please enter a valid item name (1–150 characters).');
  }

  const normalizedBarcode = normalizeBarcodeValue(input.barcode);
  const validation = validateBarcodeByFormat(normalizedBarcode, input.barcodeFormat);
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid barcode.');
  }

  const convFactor = Number(input.packageConversionFactor ?? 1);
  if (!Number.isFinite(convFactor) || convFactor <= 0) {
    throw new Error('Package conversion value must be greater than 0.');
  }
  const cleanConvFactor = Number(convFactor.toFixed(4));
  const packUnit = String(input.packageUnitLabel || '').trim() || trimmedUnit;
  const scannedPacks = Math.max(0, Number(input.scannedOpeningPacks) || 0);
  const openingStock = computeConvertedStockQuantity(scannedPacks, cleanConvFactor);
  const unitRate = Math.max(0, Number(Number(input.unitRate || 0).toFixed(2)));

  // Pre-check item name uniqueness
  const itemsSnap = await getDocs(getTenantCol(restaurantId, 'items'));
  const normalizedTargetName = trimmedName.toLowerCase().replace(/\s+/g, ' ');
  itemsSnap.forEach((d) => {
    const existing = d.data() as Item;
    const existingName = String(existing.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (existingName && existingName === normalizedTargetName) {
      throw new Error(
        `Inventory item "${existing.name}" already exists. Assign the barcode to the existing item instead of creating a duplicate.`
      );
    }
  });

  const newItemRef = doc(getTenantCol(restaurantId, 'items'));
  const barcodeKey = buildBarcodeRegistryKey(normalizedBarcode);
  const lockRef = getTenantDoc(restaurantId, 'barcodes', barcodeKey);
  const now = new Date().toISOString();
  const internalItemCode =
    String(input.internalItemCode || '').trim() || generateInternalItemCode(trimmedName);

  class CreateBarcodeItemError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'CreateBarcodeItemError';
    }
  }

  let createdItem: Item | null = null;

  try {
    await runTransaction(db, async (transaction) => {
      const lockSnap = await transaction.get(lockRef);
      if (lockSnap.exists()) {
        const conflict = lockSnap.data() as BarcodeRegistryEntry;
        throw new CreateBarcodeItemError(
          `Barcode "${normalizedBarcode}" is already assigned to "${conflict.itemName}".`
        );
      }

      const minStock = Math.max(0, Number(input.minimumStock) || 0);
      const maxStock = Math.max(0, Number(input.maximumStock) || 0);

      const newItem: Item = {
        id: newItemRef.id,
        name: trimmedName,
        category: String(input.category || '').trim() || 'General',
        unit: trimmedUnit,
        departmentId: input.departmentId || '',
        departmentName: input.departmentName || '',
        primaryVendorId: input.primaryVendorId || '',
        primaryVendorName: input.primaryVendorName || '',
        currentStock: openingStock,
        minimumStock: minStock,
        maximumStock: maxStock,
        targetStockDays: 5,
        currentItemRate: unitRate,
        lastPurchaseRate: unitRate,
        averageStockRate: unitRate,
        taxPercent: 0,
        reorderLevel: minStock,
        barcode: normalizedBarcode,
        barcodeFormat: input.barcodeFormat,
        internalItemCode,
        packageUnitLabel: packUnit,
        packageConversionFactor: cleanConvFactor,
        barcodeAssignedAt: now,
        barcodeAssignedByUid: input.actorUid,
        barcodeAssignedByName: input.actorName,
        status: 'active',
        restaurantId,
        updatedAt: now,
      };
      transaction.set(newItemRef, newItem);

      const lockDoc: BarcodeRegistryEntry = {
        key: barcodeKey,
        barcode: normalizedBarcode,
        format: input.barcodeFormat,
        itemId: newItemRef.id,
        itemName: trimmedName,
        packageUnitLabel: packUnit,
        conversionFactor: cleanConvFactor,
        isPrimary: true,
        restaurantId,
        assignedByUid: input.actorUid,
        assignedByName: input.actorName,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(lockRef, lockDoc);

      if (openingStock > 0) {
        const txnRef = doc(getTenantCol(restaurantId, 'stockTransactions'));
        const txn: StockTransaction = {
          id: txnRef.id,
          itemId: newItemRef.id,
          itemName: trimmedName,
          unit: trimmedUnit,
          type: 'PURCHASE_RECEIVE',
          quantity: openingStock,
          previousStock: 0,
          newStock: openingStock,
          rate: unitRate,
          value: Number((openingStock * unitRate).toFixed(2)),
          actorUid: input.actorUid,
          actorName: input.actorName,
          referenceId: newItemRef.id,
          reason: `Barcode registration & initial stock (${scannedPacks} ${packUnit} × ${cleanConvFactor} = ${openingStock} ${trimmedUnit})`,
          restaurantId,
          createdAt: now,
        };
        transaction.set(txnRef, txn);
      }

      const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
      const scanRecord: ScanHistoryRecord = {
        id: scanRef.id,
        restaurantId,
        itemId: newItemRef.id,
        itemName: trimmedName,
        barcode: normalizedBarcode,
        barcodeFormat: input.barcodeFormat,
        scannedQuantity: scannedPacks > 0 ? scannedPacks : 1,
        packageUnitLabel: packUnit,
        conversionFactor: cleanConvFactor,
        convertedStockQuantity: openingStock,
        stockUnit: trimmedUnit,
        transactionType: openingStock > 0 ? 'STOCK_IN' : 'BARCODE_ASSIGNED',
        transactionStatus: 'SUCCESS',
        referenceId: newItemRef.id,
        referenceNumber: internalItemCode,
        scannedByUid: input.actorUid,
        scannedByName: input.actorName,
        ...(input.actorRole ? { scannedByRole: input.actorRole } : {}),
        notes:
          openingStock > 0
            ? `Registered new barcoded item & added ${openingStock} ${trimmedUnit} (${scannedPacks} ${packUnit})`
            : `Registered new barcoded item (${internalItemCode})`,
        createdAt: now,
      };
      transaction.set(scanRef, scanRecord);

      const auditRef = doc(getTenantCol(restaurantId, 'auditLogs'));
      const audit: AuditLog = {
        id: auditRef.id,
        actorUid: input.actorUid,
        actorName: input.actorName,
        ...(input.actorRole ? { actorRole: input.actorRole } : {}),
        action: 'BARCODE_ITEM_CREATED',
        entity: 'Item',
        entityId: newItemRef.id,
        details: `Registered new item "${trimmedName}" with ${input.barcodeFormat} barcode "${normalizedBarcode}" (${openingStock} ${trimmedUnit})`,
        restaurantId,
        createdAt: now,
      };
      transaction.set(auditRef, audit);

      createdItem = newItem;
    });

    if (!createdItem) {
      throw new Error('Failed to create inventory item.');
    }

    return { item: createdItem, openingStockAdded: openingStock };
  } catch (err) {
    if (err instanceof CreateBarcodeItemError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/items`);
  }
}

export async function recordScanHistoryEvent(
  restaurantId: string,
  payload: {
    itemId: string;
    itemName: string;
    barcode: string;
    barcodeFormat: BarcodeFormat;
    scannedQuantity: number;
    packageUnitLabel: string;
    conversionFactor: number;
    convertedStockQuantity: number;
    stockUnit: string;
    transactionType: ScanTransactionType;
    transactionStatus: ScanTransactionStatus;
    departmentId?: string;
    departmentName?: string;
    referenceId?: string;
    referenceNumber?: string;
    scannedByUid: string;
    scannedByName: string;
    scannedByRole?: UserRole;
    notes?: string;
  }
): Promise<void> {
  try {
    const scanRef = doc(getTenantCol(restaurantId, 'scanHistory'));
    const record: ScanHistoryRecord = {
      id: scanRef.id,
      restaurantId,
      itemId: payload.itemId || 'unknown',
      itemName: payload.itemName || 'Unknown Barcode',
      barcode: normalizeBarcodeValue(payload.barcode) || 'UNKNOWN',
      barcodeFormat: payload.barcodeFormat,
      scannedQuantity: Math.max(1, Number(payload.scannedQuantity) || 1),
      packageUnitLabel: payload.packageUnitLabel || payload.stockUnit || 'unit',
      conversionFactor: Math.max(0.001, Number(payload.conversionFactor) || 1),
      convertedStockQuantity: Math.max(0, Number(payload.convertedStockQuantity) || 0),
      stockUnit: payload.stockUnit || 'unit',
      transactionType: payload.transactionType,
      transactionStatus: payload.transactionStatus,
      ...(payload.departmentId ? { departmentId: payload.departmentId } : {}),
      ...(payload.departmentName ? { departmentName: payload.departmentName } : {}),
      ...(payload.referenceId ? { referenceId: payload.referenceId } : {}),
      ...(payload.referenceNumber ? { referenceNumber: payload.referenceNumber } : {}),
      scannedByUid: payload.scannedByUid,
      scannedByName: payload.scannedByName,
      ...(payload.scannedByRole ? { scannedByRole: payload.scannedByRole } : {}),
      ...(payload.notes ? { notes: payload.notes } : {}),
      createdAt: new Date().toISOString(),
    };
    await setDoc(scanRef, record);
  } catch (err) {
    console.warn('Non-fatal scanHistory write warning:', err);
  }
}

export function subscribeToScanHistory(
  restaurantId: string,
  callback: (records: ScanHistoryRecord[]) => void,
  maxRecords: number = 250
) {
  const q = query(
    getTenantCol(restaurantId, 'scanHistory'),
    orderBy('createdAt', 'desc'),
    limit(maxRecords)
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ ...d.data(), id: d.id } as ScanHistoryRecord));
      callback(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, `restaurants/${restaurantId}/scanHistory`);
    }
  );
}



