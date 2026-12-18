import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fromFirestoreFields, isValidTenantId } from './subscriptionCore.js';
import {
  evaluatePlatformAdminAuthorization,
  toFirestoreFields,
  type FirestoreDocEntry,
} from './adminCore.js';
import { evaluateSubscriptionEntitlement } from '../src/utils/subscriptionEntitlement.js';
import {
  calculateWeightedAverageCost,
  getAuthoritativeAvailableStock,
  getAuthoritativeAverageRate,
} from '../src/services/calculations.js';
import {
  computePoVsInvoiceReconciliation,
  computePurchaseDocumentFromInputs,
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  normalizeDiscountType,
  normalizeRoundOffMode,
  normalizeSupplyType,
  resolveLegacySafeLineTaxDiscount,
  roundCurrency,
  sanitizeHsnSac,
  validatePurchaseLineTaxDiscountInput,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from '../src/utils/purchaseTaxDiscount.js';
import {
  canUserEditDepartmentIssue,
  computeIssueEditPlan,
  type IssueEditLineInput,
} from '../src/utils/issueCorrection.js';
import { hasEffectivePermission } from '../src/utils/rbac.js';
import type {
  BillCorrectionItemDelta,
  BillCorrectionRecord,
  Issue,
  IssueSession,
  Item,
  Purchase,
  PurchaseItemRow,
  PurchaseOrder,
  PurchaseOrderItem,
  PurchaseOrderRevisionEntry,
  PurchaseStockTreatment,
  StockTransaction,
  UserRole,
} from '../src/types/index.js';

export interface ProcurementFirestoreAdapter {
  getDocument: (docPath: string) => Promise<Record<string, any> | null>;
  listCollection: (collectionPath: string) => Promise<FirestoreDocEntry[]>;
  setDocument: (docPath: string, data: Record<string, unknown>, merge?: boolean) => Promise<void>;
  deleteDocument: (docPath: string) => Promise<void>;
}

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig | null {
  const candidates: string[] = [path.resolve(process.cwd(), 'firebase-applet-config.json')];
  try {
    const currentFile = fileURLToPath(import.meta.url);
    candidates.push(path.resolve(path.dirname(currentFile), '..', 'firebase-applet-config.json'));
  } catch {
    // Ignore when import.meta.url is unavailable
  }

  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (raw?.projectId && raw?.apiKey) {
        return {
          projectId: String(raw.projectId),
          apiKey: String(raw.apiKey),
          firestoreDatabaseId: raw.firestoreDatabaseId
            ? String(raw.firestoreDatabaseId)
            : '(default)',
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function round2(n: number): number {
  return Number((Number.isFinite(n) ? n : 0).toFixed(2));
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function sanitizeIdPart(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 48);
}

export function isPurchaseBillLocked(bill: Partial<Purchase> | null | undefined): boolean {
  if (!bill) return false;
  if (bill.isLocked === true) return true;
  if (bill.billStatus === 'LOCKED' || bill.billStatus === 'PARTIALLY_RECEIVED') return true;
  if (bill.source === 'PURCHASE_ORDER') return true;
  if (typeof bill.poId === 'string' && bill.poId.trim().length > 0) return true;
  return false;
}

export function isPurchaseOrderLockedStatus(status: unknown): boolean {
  const normalized = String(status || '').toUpperCase();
  return normalized === 'RECEIVED' || normalized === 'FULFILLED' || normalized === 'CANCELLED';
}

export interface VerifiedProcurementUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

export interface ProcurementCoreDependencies {
  fetchImpl?: typeof fetch;
  verifyFirebaseToken?: (idToken: string) => Promise<VerifiedProcurementUser | null>;
  createFirestoreAdapter?: (idToken: string) => ProcurementFirestoreAdapter;
  nowMs?: () => number;
}

function createRestFirestoreAdapter(
  config: FirebaseAppletConfig,
  idToken: string,
  fetchImpl: typeof fetch
): ProcurementFirestoreAdapter {
  const dbId = config.firestoreDatabaseId || '(default)';
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/${dbId}/documents`;

  return {
    async getDocument(docPath: string): Promise<Record<string, any> | null> {
      const res = await fetchImpl(`${baseUrl}/${docPath}`, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore GET ${docPath} failed (${res.status}): ${text}`);
      }
      const doc = await res.json();
      const id = doc.name ? String(doc.name).split('/').pop() : docPath.split('/').pop();
      return { id, ...fromFirestoreFields(doc.fields || {}) };
    },

    async listCollection(collectionPath: string): Promise<FirestoreDocEntry[]> {
      const results: FirestoreDocEntry[] = [];
      let pageToken: string | undefined;

      do {
        const qs = new URLSearchParams({ pageSize: '200' });
        if (pageToken) qs.set('pageToken', pageToken);
        const res = await fetchImpl(`${baseUrl}/${collectionPath}?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (res.status === 404) return results;
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore LIST ${collectionPath} failed (${res.status}): ${text}`);
        }
        const payload = await res.json();
        const docs: any[] = Array.isArray(payload.documents) ? payload.documents : [];
        for (const doc of docs) {
          const id = String(doc.name || '').split('/').pop() || '';
          results.push({
            id,
            data: { id, ...fromFirestoreFields(doc.fields || {}) },
          });
        }
        pageToken = typeof payload.nextPageToken === 'string' ? payload.nextPageToken : undefined;
      } while (pageToken);

      return results;
    },

    async setDocument(docPath: string, data: Record<string, unknown>, merge = false): Promise<void> {
      let url = `${baseUrl}/${docPath}`;
      if (merge) {
        const keys = Object.keys(data);
        if (keys.length === 0) return;
        const mask = keys
          .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
          .join('&');
        url = `${url}?${mask}`;
      }
      const res = await fetchImpl(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: toFirestoreFields(data) }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore PATCH ${docPath} failed (${res.status}): ${text}`);
      }
    },

    async deleteDocument(docPath: string): Promise<void> {
      const res = await fetchImpl(`${baseUrl}/${docPath}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.status === 404) return;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore DELETE ${docPath} failed (${res.status}): ${text}`);
      }
    },
  };
}

async function defaultVerifyFirebaseToken(
  idToken: string,
  config: FirebaseAppletConfig,
  fetchImpl: typeof fetch
): Promise<VerifiedProcurementUser | null> {
  if (!idToken || idToken.length < 20) return null;
  try {
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user?.localId) return null;
    return {
      uid: String(user.localId),
      email: String(user.email || '').trim().toLowerCase(),
      emailVerified: Boolean(user.emailVerified),
      displayName: String(user.displayName || user.email || 'User').trim(),
    };
  } catch {
    return null;
  }
}

export interface AddPoItemInput {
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

export interface CorrectionItemInput {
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

export function createProcurementCore(deps: ProcurementCoreDependencies = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = deps.nowMs || (() => Date.now());
  const router = express.Router();

  router.use(express.json({ limit: '2mb' }));

  async function authenticateRequest(req: Request): Promise<
    | { ok: true; user: VerifiedProcurementUser; idToken: string; db: ProcurementFirestoreAdapter }
    | { ok: false; status: number; error: string; code: string }
  > {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Missing Authorization Bearer token.' };
    }
    const idToken = match[1].trim();
    const config = loadFirebaseConfig();

    const user = deps.verifyFirebaseToken
      ? await deps.verifyFirebaseToken(idToken)
      : config
      ? await defaultVerifyFirebaseToken(idToken, config, fetchImpl)
      : null;

    if (!user) {
      return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Invalid or expired authentication token.' };
    }

    const db = deps.createFirestoreAdapter
      ? deps.createFirestoreAdapter(idToken)
      : config
      ? createRestFirestoreAdapter(config, idToken, fetchImpl)
      : null;

    if (!db) {
      return { ok: false, status: 500, code: 'CONFIG_ERROR', error: 'Firebase configuration is unavailable.' };
    }

    return { ok: true, user, idToken, db };
  }

  async function resolveTenantContext(
    db: ProcurementFirestoreAdapter,
    restaurantId: string,
    user: VerifiedProcurementUser
  ): Promise<{
    restaurant: Record<string, any> | null;
    member: Record<string, any> | null;
    role: string | null;
    isOwner: boolean;
    isManagerOrOwner: boolean;
    isSuperAdmin: boolean;
    isDeleted: boolean;
    isEntitled: boolean;
  }> {
    const adminDecision = evaluatePlatformAdminAuthorization({
      uid: user.uid,
      email: user.email,
      emailVerified: user.emailVerified,
      customClaims: {},
      idToken: '',
    });
    const isSuperAdmin = adminDecision.authorized;

    const restaurant = await db.getDocument(`restaurants/${restaurantId}`);
    if (!restaurant) {
      return {
        restaurant: null,
        member: null,
        role: null,
        isOwner: false,
        isManagerOrOwner: false,
        isSuperAdmin,
        isDeleted: false,
        isEntitled: false,
      };
    }

    const isDeleted =
      restaurant.isDeleted === true ||
      String(restaurant.accountStatus || '').toUpperCase() === 'DELETED';

    const member = await db.getDocument(`restaurants/${restaurantId}/users/${user.uid}`);
    const isActiveMember =
      Boolean(member) &&
      String(member?.status || 'ACTIVE').toUpperCase() === 'ACTIVE' &&
      member?.isActive !== false &&
      (!member?.restaurantId || member.restaurantId === restaurantId);

    const isRootOwner = restaurant.ownerUid === user.uid;
    const rawRole = isActiveMember
      ? String(member?.role || '').toUpperCase()
      : isRootOwner
      ? 'OWNER'
      : null;

    const isOwner = rawRole === 'OWNER' || isRootOwner;
    const isManagerOrOwner = isOwner || rawRole === 'MANAGER';

    const subDoc = await db.getDocument(`restaurants/${restaurantId}/subscriptions/current`);
    const entitlement = evaluateSubscriptionEntitlement(restaurant as any, subDoc as any, nowMs());

    return {
      restaurant,
      member: isActiveMember ? member : null,
      role: rawRole,
      isOwner,
      isManagerOrOwner,
      isSuperAdmin,
      isDeleted,
      isEntitled: entitlement.isEntitled,
    };
  }

  // ============================================================================
  // 0. POST /validate-bill — Server-Side Authoritative GST, Discount & Total
  //    Validation for Purchase Order, Receive Order, and Purchase Inward
  // ============================================================================
  router.post('/validate-bill', async (req: Request, res: Response) => {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }

      const {
        restaurantId,
        supplyType: rawSupplyType,
        roundOffMode: rawRoundOffMode,
        manualRoundOff,
        poEstimatedTotal,
        vendorInvoiceTotal,
        items: rawItems,
        removedItems: rawRemovedItems,
      } = req.body || {};

      if (!isValidTenantId(restaurantId)) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid restaurantId is required.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({ code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' });
      }
      if (!ctx.role && !ctx.isSuperAdmin) {
        return res.status(403).json({
          code: 'CROSS_TENANT_FORBIDDEN',
          error: 'You do not have access to this restaurant.',
        });
      }
      if (!ctx.isSuperAdmin && !['OWNER', 'MANAGER', 'STOREKEEPER'].includes(String(ctx.role || ''))) {
        return res.status(403).json({
          code: 'FORBIDDEN_ROLE',
          error: 'Insufficient permissions to validate purchase calculations.',
        });
      }

      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return res.status(400).json({
          code: 'EMPTY_ITEMS',
          error: 'At least one item is required for GST and discount calculation.',
        });
      }

      const supplyType: GstSupplyType = normalizeSupplyType(rawSupplyType);
      const roundOffMode: RoundOffMode = normalizeRoundOffMode(rawRoundOffMode);
      const validationErrors: string[] = [];

      const sanitizedInputs = rawItems.map((entry: any, idx: number) => {
        const label = String(entry?.itemName || `Item #${idx + 1}`).trim();
        const lineInput = {
          quantity: Number(entry?.quantity ?? 0),
          rate: Number(entry?.rate ?? 0),
          discountEnabled: Boolean(entry?.discountEnabled),
          discountType: normalizeDiscountType(entry?.discountType),
          discountValue: Number(entry?.discountValue ?? 0),
          gstEnabled: Boolean(entry?.gstEnabled),
          gstPercent: Number(entry?.gstPercent ?? 0),
          hsnSac: sanitizeHsnSac(entry?.hsnSac),
          supplyType,
        };
        const check = validatePurchaseLineTaxDiscountInput(lineInput, label);
        if (!check.valid) {
          validationErrors.push(...check.errors);
        }
        return lineInput;
      });

      if (Array.isArray(rawRemovedItems)) {
        for (let rIdx = 0; rIdx < rawRemovedItems.length; rIdx += 1) {
          const rem = rawRemovedItems[rIdx] || {};
          const reason = String(rem.removalReason || '').trim();
          const itemName = String(rem.itemName || `Removed Item #${rIdx + 1}`).trim();
          if (!reason) {
            validationErrors.push(`${itemName}: Removal reason is required when removing an item from verification.`);
          }
        }
      }

      if (validationErrors.length > 0) {
        return res.status(400).json({
          code: 'CALCULATION_VALIDATION_FAILED',
          error: validationErrors[0],
          errors: validationErrors,
        });
      }

      const { lines, totals } = computePurchaseDocumentFromInputs(sanitizedInputs, {
        supplyType,
        roundOffMode,
        manualRoundOff: Number(manualRoundOff ?? 0),
      });

      const reconciliation =
        poEstimatedTotal !== undefined || vendorInvoiceTotal !== undefined
          ? computePoVsInvoiceReconciliation({
              poEstimatedTotal: Number(poEstimatedTotal ?? 0),
              invoiceTotals: totals,
              enteredVendorInvoiceTotal:
                vendorInvoiceTotal !== undefined ? Number(vendorInvoiceTotal) : undefined,
            })
          : null;

      return res.json({
        ok: true,
        lines,
        totals,
        reconciliation,
      });
    } catch (err) {
      console.error('POST /api/procurement/validate-bill error:', err);
      return res.status(500).json({
        code: 'BILL_VALIDATION_ERROR',
        error: err instanceof Error ? err.message : 'Failed to validate purchase bill calculations.',
      });
    }
  });

  // ============================================================================
  // 1. POST /po-add-items — Add additional items to an existing eligible PO
  //    Allowed roles: OWNER, MANAGER (enforced server-side + Firestore rules)
  //    Eligible PO statuses: DRAFT, SENT, PARTIALLY_RECEIVED (with confirmation)
  //    Blocked statuses: RECEIVED, FULFILLED, CANCELLED
  // ============================================================================
  router.post('/po-add-items', async (req: Request, res: Response) => {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }

      const {
        restaurantId,
        poId,
        items: rawItems,
        confirmPartialPoAddition,
        note,
      } = req.body || {};

      if (!isValidTenantId(restaurantId) || typeof poId !== 'string' || !poId.trim()) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid restaurantId and poId are required.',
        });
      }

      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return res.status(400).json({
          code: 'EMPTY_ITEMS',
          error: 'Select at least one item with quantity greater than 0.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({ code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant account not found or inactive.' });
      }

      if (!ctx.isManagerOrOwner) {
        return res.status(403).json({
          code: 'FORBIDDEN_ROLE',
          error: 'Only authorized Restaurant Owner or Manager users can add items to an existing Purchase Order.',
        });
      }

      if (!ctx.isEntitled) {
        return res.status(402).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Active STOQO subscription or trial is required to update Purchase Orders.',
        });
      }

      const poPath = `restaurants/${restaurantId}/purchaseOrders/${poId.trim()}`;
      const existingPo = (await auth.db.getDocument(poPath)) as PurchaseOrder | null;
      if (!existingPo || (existingPo.restaurantId && existingPo.restaurantId !== restaurantId)) {
        return res.status(404).json({ code: 'PO_NOT_FOUND', error: 'Purchase Order not found.' });
      }

      const currentStatus = String(existingPo.status || 'DRAFT').toUpperCase();
      if (currentStatus === 'RECEIVED' || currentStatus === 'FULFILLED') {
        return res.status(409).json({
          code: 'PO_LOCKED_RECEIVED',
          error: 'This Purchase Order is fully received and locked. Create a New PO for additional items.',
        });
      }

      if (currentStatus === 'CANCELLED') {
        return res.status(409).json({
          code: 'PO_CANCELLED',
          error: 'Cannot add items to a cancelled Purchase Order.',
        });
      }

      if (currentStatus === 'PARTIALLY_RECEIVED' && confirmPartialPoAddition !== true) {
        return res.status(409).json({
          code: 'PARTIAL_PO_CONFIRMATION_REQUIRED',
          error: 'Explicit confirmation is required before adding new items to a partially received Purchase Order.',
        });
      }

      // Validate and sanitize incoming items + enforce strict vendor isolation
      const validatedInputs: AddPoItemInput[] = [];
      const mismatchedVendorItems: Array<{ itemId: string; itemName: string; primaryVendorId: string }> = [];

      for (let i = 0; i < rawItems.length; i++) {
        const entry = rawItems[i] || {};
        const itemName = String(entry.itemName || '').trim();
        const unit = String(entry.unit || '').trim() || 'Unit';
        const orderedQty = Number(entry.orderedQty);
        const estimatedRate = Number(entry.estimatedRate ?? 0);
        const isCustomItem = Boolean(entry.isCustomItem);
        const itemId = isCustomItem
          ? String(entry.itemId || '').trim() || `custom_po_${Date.now()}_${i + 1}`
          : String(entry.itemId || '').trim();

        if (!itemName) {
          return res.status(400).json({ code: 'INVALID_ITEM', error: 'Every item must have a valid item name.' });
        }
        if (!Number.isFinite(orderedQty) || orderedQty <= 0) {
          return res.status(400).json({
            code: 'INVALID_QUANTITY',
            error: `Quantity for "${itemName}" must be greater than 0.`,
          });
        }
        if (!Number.isFinite(estimatedRate) || estimatedRate < 0) {
          return res.status(400).json({
            code: 'INVALID_RATE',
            error: `Rate for "${itemName}" cannot be negative.`,
          });
        }

        if (!isCustomItem && itemId) {
          const itemDoc = (await auth.db.getDocument(
            `restaurants/${restaurantId}/items/${itemId}`
          )) as Item | null;
          const authoritativeVendorId = String(
            itemDoc?.primaryVendorId || entry.primaryVendorId || ''
          ).trim();
          if (authoritativeVendorId && authoritativeVendorId !== existingPo.vendorId) {
            mismatchedVendorItems.push({
              itemId,
              itemName: itemDoc?.name || itemName,
              primaryVendorId: authoritativeVendorId,
            });
            continue;
          }
        }

        const lineCheck = validatePurchaseLineTaxDiscountInput(
          {
            quantity: orderedQty,
            rate: estimatedRate,
            discountEnabled: Boolean(entry.discountEnabled),
            discountType: normalizeDiscountType(entry.discountType),
            discountValue: Number(entry.discountValue ?? 0),
            gstEnabled: Boolean(entry.gstEnabled),
            gstPercent: Number(entry.gstPercent ?? 0),
            hsnSac: sanitizeHsnSac(entry.hsnSac),
            supplyType: normalizeSupplyType(existingPo.supplyType),
          },
          itemName
        );
        if (!lineCheck.valid) {
          return res.status(400).json({
            code: 'INVALID_TAX_DISCOUNT',
            error: lineCheck.errors[0],
          });
        }

        validatedInputs.push({
          itemId,
          itemName,
          unit,
          orderedQty: round2(orderedQty),
          estimatedRate: round2(estimatedRate),
          hsnSac: sanitizeHsnSac(entry.hsnSac),
          discountEnabled: Boolean(entry.discountEnabled),
          discountType: normalizeDiscountType(entry.discountType),
          discountValue: Number(entry.discountValue ?? 0),
          gstEnabled: Boolean(entry.gstEnabled),
          gstPercent: Number(entry.gstPercent ?? 0),
          isCustomItem,
          category: String(entry.category || '').trim() || undefined,
        });
      }

      if (mismatchedVendorItems.length > 0) {
        return res.status(400).json({
          code: 'VENDOR_MISMATCH',
          error:
            'One or more selected items belong to a different primary vendor. Create a separate PO for those vendors instead of mixing vendors on the same PO.',
          mismatchedItems: mismatchedVendorItems,
        });
      }

      const nowIso = new Date(nowMs()).toISOString();
      const actorName = String(ctx.member?.name || auth.user.displayName || auth.user.email || 'Manager').trim();
      const poSupplyType: GstSupplyType = normalizeSupplyType(existingPo.supplyType);
      const poRoundOffMode: RoundOffMode = existingPo.roundOffMode
        ? normalizeRoundOffMode(existingPo.roundOffMode)
        : 'NONE';

      // Clone existing items preserving ALL original items, quantities, and received quantities
      const existingItems: PurchaseOrderItem[] = Array.isArray(existingPo.items)
        ? existingPo.items.map((it) => ({ ...it }))
        : [];

      const revisionAddedItems: PurchaseOrderRevisionEntry['items'] = [];

      for (const addItem of validatedInputs) {
        const addedCalc = computePurchaseLineTaxDiscount({
          quantity: addItem.orderedQty,
          rate: addItem.estimatedRate,
          discountEnabled: addItem.discountEnabled,
          discountType: addItem.discountType,
          discountValue: addItem.discountValue,
          gstEnabled: addItem.gstEnabled,
          gstPercent: addItem.gstPercent,
          hsnSac: addItem.hsnSac,
          supplyType: poSupplyType,
        });

        revisionAddedItems.push({
          itemId: addItem.itemId || '',
          itemName: addItem.itemName,
          unit: addItem.unit,
          orderedQty: addItem.orderedQty,
          estimatedRate: addItem.estimatedRate,
          estimatedAmount: addedCalc.finalAmount,
          ...(addedCalc.hsnSac ? { hsnSac: addedCalc.hsnSac } : {}),
          discountEnabled: addedCalc.discountEnabled,
          discountType: addedCalc.discountType,
          discountValue: addedCalc.discountValue,
          discountAmount: addedCalc.discountAmount,
          taxableAmount: addedCalc.taxableAmount,
          gstEnabled: addedCalc.gstEnabled,
          gstPercent: addedCalc.gstPercent,
          gstAmount: addedCalc.gstAmount,
          isCustomItem: addItem.isCustomItem || false,
        });

        // If the exact inventory item is already on the PO (non-custom), increment its orderedQty
        // while preserving any previously received quantity and marking it as updated after creation.
        const existingIdx = !addItem.isCustomItem
          ? existingItems.findIndex((row) => row.itemId && row.itemId === addItem.itemId)
          : -1;

        if (existingIdx >= 0) {
          const prev = existingItems[existingIdx];
          const prevOrdered = Number(prev.orderedQty ?? prev.recommendedQuantity ?? 0);
          const prevReceived = Number(prev.receivedQty ?? prev.previouslyReceivedQty ?? 0);
          const newOrderedQty = round2(prevOrdered + addItem.orderedQty);
          const rateToUse =
            addItem.estimatedRate > 0 ? addItem.estimatedRate : Number(prev.estimatedRate || 0);
          const mergedCalc = computePurchaseLineTaxDiscount({
            quantity: newOrderedQty,
            rate: rateToUse,
            discountEnabled: addItem.discountEnabled ?? prev.discountEnabled,
            discountType: addItem.discountType ?? prev.discountType,
            discountValue:
              addItem.discountEnabled !== undefined
                ? addItem.discountValue
                : prev.discountValue,
            gstEnabled: addItem.gstEnabled ?? prev.gstEnabled,
            gstPercent:
              addItem.gstEnabled !== undefined ? addItem.gstPercent : prev.gstPercent,
            hsnSac: addItem.hsnSac || prev.hsnSac,
            supplyType: poSupplyType,
          });

          existingItems[existingIdx] = {
            ...prev,
            orderedQty: newOrderedQty,
            recommendedQuantity: newOrderedQty,
            estimatedRate: rateToUse,
            estimatedAmount: mergedCalc.finalAmount,
            hsnSac: mergedCalc.hsnSac,
            grossAmount: mergedCalc.grossAmount,
            discountEnabled: mergedCalc.discountEnabled,
            discountType: mergedCalc.discountType,
            discountValue: mergedCalc.discountValue,
            discountAmount: mergedCalc.discountAmount,
            taxableAmount: mergedCalc.taxableAmount,
            gstEnabled: mergedCalc.gstEnabled,
            gstPercent: mergedCalc.gstPercent,
            supplyType: poSupplyType,
            cgstPercent: mergedCalc.cgstPercent,
            sgstPercent: mergedCalc.sgstPercent,
            igstPercent: mergedCalc.igstPercent,
            cgstAmount: mergedCalc.cgstAmount,
            sgstAmount: mergedCalc.sgstAmount,
            igstAmount: mergedCalc.igstAmount,
            gstAmount: mergedCalc.gstAmount,
            finalAmount: mergedCalc.finalAmount,
            missingQty:
              currentStatus === 'PARTIALLY_RECEIVED'
                ? round2(Math.max(0, newOrderedQty - prevReceived))
                : prev.missingQty,
            itemStatus:
              currentStatus === 'PARTIALLY_RECEIVED' && prevReceived > 0 && prevReceived < newOrderedQty
                ? 'PARTIALLY_RECEIVED'
                : prev.itemStatus,
            isAddedAfterCreation: true,
            addedAt: nowIso,
            addedByUid: auth.user.uid,
            addedByName: actorName,
          };
        } else {
          const newRow: PurchaseOrderItem = {
            itemId: addItem.itemId || `custom_po_${Date.now()}`,
            itemName: addItem.itemName,
            unit: addItem.unit,
            orderedQty: addItem.orderedQty,
            recommendedQuantity: addItem.orderedQty,
            estimatedRate: addItem.estimatedRate,
            estimatedAmount: addedCalc.finalAmount,
            hsnSac: addedCalc.hsnSac,
            grossAmount: addedCalc.grossAmount,
            discountEnabled: addedCalc.discountEnabled,
            discountType: addedCalc.discountType,
            discountValue: addedCalc.discountValue,
            discountAmount: addedCalc.discountAmount,
            taxableAmount: addedCalc.taxableAmount,
            gstEnabled: addedCalc.gstEnabled,
            gstPercent: addedCalc.gstPercent,
            supplyType: poSupplyType,
            cgstPercent: addedCalc.cgstPercent,
            sgstPercent: addedCalc.sgstPercent,
            igstPercent: addedCalc.igstPercent,
            cgstAmount: addedCalc.cgstAmount,
            sgstAmount: addedCalc.sgstAmount,
            igstAmount: addedCalc.igstAmount,
            gstAmount: addedCalc.gstAmount,
            finalAmount: addedCalc.finalAmount,
            receivedQty: 0,
            previouslyReceivedQty: 0,
            missingQty: currentStatus === 'PARTIALLY_RECEIVED' ? addItem.orderedQty : 0,
            isAddedAfterCreation: true,
            addedAt: nowIso,
            addedByUid: auth.user.uid,
            addedByName: actorName,
            isCustomItem: Boolean(addItem.isCustomItem),
            stockTreatment: addItem.isCustomItem ? 'BILL_RECORD_ONLY' : 'ADD_TO_INVENTORY',
            ...(addItem.category ? { category: addItem.category } : {}),
          };
          existingItems.push(newRow);
        }
      }

      const computedPoLines = existingItems.map((row) =>
        resolveLegacySafeLineTaxDiscount(
          {
            orderedQty: Number(row.orderedQty ?? row.recommendedQuantity ?? 0),
            estimatedRate: Number(row.estimatedRate ?? 0),
            estimatedAmount: row.estimatedAmount,
            grossAmount: row.grossAmount,
            discountEnabled: row.discountEnabled,
            discountType: row.discountType,
            discountValue: row.discountValue,
            discountAmount: row.discountAmount,
            taxableAmount: row.taxableAmount,
            gstEnabled: row.gstEnabled,
            gstPercent: row.gstPercent,
            cgstPercent: row.cgstPercent,
            sgstPercent: row.sgstPercent,
            igstPercent: row.igstPercent,
            cgstAmount: row.cgstAmount,
            sgstAmount: row.sgstAmount,
            igstAmount: row.igstAmount,
            gstAmount: row.gstAmount,
            finalAmount: row.finalAmount,
            hsnSac: row.hsnSac,
            supplyType: poSupplyType,
          },
          poSupplyType
        )
      );
      const poTotals = computePurchaseDocumentTotals(computedPoLines, {
        supplyType: poSupplyType,
        roundOffMode: poRoundOffMode,
        manualRoundOff: Number(existingPo.roundOff ?? 0),
      });
      const recalculatedEstimatedTotal = poTotals.finalTotal;

      const addedEstimatedAmount = round2(
        revisionAddedItems.reduce((sum, row) => sum + row.estimatedAmount, 0)
      );

      const revisionEntry: PurchaseOrderRevisionEntry = {
        id: `rev_${nowMs()}_${sha256Hex(`${poId}:${nowIso}`).slice(0, 8)}`,
        addedAt: nowIso,
        addedByUid: auth.user.uid,
        addedByName: actorName,
        addedByRole: ctx.role || 'MANAGER',
        poStatusAtAddition: existingPo.status,
        itemsAddedCount: revisionAddedItems.length,
        addedEstimatedAmount,
        items: revisionAddedItems,
        ...(typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 240) } : {}),
      };

      const updatedRevisionHistory = [
        ...(Array.isArray(existingPo.revisionHistory) ? existingPo.revisionHistory : []),
        revisionEntry,
      ];

      const shouldFlagWhatsAppUpdate =
        currentStatus === 'SENT' || currentStatus === 'PARTIALLY_RECEIVED';

      const poPatch: Record<string, unknown> = {
        items: existingItems,
        itemCount: existingItems.length,
        supplyType: poSupplyType,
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
        estimatedTotal: recalculatedEstimatedTotal,
        totalEstimatedAmount: recalculatedEstimatedTotal,
        revisionHistory: updatedRevisionHistory,
        lastItemsAddedAt: nowIso,
        lastItemsAddedByUid: auth.user.uid,
        lastItemsAddedByName: actorName,
        hasPendingWhatsAppUpdate: shouldFlagWhatsAppUpdate
          ? true
          : Boolean(existingPo.hasPendingWhatsAppUpdate),
        updatedAt: nowIso,
      };

      await auth.db.setDocument(poPath, poPatch, true);

      const auditId = `audit_poadd_${nowMs()}_${sha256Hex(`${poId}:${auth.user.uid}`).slice(0, 8)}`;
      await auth.db.setDocument(`restaurants/${restaurantId}/auditLogs/${auditId}`, {
        id: auditId,
        actorUid: auth.user.uid,
        actorName,
        actorRole: ctx.role || 'MANAGER',
        action: 'PURCHASE_ORDER_ITEMS_ADDED',
        entity: 'PurchaseOrder',
        entityId: existingPo.id,
        details: `Added ${revisionAddedItems.length} item(s) to PO #${existingPo.poNumber} (${currentStatus}) for ${existingPo.vendorName}: ${revisionAddedItems
          .map((it) => `${it.itemName} (+${it.orderedQty} ${it.unit})`)
          .join(', ')}. Updated estimated total: ₹${recalculatedEstimatedTotal.toFixed(2)}.`,
        restaurantId,
        createdAt: nowIso,
      });

      return res.json({
        ok: true,
        purchaseOrder: {
          ...existingPo,
          ...poPatch,
        },
        revision: revisionEntry,
      });
    } catch (err) {
      console.error('POST /api/procurement/po-add-items error:', err);
      return res.status(500).json({
        code: 'PO_UPDATE_FAILED',
        error: err instanceof Error ? err.message : 'Failed to add items to Purchase Order.',
      });
    }
  });

  // ============================================================================
  // 2. Direct Bill Edit / Update / Delete Guard (Strict Backend Lock Enforcement)
  // ============================================================================
  async function handleDirectBillMutation(req: Request, res: Response) {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }

      const restaurantId = String(req.body?.restaurantId || req.query?.restaurantId || '').trim();
      const billId = String(req.params.billId || req.body?.billId || '').trim();

      if (!isValidTenantId(restaurantId) || !billId) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid restaurantId and billId are required.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({ code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' });
      }

      if (!ctx.role && !ctx.isSuperAdmin) {
        return res.status(403).json({
          code: 'CROSS_TENANT_FORBIDDEN',
          error: 'You do not have access to this restaurant.',
        });
      }

      const bill = (await auth.db.getDocument(
        `restaurants/${restaurantId}/purchases/${billId}`
      )) as Purchase | null;

      if (!bill || (bill.restaurantId && bill.restaurantId !== restaurantId)) {
        return res.status(404).json({ code: 'BILL_NOT_FOUND', error: 'Purchase bill not found.' });
      }

      if (isPurchaseBillLocked(bill)) {
        const nowIso = new Date(nowMs()).toISOString();
        const auditId = `audit_lockblk_${nowMs()}_${sha256Hex(`${billId}:${auth.user.uid}`).slice(0, 8)}`;
        await auth.db
          .setDocument(`restaurants/${restaurantId}/auditLogs/${auditId}`, {
            id: auditId,
            actorUid: auth.user.uid,
            actorName: String(ctx.member?.name || auth.user.displayName || auth.user.email || 'User'),
            actorRole: ctx.isSuperAdmin ? 'SUPER_ADMIN' : ctx.role || 'UNKNOWN',
            action: 'BLOCKED_LOCKED_BILL_MODIFICATION',
            entity: 'Purchase',
            entityId: bill.id,
            details: `Blocked direct ${req.method} attempt on locked bill #${bill.billNumber}.`,
            restaurantId,
            createdAt: nowIso,
          })
          .catch(() => {});

        return res.status(403).json({
          code: 'BILL_LOCKED',
          error:
            'This received bill is locked and cannot be edited or deleted directly. Use the authorized Bill Correction workflow (Owner or STOQO Super Admin only).',
        });
      }

      return res.status(403).json({
        code: 'DIRECT_BILL_EDIT_DISABLED',
        error: 'Direct bill mutation is disabled. Use authorized workflows.',
      });
    } catch (err) {
      console.error('Direct bill mutation guard error:', err);
      return res.status(500).json({
        code: 'BILL_GUARD_ERROR',
        error: err instanceof Error ? err.message : 'Failed to verify bill lock status.',
      });
    }
  }

  router.put('/bills/:billId', handleDirectBillMutation);
  router.patch('/bills/:billId', handleDirectBillMutation);
  router.delete('/bills/:billId', handleDirectBillMutation);
  // Also support flat action path for serverless /api/procurement/bill-edit
  router.post('/bill-edit', handleDirectBillMutation);
  router.post('/bill-delete', handleDirectBillMutation);

  // ============================================================================
  // 3. POST /bill-corrections — Authorized Post-Receiving Correction Workflow
  //    Allowed roles: Restaurant OWNER or STOQO SUPER ADMIN ONLY
  //    - Never overwrites original bill items, billNumber, billDate, vendor, or original amount
  //    - Creates immutable BillCorrectionRecord with mandatory reason & actor audit
  //    - Idempotent via deterministic correctionId (prevents duplicate stock adjustments)
  //    - Adjusts stock via separate BILL_CORRECTION_ADJUSTMENT stockTransaction
  //    - Adjusts vendor balance safely when differenceAmount !== 0
  // ============================================================================
  router.post('/bill-corrections', async (req: Request, res: Response) => {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }

      const {
        restaurantId,
        billId,
        correctedItems: rawCorrectedItems,
        supplyType: rawSupplyType,
        roundOffMode: rawRoundOffMode,
        manualRoundOff,
        correctionReason: rawReason,
        confirmCorrection,
        idempotencyKey: rawIdempotencyKey,
      } = req.body || {};

      if (!isValidTenantId(restaurantId) || typeof billId !== 'string' || !billId.trim()) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid restaurantId and billId are required.',
        });
      }

      const correctionReason = String(rawReason || '').trim();
      if (correctionReason.length < 5 || correctionReason.length > 500) {
        return res.status(400).json({
          code: 'REASON_REQUIRED',
          error: 'A clear correction reason (5 to 500 characters) is mandatory.',
        });
      }

      if (confirmCorrection !== true) {
        return res.status(400).json({
          code: 'CONFIRMATION_REQUIRED',
          error: 'Explicit confirmation is required before applying a bill correction.',
        });
      }

      const idempotencyKey = String(rawIdempotencyKey || '').trim();
      if (idempotencyKey.length < 6 || idempotencyKey.length > 120) {
        return res.status(400).json({
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          error: 'A valid idempotencyKey is required to prevent duplicate corrections.',
        });
      }

      if (!Array.isArray(rawCorrectedItems) || rawCorrectedItems.length === 0) {
        return res.status(400).json({
          code: 'CORRECTION_ITEMS_REQUIRED',
          error: 'At least one corrected bill item must be provided.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({ code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' });
      }

      // STRICT RBAC: ONLY Restaurant OWNER or STOQO SUPER ADMIN
      if (!ctx.isOwner && !ctx.isSuperAdmin) {
        return res.status(403).json({
          code: 'CORRECTION_FORBIDDEN',
          error:
            'Only an authorized Restaurant Owner or STOQO Super Admin can apply post-receiving corrections to locked bills.',
        });
      }

      // If acting as Restaurant Owner (not Super Admin), require active entitlement
      const actorRole: 'OWNER' | 'SUPER_ADMIN' = ctx.isSuperAdmin && !ctx.isOwner ? 'SUPER_ADMIN' : ctx.isOwner ? 'OWNER' : 'SUPER_ADMIN';
      if (actorRole === 'OWNER' && !ctx.isEntitled) {
        return res.status(402).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Active STOQO subscription or trial is required.',
        });
      }

      // Deterministic correction ID ensures 100% idempotency across retries/double-clicks
      const correctionId = `corr_${sha256Hex(`${restaurantId}:${billId.trim()}:${idempotencyKey}`).slice(0, 24)}`;
      const correctionPath = `restaurants/${restaurantId}/billCorrections/${correctionId}`;

      const existingCorrection = (await auth.db.getDocument(
        correctionPath
      )) as BillCorrectionRecord | null;
      if (existingCorrection) {
        return res.json({
          ok: true,
          idempotentReplay: true,
          correction: existingCorrection,
        });
      }

      const billPath = `restaurants/${restaurantId}/purchases/${billId.trim()}`;
      const bill = (await auth.db.getDocument(billPath)) as Purchase | null;
      if (!bill || (bill.restaurantId && bill.restaurantId !== restaurantId)) {
        return res.status(404).json({ code: 'BILL_NOT_FOUND', error: 'Original purchase bill not found.' });
      }

      const originalItems: PurchaseItemRow[] = Array.isArray(bill.items) ? bill.items : [];
      if (originalItems.length === 0) {
        return res.status(400).json({
          code: 'BILL_HAS_NO_ITEMS',
          error: 'Cannot apply item-level correction because the original bill has no line items.',
        });
      }

      // Determine latest effective items (original bill or most recent prior correction)
      // so sequential corrections compute exact incremental deltas without double-adjusting stock!
      const allCorrectionsEntries = await auth.db.listCollection(
        `restaurants/${restaurantId}/billCorrections`
      );
      const priorCorrectionsForBill = allCorrectionsEntries
        .map((e) => e.data as BillCorrectionRecord)
        .filter((c) => c.originalBillId === bill.id)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      const latestCorrection =
        priorCorrectionsForBill.length > 0
          ? priorCorrectionsForBill[priorCorrectionsForBill.length - 1]
          : null;

      const baselineItems: PurchaseItemRow[] =
        latestCorrection && Array.isArray(latestCorrection.correctedItems) && latestCorrection.correctedItems.length > 0
          ? latestCorrection.correctedItems
          : originalItems;

      const previousEffectiveAmount = round2(
        latestCorrection
          ? Number(latestCorrection.correctedAmount)
          : Number(bill.correctedTotalAmount ?? bill.netAmount ?? bill.totalAmount ?? 0)
      );

      // Map incoming corrected values by itemId (or index fallback)
      const incomingMap = new Map<string, CorrectionItemInput>();
      for (const entry of rawCorrectedItems as CorrectionItemInput[]) {
        const key = String(entry?.itemId || '').trim();
        if (key) incomingMap.set(key, entry);
      }

      const nowIso = new Date(nowMs()).toISOString();
      const actorName = String(
        ctx.member?.name || auth.user.displayName || auth.user.email || (actorRole === 'SUPER_ADMIN' ? 'STOQO Super Admin' : 'Owner')
      ).trim();

      const correctionSupplyType: GstSupplyType = normalizeSupplyType(
        rawSupplyType || latestCorrection?.supplyType || bill.supplyType
      );
      const correctionRoundOffMode: RoundOffMode = rawRoundOffMode
        ? normalizeRoundOffMode(rawRoundOffMode)
        : bill.roundOffMode
        ? normalizeRoundOffMode(bill.roundOffMode)
        : 'NONE';

      const prevComputedLines = baselineItems.map((baseRow) =>
        resolveLegacySafeLineTaxDiscount(baseRow, correctionSupplyType)
      );
      const prevDocTotals = computePurchaseDocumentTotals(prevComputedLines, {
        supplyType: correctionSupplyType,
        roundOffMode: bill.roundOffMode ? normalizeRoundOffMode(bill.roundOffMode) : 'NONE',
        manualRoundOff: Number(latestCorrection?.correctedRoundOff ?? bill.roundOff ?? 0),
      });

      const correctedItems: PurchaseItemRow[] = [];
      const nextComputedLines = [];
      const itemDeltas: BillCorrectionItemDelta[] = [];
      let hasAnyChange = false;

      for (let i = 0; i < baselineItems.length; i++) {
        const baseRow = baselineItems[i];
        const prevLine = prevComputedLines[i];
        const matchInput = incomingMap.get(baseRow.itemId) || (rawCorrectedItems[i] as CorrectionItemInput | undefined);

        const nextQty = matchInput ? round2(Number(matchInput.quantity)) : prevLine.quantity;
        const nextRate = matchInput ? round2(Number(matchInput.rate)) : prevLine.rate;
        const nextDiscountEnabled =
          matchInput?.discountEnabled !== undefined
            ? Boolean(matchInput.discountEnabled)
            : prevLine.discountEnabled;
        const nextDiscountType: DiscountType =
          matchInput?.discountType !== undefined
            ? normalizeDiscountType(matchInput.discountType)
            : prevLine.discountType;
        const nextDiscountValue =
          matchInput?.discountValue !== undefined
            ? Number(matchInput.discountValue)
            : prevLine.discountValue;
        const nextGstEnabled =
          matchInput?.gstEnabled !== undefined
            ? Boolean(matchInput.gstEnabled)
            : prevLine.gstEnabled;
        const nextGstPercent =
          matchInput?.gstPercent !== undefined
            ? Number(matchInput.gstPercent)
            : prevLine.gstPercent;
        const nextHsnSac =
          matchInput?.hsnSac !== undefined
            ? sanitizeHsnSac(matchInput.hsnSac)
            : prevLine.hsnSac;

        const lineValidation = validatePurchaseLineTaxDiscountInput(
          {
            quantity: nextQty,
            rate: nextRate,
            discountEnabled: nextDiscountEnabled,
            discountType: nextDiscountType,
            discountValue: nextDiscountValue,
            gstEnabled: nextGstEnabled,
            gstPercent: nextGstPercent,
            hsnSac: nextHsnSac,
            supplyType: correctionSupplyType,
          },
          baseRow.itemName
        );
        if (!lineValidation.valid) {
          return res.status(400).json({
            code: 'INVALID_CORRECTION_LINE',
            error: lineValidation.errors[0],
          });
        }

        const nextLine = computePurchaseLineTaxDiscount({
          quantity: nextQty,
          rate: nextRate,
          discountEnabled: nextDiscountEnabled,
          discountType: nextDiscountType,
          discountValue: nextDiscountValue,
          gstEnabled: nextGstEnabled,
          gstPercent: nextGstPercent,
          hsnSac: nextHsnSac,
          supplyType: correctionSupplyType,
        });
        nextComputedLines.push(nextLine);

        const quantityDelta = roundCurrency(nextLine.quantity - prevLine.quantity);
        const rateDelta = roundCurrency(nextLine.rate - prevLine.rate);
        const amountDelta = roundCurrency(nextLine.finalAmount - prevLine.finalAmount);

        if (
          quantityDelta !== 0 ||
          rateDelta !== 0 ||
          amountDelta !== 0 ||
          nextLine.discountEnabled !== prevLine.discountEnabled ||
          nextLine.discountType !== prevLine.discountType ||
          nextLine.discountValue !== prevLine.discountValue ||
          nextLine.gstEnabled !== prevLine.gstEnabled ||
          nextLine.gstPercent !== prevLine.gstPercent ||
          nextLine.hsnSac !== prevLine.hsnSac
        ) {
          hasAnyChange = true;
        }

        const stockTreatment: PurchaseStockTreatment =
          baseRow.stockTreatment === 'BILL_RECORD_ONLY' || baseRow.isCustomItem
            ? 'BILL_RECORD_ONLY'
            : 'ADD_TO_INVENTORY';

        correctedItems.push({
          ...baseRow,
          quantity: nextLine.quantity,
          rate: nextLine.rate,
          purchaseRate: nextLine.rate,
          taxPercent: nextLine.gstPercent,
          taxAmount: nextLine.gstAmount,
          total: nextLine.finalAmount,
          amount: nextLine.finalAmount,
          hsnSac: nextLine.hsnSac,
          grossAmount: nextLine.grossAmount,
          discountEnabled: nextLine.discountEnabled,
          discountType: nextLine.discountType,
          discountValue: nextLine.discountValue,
          discountAmount: nextLine.discountAmount,
          taxableAmount: nextLine.taxableAmount,
          gstEnabled: nextLine.gstEnabled,
          gstPercent: nextLine.gstPercent,
          supplyType: correctionSupplyType,
          cgstPercent: nextLine.cgstPercent,
          sgstPercent: nextLine.sgstPercent,
          igstPercent: nextLine.igstPercent,
          cgstAmount: nextLine.cgstAmount,
          sgstAmount: nextLine.sgstAmount,
          igstAmount: nextLine.igstAmount,
          gstAmount: nextLine.gstAmount,
          finalAmount: nextLine.finalAmount,
          effectiveUnitCost: nextLine.effectiveUnitCost,
          stockTreatment,
        });

        itemDeltas.push({
          itemId: baseRow.itemId,
          itemName: baseRow.itemName,
          unit: baseRow.unit,
          stockTreatment,
          isCustomItem: Boolean(baseRow.isCustomItem),
          previousQuantity: prevLine.quantity,
          correctedQuantity: nextLine.quantity,
          quantityDelta,
          previousRate: prevLine.rate,
          correctedRate: nextLine.rate,
          rateDelta,
          previousAmount: prevLine.finalAmount,
          correctedAmount: nextLine.finalAmount,
          amountDelta,
          previousDiscountEnabled: prevLine.discountEnabled,
          correctedDiscountEnabled: nextLine.discountEnabled,
          previousDiscountType: prevLine.discountType,
          correctedDiscountType: nextLine.discountType,
          previousDiscountValue: prevLine.discountValue,
          correctedDiscountValue: nextLine.discountValue,
          previousDiscountAmount: prevLine.discountAmount,
          correctedDiscountAmount: nextLine.discountAmount,
          previousGstEnabled: prevLine.gstEnabled,
          correctedGstEnabled: nextLine.gstEnabled,
          previousGstPercent: prevLine.gstPercent,
          correctedGstPercent: nextLine.gstPercent,
          previousGstAmount: prevLine.gstAmount,
          correctedGstAmount: nextLine.gstAmount,
          previousTaxableAmount: prevLine.taxableAmount,
          correctedTaxableAmount: nextLine.taxableAmount,
          hsnSac: nextLine.hsnSac,
          stockAdjusted: false,
        });
      }

      const nextDocTotals = computePurchaseDocumentTotals(nextComputedLines, {
        supplyType: correctionSupplyType,
        roundOffMode: correctionRoundOffMode,
        manualRoundOff: Number(manualRoundOff ?? prevDocTotals.roundOff ?? 0),
      });

      if (!hasAnyChange && roundCurrency(nextDocTotals.finalTotal - previousEffectiveAmount) === 0) {
        return res.status(400).json({
          code: 'NO_CHANGES_DETECTED',
          error: 'No quantity, rate, discount, GST, or round-off changes were detected. Modify at least one field before submitting a correction.',
        });
      }

      const correctedAmount = nextDocTotals.finalTotal;
      const differenceAmount = roundCurrency(correctedAmount - previousEffectiveAmount);

      // Apply Stock & Costing Adjustments (idempotent deterministic stock transaction IDs)
      const stockAdjustmentTransactionIds: string[] = [];
      let anyStockAdjusted = false;

      for (let i = 0; i < itemDeltas.length; i++) {
        const delta = itemDeltas[i];
        const nextLine = nextComputedLines[i];
        if (delta.stockTreatment === 'BILL_RECORD_ONLY' || delta.isCustomItem) continue;
        if (delta.quantityDelta === 0 && delta.amountDelta === 0) continue;

        const itemPath = `restaurants/${restaurantId}/items/${delta.itemId}`;
        const itemDoc = (await auth.db.getDocument(itemPath)) as Item | null;
        if (!itemDoc) continue;

        const currentStock = getAuthoritativeAvailableStock(itemDoc);
        const currentAvgRate = getAuthoritativeAverageRate(itemDoc) || delta.previousRate;
        const newStock = round2(Math.max(0, currentStock + delta.quantityDelta));
        const effectiveCorrectedUnitCost = nextLine.effectiveUnitCost;

        // Recalculate valuation using existing WAC methodology without modifying calculateWeightedAverageCost or currentItemRate
        let updatedAverageRate = currentAvgRate;
        if (delta.quantityDelta > 0) {
          updatedAverageRate = calculateWeightedAverageCost(
            currentStock,
            currentAvgRate,
            delta.quantityDelta,
            effectiveCorrectedUnitCost
          );
        } else if (delta.quantityDelta === 0 && delta.amountDelta !== 0 && currentStock > 0) {
          // Pure rate/discount/GST cost correction on already-received quantity
          const currentValue = currentStock * currentAvgRate;
          const adjustedValue = Math.max(0, currentValue + delta.amountDelta);
          updatedAverageRate = round2(adjustedValue / currentStock);
        }

        const txnId = `bcorr_${correctionId}_${sanitizeIdPart(delta.itemId)}`;
        const txnPath = `restaurants/${restaurantId}/stockTransactions/${txnId}`;
        const existingTxn = await auth.db.getDocument(txnPath);

        if (!existingTxn) {
          const itemPatch: Record<string, unknown> = {
            currentStock: newStock,
            averageStockRate: updatedAverageRate,
            updatedAt: nowIso,
          };
          if ((delta.rateDelta !== 0 || delta.amountDelta !== 0) && effectiveCorrectedUnitCost > 0) {
            itemPatch.lastPurchaseRate = effectiveCorrectedUnitCost;
          }
          await auth.db.setDocument(itemPath, itemPatch, true);

          const stockTxn: StockTransaction = {
            id: txnId,
            itemId: delta.itemId,
            itemName: delta.itemName,
            unit: delta.unit,
            type: 'BILL_CORRECTION_ADJUSTMENT',
            quantity: delta.quantityDelta,
            previousStock: currentStock,
            newStock,
            rate: effectiveCorrectedUnitCost,
            value: round2(delta.amountDelta),
            actorUid: auth.user.uid,
            actorName,
            staffUid: auth.user.uid,
            staffName: actorName,
            referenceId: correctionId,
            reason: `Bill Correction for Bill #${bill.billNumber}${
              bill.poNumber ? ` (PO #${bill.poNumber})` : ''
            }: ${correctionReason}`,
            restaurantId,
            createdAt: nowIso,
          };

          await auth.db.setDocument(txnPath, stockTxn as unknown as Record<string, unknown>);
        }

        delta.stockAdjusted = true;
        delta.previousItemStock = currentStock;
        delta.newItemStock = newStock;
        delta.stockTransactionId = txnId;
        stockAdjustmentTransactionIds.push(txnId);
        anyStockAdjusted = true;
      }

      // Apply Vendor Balance Impact if net bill amount changed
      let vendorBalanceAdjusted = false;
      if (differenceAmount !== 0 && bill.vendorId) {
        const vendorPath = `restaurants/${restaurantId}/vendors/${bill.vendorId}`;
        const vendorDoc = await auth.db.getDocument(vendorPath);
        if (vendorDoc) {
          const nextTotalPurchases = round2(Math.max(0, (Number(vendorDoc.totalPurchases) || 0) + differenceAmount));
          const nextCurrentDue = round2(Math.max(0, (Number(vendorDoc.currentDue) || 0) + differenceAmount));
          await auth.db.setDocument(
            vendorPath,
            {
              totalPurchases: nextTotalPurchases,
              currentDue: nextCurrentDue,
              updatedAt: nowIso,
            },
            true
          );
          vendorBalanceAdjusted = true;
        }
      }

      // Create immutable BillCorrectionRecord (original bill items & original amount remain completely intact!)
      const correctionRecord: BillCorrectionRecord = {
        id: correctionId,
        restaurantId,
        originalBillId: bill.id,
        billNumber: bill.billNumber,
        ...(bill.poId ? { originalPoId: bill.poId } : {}),
        ...(bill.poNumber ? { originalPoNumber: bill.poNumber } : {}),
        vendorId: bill.vendorId,
        vendorName: bill.vendorName,
        originalItems: baselineItems,
        correctedItems,
        itemDeltas,
        previousAmount: previousEffectiveAmount,
        correctedAmount,
        differenceAmount,
        supplyType: correctionSupplyType,
        previousTaxableValue: prevDocTotals.taxableValue,
        correctedTaxableValue: nextDocTotals.taxableValue,
        previousTotalDiscount: prevDocTotals.totalDiscount,
        correctedTotalDiscount: nextDocTotals.totalDiscount,
        previousTotalGst: prevDocTotals.totalGst,
        correctedTotalGst: nextDocTotals.totalGst,
        previousRoundOff: prevDocTotals.roundOff,
        correctedRoundOff: nextDocTotals.roundOff,
        stockAdjusted: anyStockAdjusted,
        stockAdjustmentTransactionIds,
        vendorBalanceAdjusted,
        correctionReason,
        actorUid: auth.user.uid,
        actorName,
        actorEmail: auth.user.email,
        actorRole,
        idempotencyKey,
        createdAt: nowIso,
      };

      await auth.db.setDocument(correctionPath, correctionRecord as unknown as Record<string, unknown>);

      // Update ONLY non-destructive correction summary & payment remaining balance on original bill
      const originalBillAmount = round2(Number(bill.originalTotalAmount ?? bill.netAmount ?? bill.totalAmount ?? 0));
      const paidAmount = round2(
        bill.paidAmount !== undefined
          ? Number(bill.paidAmount) || 0
          : bill.paymentStatus === 'paid' || bill.paymentStatus === 'PAID'
          ? originalBillAmount
          : 0
      );
      const nextRemaining = round2(Math.max(0, correctedAmount - paidAmount));
      const nextPaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
        nextRemaining <= 0.01 ? 'PAID' : paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
      const totalCumulativeDiff = round2(correctedAmount - originalBillAmount);
      const nextCorrectionCount = priorCorrectionsForBill.length + 1;

      await auth.db.setDocument(
        billPath,
        {
          correctedTotalAmount: correctedAmount,
          correctionAdjustmentTotal: totalCumulativeDiff,
          correctionCount: nextCorrectionCount,
          lastCorrectionAt: nowIso,
          lastCorrectionId: correctionId,
          remainingAmount: nextRemaining,
          paymentStatus: nextPaymentStatus,
          updatedAt: nowIso,
        },
        true
      );

      // Immutable Audit Log
      const auditId = `audit_bcorr_${nowMs()}_${sha256Hex(`${correctionId}:${auth.user.uid}`).slice(0, 8)}`;
      await auth.db.setDocument(`restaurants/${restaurantId}/auditLogs/${auditId}`, {
        id: auditId,
        actorUid: auth.user.uid,
        actorName,
        actorRole,
        action: 'BILL_CORRECTION_APPLIED',
        entity: 'BillCorrection',
        entityId: correctionId,
        details: `Applied authorized bill correction (${correctionId}) on locked Bill #${bill.billNumber}${
          bill.poNumber ? ` (PO #${bill.poNumber})` : ''
        } for ${bill.vendorName}. Amount: ₹${previousEffectiveAmount.toFixed(2)} -> ₹${correctedAmount.toFixed(
          2
        )} (Diff: ${differenceAmount >= 0 ? '+' : ''}₹${differenceAmount.toFixed(
          2
        )}). Stock adjusted: ${anyStockAdjusted ? `Yes (${stockAdjustmentTransactionIds.length} txn)` : 'No'}. Reason: ${correctionReason}`,
        restaurantId,
        createdAt: nowIso,
      });

      return res.json({
        ok: true,
        idempotentReplay: false,
        correction: correctionRecord,
        billSummary: {
          billId: bill.id,
          originalTotalAmount: originalBillAmount,
          correctedTotalAmount: correctedAmount,
          correctionAdjustmentTotal: totalCumulativeDiff,
          correctionCount: nextCorrectionCount,
          remainingAmount: nextRemaining,
          paymentStatus: nextPaymentStatus,
        },
      });
    } catch (err) {
      console.error('POST /api/procurement/bill-corrections error:', err);
      return res.status(500).json({
        code: 'BILL_CORRECTION_FAILED',
        error: err instanceof Error ? err.message : 'Failed to apply bill correction.',
      });
    }
  });

  // ============================================================================
  // 4. POST /validate-issue-edit — Authoritative Server Validation for
  //    Store to Kitchen → Department Issued Edit / Correction
  // ============================================================================
  router.post('/validate-issue-edit', async (req: Request, res: Response) => {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }

      const {
        restaurantId,
        sessionId,
        isLegacy: rawIsLegacy,
        legacyIssueId: rawLegacyIssueId,
        editedLines,
        updatedDepartmentId,
        updatedDepartmentName,
        updatedIssueDate,
        updatedNotes,
        correctionReason,
        todayDateKey: clientTodayDateKey,
      } = req.body || {};

      if (!isValidTenantId(restaurantId)) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid restaurantId is required.',
        });
      }

      if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 160) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          error: 'Valid issue session ID is required.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({
          code: 'RESTAURANT_NOT_FOUND',
          error: 'Restaurant not found or inactive.',
        });
      }

      if (!ctx.role) {
        return res.status(403).json({
          code: 'CROSS_TENANT_FORBIDDEN',
          error: 'You do not have access to this restaurant.',
        });
      }

      if (!ctx.isEntitled) {
        return res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'An active subscription or trial is required to edit department issue records.',
        });
      }

      const actorRole = ctx.role as UserRole;
      const customPermissions =
        ctx.member?.permissions && typeof ctx.member.permissions === 'object'
          ? ctx.member.permissions
          : undefined;
      const hasIssueStockPermission = hasEffectivePermission(
        actorRole,
        customPermissions,
        'issue_stock'
      );

      if (!canUserEditDepartmentIssue({ role: actorRole, hasIssueStockPermission })) {
        return res.status(403).json({
          code: 'FORBIDDEN_ROLE',
          error: 'You do not have permission to edit Department Issued records.',
        });
      }

      const isLegacy = Boolean(rawIsLegacy || sessionId.startsWith('legacy_'));
      const resolvedLegacyId = isLegacy
        ? String(rawLegacyIssueId || sessionId.replace(/^legacy_/, '')).trim()
        : '';

      // Read live issue session (or legacy issue) from Firestore
      let liveSession: IssueSession;
      if (isLegacy) {
        if (!isValidTenantId(resolvedLegacyId)) {
          return res.status(400).json({
            code: 'INVALID_REQUEST',
            error: 'Valid legacy issue ID is required.',
          });
        }
        const legDoc = (await auth.db.getDocument(
          `restaurants/${restaurantId}/issues/${resolvedLegacyId}`
        )) as Issue | null;
        if (!legDoc || legDoc.restaurantId !== restaurantId) {
          return res.status(404).json({
            code: 'ISSUE_NOT_FOUND',
            error: 'Department issue record not found.',
          });
        }
        liveSession = {
          id: sessionId,
          issueNumber: legDoc.issueNumber || `LEGACY-${legDoc.id.slice(-5).toUpperCase()}`,
          issueDate:
            legDoc.issueDate && /^\d{4}-\d{2}-\d{2}$/.test(legDoc.issueDate)
              ? legDoc.issueDate
              : String(legDoc.createdAt || '').slice(0, 10),
          issueTime: '00:00',
          timezone: String(ctx.restaurant.timezone || 'Asia/Kolkata'),
          isBackdated: legDoc.isBackdated,
          restaurantId: legDoc.restaurantId,
          departmentId: legDoc.departmentId,
          departmentName: legDoc.departmentName,
          shift: legDoc.shift || 'GENERAL',
          issuedByUid: legDoc.issuedByUid,
          issuedByName: legDoc.issuedByName,
          receivedByUid: null,
          receivedByName: legDoc.staffName || 'Staff',
          notes: legDoc.notes || '',
          items: [
            {
              itemId: legDoc.itemId,
              itemName: legDoc.itemName,
              quantity: Number(legDoc.quantity) || 0,
              unit: legDoc.unit || 'Unit',
              rate: Number(legDoc.rate) || 0,
              value: Number(legDoc.value) || 0,
              issueRecordId: legDoc.id,
            },
          ],
          totalItems: 1,
          totalValue: Number(legDoc.value) || 0,
          managerSignature: { status: 'PENDING' },
          receiverSignature: { status: 'PENDING' },
          editCount: legDoc.editCount || 0,
          isLegacy: true,
          createdAt: legDoc.createdAt,
        };
      } else {
        const sessDoc = (await auth.db.getDocument(
          `restaurants/${restaurantId}/issueSessions/${sessionId}`
        )) as IssueSession | null;
        if (!sessDoc || sessDoc.restaurantId !== restaurantId) {
          return res.status(404).json({
            code: 'ISSUE_NOT_FOUND',
            error: 'Department issue session not found.',
          });
        }
        liveSession = sessDoc;
      }

      // Enforce department scope if DEPARTMENT_STAFF was explicitly granted issue_stock
      if (
        actorRole === 'DEPARTMENT_STAFF' &&
        ctx.member?.departmentId &&
        (liveSession.departmentId !== ctx.member.departmentId ||
          String(updatedDepartmentId || '') !== ctx.member.departmentId)
      ) {
        return res.status(403).json({
          code: 'DEPARTMENT_SCOPE_FORBIDDEN',
          error: 'You can only edit issue records for your assigned department.',
        });
      }

      // Validate target department exists in this tenant
      if (!isValidTenantId(updatedDepartmentId)) {
        return res.status(400).json({
          code: 'INVALID_DEPARTMENT',
          error: 'Please select a valid department.',
        });
      }
      const deptDoc = await auth.db.getDocument(
        `restaurants/${restaurantId}/departments/${updatedDepartmentId}`
      );
      if (!deptDoc || (deptDoc.restaurantId && deptDoc.restaurantId !== restaurantId)) {
        return res.status(404).json({
          code: 'DEPARTMENT_NOT_FOUND',
          error: 'Selected department was not found.',
        });
      }

      const parsedEditedLines: IssueEditLineInput[] = Array.isArray(editedLines)
        ? editedLines.map((row: any, idx: number) => ({
            lineIndex: idx,
            itemId: String(row?.itemId || '').trim(),
            quantity: Number(row?.quantity),
          }))
        : [];

      // Fetch live inventory items involved in original OR updated lines
      const allItemIds = new Set<string>();
      for (const it of liveSession.items || []) {
        if (it.itemId) allItemIds.add(it.itemId);
      }
      for (const line of parsedEditedLines) {
        if (line.itemId) allItemIds.add(line.itemId);
      }

      const itemsById = new Map<string, Item>();
      for (const itemId of allItemIds) {
        if (!isValidTenantId(itemId)) continue;
        const itemDoc = (await auth.db.getDocument(
          `restaurants/${restaurantId}/items/${itemId}`
        )) as Item | null;
        if (itemDoc && itemDoc.restaurantId === restaurantId) {
          itemsById.set(itemId, itemDoc);
        }
      }

      // Check for subsequent stock transactions created after the original issue timestamp
      const subsequentTxnsByItemId = new Map<string, { count: number; lastAt?: string }>();
      try {
        const allTxns = await auth.db.listCollection(`restaurants/${restaurantId}/stockTransactions`);
        const origCreatedAt = String(liveSession.createdAt || '');
        for (const entry of allTxns) {
          const txn = entry.data as StockTransaction;
          if (!txn?.itemId || !allItemIds.has(txn.itemId)) continue;
          if (txn.referenceId && txn.referenceId === liveSession.id) continue;
          const txnCreatedAt = String(txn.createdAt || '');
          if (origCreatedAt && txnCreatedAt > origCreatedAt) {
            const existing = subsequentTxnsByItemId.get(txn.itemId);
            if (existing) {
              existing.count += 1;
              if (!existing.lastAt || txnCreatedAt > existing.lastAt) {
                existing.lastAt = txnCreatedAt;
              }
            } else {
              subsequentTxnsByItemId.set(txn.itemId, {
                count: 1,
                lastAt: txnCreatedAt,
              });
            }
          }
        }
      } catch (txnListErr) {
        console.warn('Could not inspect subsequent stockTransactions:', txnListErr);
      }

      // Determine server authoritative local today date key in restaurant timezone
      let serverTodayDateKey = new Date(nowMs()).toISOString().slice(0, 10);
      try {
        const tz = String(ctx.restaurant.timezone || 'Asia/Kolkata');
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).formatToParts(new Date(nowMs()));
        const y = parts.find((p) => p.type === 'year')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const d = parts.find((p) => p.type === 'day')?.value;
        if (y && m && d) serverTodayDateKey = `${y}-${m}-${d}`;
      } catch {
        if (typeof clientTodayDateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(clientTodayDateKey)) {
          serverTodayDateKey = clientTodayDateKey;
        }
      }

      const plan = computeIssueEditPlan({
        session: liveSession,
        editedLines: parsedEditedLines,
        updatedDepartmentId,
        updatedDepartmentName: String(deptDoc.name || updatedDepartmentName || '').trim(),
        updatedIssueDate: String(updatedIssueDate || liveSession.issueDate || '').trim(),
        updatedNotes: typeof updatedNotes === 'string' ? updatedNotes : '',
        correctionReason: String(correctionReason || '').trim(),
        itemsById,
        todayDateKey: serverTodayDateKey,
        actorRole,
        hasIssueStockPermission,
        subsequentTxnsByItemId,
      });

      if (!plan.valid) {
        const isAuthFailure =
          plan.requiresAuthorizedReview && !plan.actorCanReviewUnsafeEdit;
        return res.status(isAuthFailure ? 403 : 400).json({
          code: plan.hasNegativeStockError
            ? 'INSUFFICIENT_STOCK'
            : isAuthFailure
            ? 'AUTHORIZED_REVIEW_REQUIRED'
            : 'ISSUE_EDIT_VALIDATION_FAILED',
          error: plan.errors[0] || 'Issue edit validation failed.',
          errors: plan.errors,
          warnings: plan.warnings,
          plan,
        });
      }

      const subsequentTxnsSummary: Record<string, { count: number; lastAt?: string }> = {};
      for (const [k, v] of subsequentTxnsByItemId.entries()) {
        subsequentTxnsSummary[k] = v;
      }

      return res.json({
        ok: true,
        validatedBy: 'SERVER',
        validatedAt: new Date(nowMs()).toISOString(),
        plan,
        warnings: plan.warnings,
        requiresAuthorizedReview: plan.requiresAuthorizedReview,
        subsequentTxnsByItemId: subsequentTxnsSummary,
      });
    } catch (err) {
      console.error('POST /api/procurement/validate-issue-edit error:', err);
      return res.status(500).json({
        code: 'ISSUE_EDIT_VALIDATION_ERROR',
        error: err instanceof Error ? err.message : 'Failed to validate department issue edit.',
      });
    }
  });

  return { procurementRouter: router };
}

export function createProcurementExpressApp(deps: ProcurementCoreDependencies = {}) {
  const app = express();
  app.set('trust proxy', 1);
  const { procurementRouter } = createProcurementCore(deps);
  app.use('/api/procurement', procurementRouter);
  app.use('/procurement', procurementRouter);
  app.use('/', procurementRouter);
  return app;
}
