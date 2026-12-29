import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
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
  computeDocumentTotalsWithOverallDiscount,
  computePoVsInvoiceReconciliation,
  computePurchaseDocumentFromInputs,
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  normalizeDiscountType,
  normalizeRoundOffMode,
  normalizeSupplyType,
  resolveLegacySafeLineTaxDiscount,
  roundCurrency,
  roundQuantity,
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
import { hasEffectivePermission, isMembershipActiveForAccess } from '../src/utils/rbac.js';
import {
  expandCompactInvoicePayload,
  findDuplicatePurchaseBill,
  normalizeRawAiInvoicePayload,
} from '../src/utils/invoiceScannerUtils.js';
import type {
  BillCorrectionHeaderChange,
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
  PurchaseOriginalSnapshot,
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

  router.use(express.json({ limit: '30mb' }));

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
    const memberRestId = String(member?.restaurantId || '').trim();
    const isActiveMember =
      Boolean(member) &&
      isMembershipActiveForAccess(member as any) &&
      member?.isActive !== false &&
      (!memberRestId || memberRestId === restaurantId);

    const isRootOwner = restaurant.ownerUid === user.uid;
    const rawRole = isActiveMember
      ? String(member?.role || '').trim().toUpperCase()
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
  // 3. POST /bill-corrections — Authorized Complete Bill Edit & Correction Audit
  //    Allowed roles: Restaurant OWNER, MANAGER, or STOQO SUPER ADMIN
  //    - Preserves originalSnapshot (immutable once saved), originalTotalAmount,
  //      attachments, lock flags, PO references, and creator metadata
  //    - Prevents duplicate invoice numbers for the same vendor (excl. edited bill)
  //    - Creates immutable BillCorrectionRecord with full header + item deltas
  //    - Idempotent via deterministic correctionId (prevents duplicate stock txns)
  //    - Adjusts stock ONLY by delta (never touches qty on rate-only edits; skips
  //      BILL_RECORD_ONLY / custom items completely)
  //    - Adjusts vendor balance safely (including vendor reassignment & paid delta)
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
        vendorId: rawVendorId,
        vendorName: rawVendorName,
        billNumber: rawBillNumber,
        billDate: rawBillDate,
        overallDiscountAmount: rawOverallDiscountAmount,
        paymentStatus: rawPaymentStatus,
        paidAmount: rawPaidAmount,
        paymentMode: rawPaymentMode,
        paymentReference: rawPaymentReference,
        notes: rawNotes,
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
          error: 'A clear reason for editing (5 to 500 characters) is mandatory.',
        });
      }

      if (confirmCorrection !== true) {
        return res.status(400).json({
          code: 'CONFIRMATION_REQUIRED',
          error: 'Explicit confirmation is required before saving bill changes.',
        });
      }

      const idempotencyKey = String(rawIdempotencyKey || '').trim();
      if (idempotencyKey.length < 6 || idempotencyKey.length > 120) {
        return res.status(400).json({
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          error: 'A valid idempotencyKey is required to prevent duplicate edits.',
        });
      }

      if (!Array.isArray(rawCorrectedItems) || rawCorrectedItems.length === 0) {
        return res.status(400).json({
          code: 'CORRECTION_ITEMS_REQUIRED',
          error: 'At least one bill item must be provided.',
        });
      }

      const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
      if (!ctx.restaurant || ctx.isDeleted) {
        return res.status(404).json({ code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' });
      }

      // STRICT RBAC: Restaurant OWNER, MANAGER, or STOQO SUPER ADMIN
      if (!ctx.isManagerOrOwner && !ctx.isSuperAdmin) {
        return res.status(403).json({
          code: 'CORRECTION_FORBIDDEN',
          error:
            'Only an authorized Restaurant Owner, Manager, or STOQO Super Admin can edit purchase bills.',
        });
      }

      const actorRole: 'OWNER' | 'MANAGER' | 'SUPER_ADMIN' = ctx.isOwner
        ? 'OWNER'
        : ctx.isManagerOrOwner
        ? 'MANAGER'
        : 'SUPER_ADMIN';
      if (actorRole !== 'SUPER_ADMIN' && !ctx.isEntitled) {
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
          error: 'Cannot edit line items because the bill has no line items.',
        });
      }

      // Determine latest effective state (from latest prior correction or current bill doc)
      const [allCorrectionsEntries, allPurchasesEntries] = await Promise.all([
        auth.db.listCollection(`restaurants/${restaurantId}/billCorrections`),
        auth.db.listCollection(`restaurants/${restaurantId}/purchases`),
      ]);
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

      const prevBillNumber = String(latestCorrection?.correctedBillNumber ?? bill.billNumber ?? '').trim();
      const prevBillDate = String(
        latestCorrection?.correctedBillDate ?? bill.billDate ?? bill.createdAt?.slice(0, 10) ?? ''
      ).trim().slice(0, 10);
      const prevVendorId = String(latestCorrection?.correctedVendorId ?? bill.vendorId ?? '').trim();
      const prevVendorName = String(latestCorrection?.correctedVendorName ?? bill.vendorName ?? '').trim();
      const rawPrevOverallDiscount = roundCurrency(
        Math.max(0, Number(latestCorrection?.correctedOverallDiscount ?? bill.overallDiscountAmount ?? 0) || 0)
      );
      const prevSupplyType: GstSupplyType = normalizeSupplyType(
        latestCorrection?.supplyType ?? bill.supplyType
      );
      const prevBaselineHasExplicitOverallShares = baselineItems.some(
        (it) => it.overallDiscountShare !== undefined
      );
      const prevBaselineLineDiscountSum = roundCurrency(
        baselineItems.reduce(
          (sum, it) => sum + resolveLegacySafeLineTaxDiscount(it, prevSupplyType).discountAmount,
          0
        )
      );
      // Legacy AI-scanned bills baked overallDiscountAmount into item discountAmount without overallDiscountShare.
      // Avoid applying it a second time when editing such bills.
      const prevOverallDiscount =
        rawPrevOverallDiscount > 0 &&
        !latestCorrection &&
        !prevBaselineHasExplicitOverallShares &&
        prevBaselineLineDiscountSum >= rawPrevOverallDiscount - 0.05
          ? 0
          : rawPrevOverallDiscount;
      const prevRoundOffValue = roundCurrency(
        Number(latestCorrection?.correctedRoundOff ?? bill.roundOff ?? 0) || 0
      );
      const prevRoundOffMode: RoundOffMode = bill.roundOffMode
        ? normalizeRoundOffMode(bill.roundOffMode)
        : Math.abs(prevRoundOffValue) > 0
        ? 'MANUAL'
        : 'NONE';

      const prevEffectiveAmount = round2(
        latestCorrection
          ? Number(latestCorrection.correctedAmount)
          : Number(bill.correctedTotalAmount ?? bill.netAmount ?? bill.totalAmount ?? 0)
      );
      const prevPaidAmount = roundCurrency(
        Math.max(
          0,
          latestCorrection?.correctedPaidAmount !== undefined
            ? Number(latestCorrection.correctedPaidAmount) || 0
            : bill.paidAmount !== undefined
            ? Number(bill.paidAmount) || 0
            : String(bill.paymentStatus || '').toUpperCase() === 'PAID'
            ? prevEffectiveAmount
            : 0
        )
      );
      const prevRemainingAmount = roundCurrency(Math.max(0, prevEffectiveAmount - prevPaidAmount));
      const prevPaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
        prevRemainingAmount <= 0.01 && prevEffectiveAmount > 0
          ? 'PAID'
          : prevPaidAmount > 0
          ? 'PARTIALLY_PAID'
          : 'UNPAID';
      const prevPaymentMode = String(latestCorrection?.correctedPaymentMode ?? bill.paymentMode ?? '').trim();
      const prevPaymentReference = String(latestCorrection?.correctedPaymentReference ?? bill.paymentReference ?? '').trim();
      const prevNotes = String(latestCorrection?.correctedNotes ?? bill.notes ?? '').trim();

      // Validate edited header fields
      const nextBillNumber =
        rawBillNumber !== undefined ? String(rawBillNumber).trim().slice(0, 100) : prevBillNumber;
      if (!nextBillNumber) {
        return res.status(400).json({
          code: 'INVALID_BILL_NUMBER',
          error: 'Bill / Invoice number cannot be empty.',
        });
      }

      const nextBillDate =
        rawBillDate !== undefined ? String(rawBillDate).trim().slice(0, 10) : prevBillDate;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextBillDate)) {
        return res.status(400).json({
          code: 'INVALID_BILL_DATE',
          error: 'Invoice date must be in YYYY-MM-DD format.',
        });
      }
      const parsedDate = new Date(`${nextBillDate}T00:00:00Z`);
      if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== nextBillDate) {
        return res.status(400).json({
          code: 'INVALID_BILL_DATE',
          error: 'Invoice date is not a valid calendar date.',
        });
      }

      let nextVendorId =
        rawVendorId !== undefined ? String(rawVendorId).trim().slice(0, 128) : prevVendorId;
      let nextVendorName =
        rawVendorName !== undefined ? String(rawVendorName).trim().slice(0, 150) : prevVendorName;
      if (!nextVendorId) {
        return res.status(400).json({
          code: 'INVALID_VENDOR',
          error: 'A valid vendor must be selected.',
        });
      }
      if (nextVendorId !== prevVendorId) {
        const nextVendorDoc = await auth.db.getDocument(`restaurants/${restaurantId}/vendors/${nextVendorId}`);
        if (!nextVendorDoc) {
          return res.status(404).json({
            code: 'VENDOR_NOT_FOUND',
            error: 'Selected vendor was not found in this restaurant.',
          });
        }
        if (!nextVendorName && typeof nextVendorDoc.name === 'string') {
          nextVendorName = nextVendorDoc.name.trim().slice(0, 150);
        }
      }
      if (!nextVendorName) {
        nextVendorName = prevVendorName || 'Vendor';
      }

      // Duplicate invoice number check for the same vendor (excluding the bill being edited)
      const allPurchases = allPurchasesEntries.map((e) => ({
        ...(e.data as Purchase),
        id: e.id,
      }));
      const dupCheck = findDuplicatePurchaseBill({
        billNumber: nextBillNumber,
        vendorId: nextVendorId,
        vendorName: nextVendorName,
        purchases: allPurchases,
        excludePurchaseId: bill.id,
      });
      if (dupCheck.isDuplicate) {
        return res.status(409).json({
          code: 'DUPLICATE_INVOICE_NUMBER',
          error: dupCheck.reason,
        });
      }

      const correctionSupplyType: GstSupplyType = normalizeSupplyType(rawSupplyType || prevSupplyType);
      const correctionRoundOffMode: RoundOffMode = rawRoundOffMode
        ? normalizeRoundOffMode(rawRoundOffMode)
        : prevRoundOffMode;

      const requestedOverallDiscount =
        rawOverallDiscountAmount !== undefined
          ? Number(rawOverallDiscountAmount)
          : prevOverallDiscount;
      if (!Number.isFinite(requestedOverallDiscount) || requestedOverallDiscount < 0) {
        return res.status(400).json({
          code: 'INVALID_OVERALL_DISCOUNT',
          error: 'Overall bill discount cannot be negative.',
        });
      }

      const nextPaymentMode =
        rawPaymentMode !== undefined ? String(rawPaymentMode).trim().slice(0, 50) : prevPaymentMode;
      const nextPaymentReference =
        rawPaymentReference !== undefined
          ? String(rawPaymentReference).trim().slice(0, 120)
          : prevPaymentReference;
      const nextNotes =
        rawNotes !== undefined ? String(rawNotes).trim().slice(0, 1000) : prevNotes;

      // Map incoming corrected values by itemId (or index fallback)
      const incomingMap = new Map<string, CorrectionItemInput>();
      for (const entry of rawCorrectedItems as CorrectionItemInput[]) {
        const key = String(entry?.itemId || '').trim();
        if (key) incomingMap.set(key, entry);
      }

      const nowIso = new Date(nowMs()).toISOString();
      const actorName = String(
        ctx.member?.name ||
          auth.user.displayName ||
          auth.user.email ||
          (actorRole === 'SUPER_ADMIN' ? 'STOQO Super Admin' : actorRole === 'MANAGER' ? 'Manager' : 'Owner')
      ).trim();

      // Baseline computed lines & totals (preserve legacy-safe overallDiscountShare)
      const prevBaselineResolved = baselineItems.map((baseRow) =>
        resolveLegacySafeLineTaxDiscount(baseRow, prevSupplyType)
      );
      const prevDocCalc = computeDocumentTotalsWithOverallDiscount(
        prevBaselineResolved.map((l) => ({
          quantity: l.quantity,
          rate: l.rate,
          discountEnabled: l.discountEnabled,
          discountType: l.discountType,
          discountValue: l.discountValue,
          gstEnabled: l.gstEnabled,
          gstPercent: l.gstPercent,
          hsnSac: l.hsnSac,
        })),
        {
          supplyType: prevSupplyType,
          roundOffMode: prevRoundOffMode,
          manualRoundOff: prevRoundOffValue,
          overallDiscountAmount: prevOverallDiscount,
        }
      );

      // Prepare next raw lines and validate every item
      const nextRawInputs: Array<{
        baseRow: PurchaseItemRow;
        prevLine: ReturnType<typeof computePurchaseLineTaxDiscount> & { overallDiscountShare: number };
        itemName: string;
        unit: string;
        stockTreatment: PurchaseStockTreatment;
        quantity: number;
        rate: number;
        discountEnabled: boolean;
        discountType: DiscountType;
        discountValue: number;
        gstEnabled: boolean;
        gstPercent: number;
        hsnSac: string;
      }> = [];

      for (let i = 0; i < baselineItems.length; i++) {
        const baseRow = baselineItems[i];
        const prevLine = prevDocCalc.lines[i];
        const matchInput =
          incomingMap.get(baseRow.itemId) || (rawCorrectedItems[i] as CorrectionItemInput | undefined);

        const nextItemName =
          matchInput?.itemName !== undefined
            ? String(matchInput.itemName).trim().slice(0, 150)
            : String(baseRow.itemName || '').trim();
        if (!nextItemName) {
          return res.status(400).json({
            code: 'INVALID_ITEM_NAME',
            error: `Item #${i + 1}: Item name cannot be empty.`,
          });
        }
        const nextUnit =
          matchInput?.unit !== undefined
            ? String(matchInput.unit).trim().slice(0, 30)
            : String(baseRow.unit || 'Unit').trim();
        if (!nextUnit) {
          return res.status(400).json({
            code: 'INVALID_ITEM_UNIT',
            error: `${nextItemName}: Unit cannot be empty.`,
          });
        }

        const nextQty = matchInput ? roundQuantity(Number(matchInput.quantity)) : prevLine.quantity;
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
          nextItemName
        );
        if (!lineValidation.valid) {
          return res.status(400).json({
            code: 'INVALID_CORRECTION_LINE',
            error: lineValidation.errors[0],
          });
        }

        const stockTreatment: PurchaseStockTreatment =
          baseRow.stockTreatment === 'BILL_RECORD_ONLY' || baseRow.isCustomItem
            ? 'BILL_RECORD_ONLY'
            : 'ADD_TO_INVENTORY';

        nextRawInputs.push({
          baseRow,
          prevLine,
          itemName: nextItemName,
          unit: nextUnit,
          stockTreatment,
          quantity: nextQty,
          rate: nextRate,
          discountEnabled: nextDiscountEnabled,
          discountType: nextDiscountType,
          discountValue: nextDiscountValue,
          gstEnabled: nextGstEnabled,
          gstPercent: nextGstPercent,
          hsnSac: nextHsnSac,
        });
      }

      const nextDocCalc = computeDocumentTotalsWithOverallDiscount(
        nextRawInputs.map((n) => ({
          quantity: n.quantity,
          rate: n.rate,
          discountEnabled: n.discountEnabled,
          discountType: n.discountType,
          discountValue: n.discountValue,
          gstEnabled: n.gstEnabled,
          gstPercent: n.gstPercent,
          hsnSac: n.hsnSac,
        })),
        {
          supplyType: correctionSupplyType,
          roundOffMode: correctionRoundOffMode,
          manualRoundOff: Number(manualRoundOff ?? prevRoundOffValue ?? 0),
          overallDiscountAmount: requestedOverallDiscount,
        }
      );

      if (requestedOverallDiscount > nextDocCalc.preOverallTaxableSubtotal + 0.01) {
        return res.status(400).json({
          code: 'INVALID_OVERALL_DISCOUNT',
          error: `Overall bill discount (₹${requestedOverallDiscount.toFixed(2)}) cannot exceed subtotal after item discounts (₹${nextDocCalc.preOverallTaxableSubtotal.toFixed(2)}).`,
        });
      }

      const correctedItems: PurchaseItemRow[] = [];
      const itemDeltas: BillCorrectionItemDelta[] = [];
      let hasLineChange = false;
      let stockPurchaseSubtotal = 0;
      let nonStockPurchaseSubtotal = 0;

      for (let i = 0; i < nextRawInputs.length; i++) {
        const meta = nextRawInputs[i];
        const prevLine = meta.prevLine;
        const nextLine = nextDocCalc.lines[i];
        const baseRow = meta.baseRow;

        const quantityDelta = roundQuantity(nextLine.quantity - prevLine.quantity);
        const rateDelta = roundCurrency(nextLine.rate - prevLine.rate);
        const amountDelta = roundCurrency(nextLine.finalAmount - prevLine.finalAmount);

        if (
          meta.itemName !== String(baseRow.itemName || '').trim() ||
          meta.unit !== String(baseRow.unit || 'Unit').trim() ||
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
          hasLineChange = true;
        }

        if (meta.stockTreatment === 'BILL_RECORD_ONLY') {
          nonStockPurchaseSubtotal = roundCurrency(nonStockPurchaseSubtotal + nextLine.finalAmount);
        } else {
          stockPurchaseSubtotal = roundCurrency(stockPurchaseSubtotal + nextLine.finalAmount);
        }

        correctedItems.push({
          ...baseRow,
          itemName: meta.itemName,
          unit: meta.unit,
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
          overallDiscountShare: nextLine.overallDiscountShare,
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
          stockTreatment: meta.stockTreatment,
        });

        itemDeltas.push({
          itemId: baseRow.itemId,
          itemName: meta.itemName,
          previousItemName: baseRow.itemName,
          correctedItemName: meta.itemName,
          unit: meta.unit,
          previousUnit: baseRow.unit,
          correctedUnit: meta.unit,
          stockTreatment: meta.stockTreatment,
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
          previousHsnSac: prevLine.hsnSac,
          correctedHsnSac: nextLine.hsnSac,
          stockAdjusted: false,
        });
      }

      const nextDocTotals = nextDocCalc.totals;
      const correctedAmount = nextDocTotals.finalTotal;
      const differenceAmount = roundCurrency(correctedAmount - prevEffectiveAmount);

      // Compute validated payment status & paid amount
      let nextPaidAmount = prevPaidAmount;
      const normalizedReqStatus = String(rawPaymentStatus || '').trim().toUpperCase();
      if (rawPaidAmount !== undefined && Number.isFinite(Number(rawPaidAmount))) {
        nextPaidAmount = roundCurrency(Math.max(0, Number(rawPaidAmount)));
      } else if (normalizedReqStatus === 'PAID') {
        nextPaidAmount = correctedAmount;
      } else if (normalizedReqStatus === 'UNPAID') {
        nextPaidAmount = 0;
      }
      if (nextPaidAmount > correctedAmount + 0.01) {
        return res.status(400).json({
          code: 'INVALID_PAID_AMOUNT',
          error: `Paid amount (₹${nextPaidAmount.toFixed(2)}) cannot exceed the revised bill total (₹${correctedAmount.toFixed(2)}).`,
        });
      }
      nextPaidAmount = Math.min(nextPaidAmount, correctedAmount);
      const nextRemaining = roundCurrency(Math.max(0, correctedAmount - nextPaidAmount));
      const nextPaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
        nextRemaining <= 0.01 && correctedAmount > 0
          ? 'PAID'
          : nextPaidAmount > 0
          ? 'PARTIALLY_PAID'
          : 'UNPAID';

      // Build human-readable header & metadata change log
      const headerChanges: BillCorrectionHeaderChange[] = [];
      if (nextVendorId !== prevVendorId || nextVendorName !== prevVendorName) {
        headerChanges.push({
          field: 'vendor',
          label: 'Vendor',
          oldValue: prevVendorName || prevVendorId,
          newValue: nextVendorName || nextVendorId,
        });
      }
      if (nextBillNumber !== prevBillNumber) {
        headerChanges.push({
          field: 'billNumber',
          label: 'Invoice #',
          oldValue: prevBillNumber || '—',
          newValue: nextBillNumber,
        });
      }
      if (nextBillDate !== prevBillDate) {
        headerChanges.push({
          field: 'billDate',
          label: 'Invoice Date',
          oldValue: prevBillDate || '—',
          newValue: nextBillDate,
        });
      }
      if (correctionSupplyType !== prevSupplyType) {
        headerChanges.push({
          field: 'supplyType',
          label: 'GST Regime',
          oldValue: prevSupplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)',
          newValue: correctionSupplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)',
        });
      }
      if (roundCurrency(nextDocCalc.appliedOverallDiscount - prevOverallDiscount) !== 0) {
        headerChanges.push({
          field: 'overallDiscountAmount',
          label: 'Overall Discount',
          oldValue: `₹${prevOverallDiscount.toFixed(2)}`,
          newValue: `₹${nextDocCalc.appliedOverallDiscount.toFixed(2)}`,
        });
      }
      if (roundCurrency(nextDocTotals.roundOff - prevDocCalc.totals.roundOff) !== 0) {
        headerChanges.push({
          field: 'roundOff',
          label: 'Round-Off',
          oldValue: `₹${prevDocCalc.totals.roundOff.toFixed(2)}`,
          newValue: `₹${nextDocTotals.roundOff.toFixed(2)}`,
        });
      }
      if (nextPaymentStatus !== prevPaymentStatus) {
        headerChanges.push({
          field: 'paymentStatus',
          label: 'Payment Status',
          oldValue: prevPaymentStatus,
          newValue: nextPaymentStatus,
        });
      }
      if (roundCurrency(nextPaidAmount - prevPaidAmount) !== 0) {
        headerChanges.push({
          field: 'paidAmount',
          label: 'Paid Amount',
          oldValue: `₹${prevPaidAmount.toFixed(2)}`,
          newValue: `₹${nextPaidAmount.toFixed(2)}`,
        });
      }
      if (nextPaymentMode !== prevPaymentMode) {
        headerChanges.push({
          field: 'paymentMode',
          label: 'Payment Mode',
          oldValue: prevPaymentMode || '—',
          newValue: nextPaymentMode || '—',
        });
      }
      if (nextPaymentReference !== prevPaymentReference) {
        headerChanges.push({
          field: 'paymentReference',
          label: 'Payment Reference',
          oldValue: prevPaymentReference || '—',
          newValue: nextPaymentReference || '—',
        });
      }
      if (nextNotes !== prevNotes) {
        headerChanges.push({
          field: 'notes',
          label: 'Notes',
          oldValue: prevNotes || '—',
          newValue: nextNotes || '—',
        });
      }

      if (!hasLineChange && headerChanges.length === 0 && differenceAmount === 0) {
        return res.status(400).json({
          code: 'NO_CHANGES_DETECTED',
          error: 'No changes were detected. Modify at least one bill field or item before saving.',
        });
      }

      // Apply Stock & WAC Adjustments (idempotent deterministic stock transaction IDs)
      // - Qty change: adjust currentStock ONLY by delta (never re-add full qty!)
      // - Rate/discount/GST-only change: DO NOT alter currentStock; update WAC & lastPurchaseRate
      // - BILL_RECORD_ONLY / custom items: never touch stock or stockTransactions
      const stockAdjustmentTransactionIds: string[] = [];
      let anyStockAdjusted = false;

      for (let i = 0; i < itemDeltas.length; i++) {
        const delta = itemDeltas[i];
        const nextLine = nextDocCalc.lines[i];
        if (delta.stockTreatment === 'BILL_RECORD_ONLY' || delta.isCustomItem) continue;
        if (delta.quantityDelta === 0 && delta.amountDelta === 0 && delta.rateDelta === 0) continue;

        const itemPath = `restaurants/${restaurantId}/items/${delta.itemId}`;
        const itemDoc = (await auth.db.getDocument(itemPath)) as Item | null;
        if (!itemDoc) continue;

        const currentStock = getAuthoritativeAvailableStock(itemDoc);
        const currentAvgRate = getAuthoritativeAverageRate(itemDoc) || delta.previousRate;
        const newStock =
          delta.quantityDelta === 0
            ? currentStock
            : roundQuantity(Math.max(0, currentStock + delta.quantityDelta));
        const effectiveCorrectedUnitCost = nextLine.effectiveUnitCost;

        let updatedAverageRate = currentAvgRate;
        if (delta.quantityDelta > 0) {
          updatedAverageRate = calculateWeightedAverageCost(
            currentStock,
            currentAvgRate,
            delta.quantityDelta,
            effectiveCorrectedUnitCost
          );
        } else if (delta.quantityDelta < 0 && newStock > 0) {
          const adjustedValue = Math.max(0, currentStock * currentAvgRate + delta.amountDelta);
          updatedAverageRate = round2(adjustedValue / newStock);
        } else if (delta.quantityDelta === 0 && delta.amountDelta !== 0 && currentStock > 0) {
          const adjustedValue = Math.max(0, currentStock * currentAvgRate + delta.amountDelta);
          updatedAverageRate = round2(adjustedValue / currentStock);
        }

        const txnId = `bcorr_${correctionId}_${sanitizeIdPart(delta.itemId)}`;
        const txnPath = `restaurants/${restaurantId}/stockTransactions/${txnId}`;
        const existingTxn = await auth.db.getDocument(txnPath);

        if (!existingTxn) {
          const itemPatch: Record<string, unknown> = {
            averageStockRate: updatedAverageRate,
            updatedAt: nowIso,
          };
          if (delta.quantityDelta !== 0) {
            itemPatch.currentStock = newStock;
          }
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
            reason: `Bill Edit for Bill #${nextBillNumber}${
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

      // Apply Vendor Balance Impact (handles both net amount/paid edits and vendor reassignment)
      let vendorBalanceAdjusted = false;
      const vendorChanged = nextVendorId !== prevVendorId;
      const paidDiff = roundCurrency(nextPaidAmount - prevPaidAmount);
      const dueDiff = roundCurrency(nextRemaining - prevRemainingAmount);

      if (vendorChanged) {
        if (prevVendorId) {
          const oldVendorPath = `restaurants/${restaurantId}/vendors/${prevVendorId}`;
          const oldVendorDoc = await auth.db.getDocument(oldVendorPath);
          if (oldVendorDoc) {
            await auth.db.setDocument(
              oldVendorPath,
              {
                totalPurchases: round2(Math.max(0, (Number(oldVendorDoc.totalPurchases) || 0) - prevEffectiveAmount)),
                totalPaid: round2(Math.max(0, (Number(oldVendorDoc.totalPaid) || 0) - prevPaidAmount)),
                currentDue: round2(Math.max(0, (Number(oldVendorDoc.currentDue) || 0) - prevRemainingAmount)),
                updatedAt: nowIso,
              },
              true
            );
            vendorBalanceAdjusted = true;
          }
        }
        if (nextVendorId) {
          const newVendorPath = `restaurants/${restaurantId}/vendors/${nextVendorId}`;
          const newVendorDoc = await auth.db.getDocument(newVendorPath);
          if (newVendorDoc) {
            await auth.db.setDocument(
              newVendorPath,
              {
                totalPurchases: round2(Math.max(0, (Number(newVendorDoc.totalPurchases) || 0) + correctedAmount)),
                totalPaid: round2(Math.max(0, (Number(newVendorDoc.totalPaid) || 0) + nextPaidAmount)),
                currentDue: round2(Math.max(0, (Number(newVendorDoc.currentDue) || 0) + nextRemaining)),
                updatedAt: nowIso,
              },
              true
            );
            vendorBalanceAdjusted = true;
          }
        }
      } else if ((differenceAmount !== 0 || paidDiff !== 0 || dueDiff !== 0) && nextVendorId) {
        const vendorPath = `restaurants/${restaurantId}/vendors/${nextVendorId}`;
        const vendorDoc = await auth.db.getDocument(vendorPath);
        if (vendorDoc) {
          await auth.db.setDocument(
            vendorPath,
            {
              totalPurchases: round2(Math.max(0, (Number(vendorDoc.totalPurchases) || 0) + differenceAmount)),
              totalPaid: round2(Math.max(0, (Number(vendorDoc.totalPaid) || 0) + paidDiff)),
              currentDue: round2(Math.max(0, (Number(vendorDoc.currentDue) || 0) + dueDiff)),
              updatedAt: nowIso,
            },
            true
          );
          vendorBalanceAdjusted = true;
        }
      }

      // Create immutable BillCorrectionRecord with full before/after audit details
      const correctionRecord: BillCorrectionRecord = {
        id: correctionId,
        restaurantId,
        originalBillId: bill.id,
        billNumber: nextBillNumber,
        previousBillNumber: prevBillNumber,
        correctedBillNumber: nextBillNumber,
        previousBillDate: prevBillDate,
        correctedBillDate: nextBillDate,
        ...(bill.poId ? { originalPoId: bill.poId } : {}),
        ...(bill.poNumber ? { originalPoNumber: bill.poNumber } : {}),
        vendorId: nextVendorId,
        vendorName: nextVendorName,
        previousVendorId: prevVendorId,
        correctedVendorId: nextVendorId,
        previousVendorName: prevVendorName,
        correctedVendorName: nextVendorName,
        previousOverallDiscount: prevOverallDiscount,
        correctedOverallDiscount: nextDocCalc.appliedOverallDiscount,
        previousPaymentStatus: prevPaymentStatus,
        correctedPaymentStatus: nextPaymentStatus,
        previousPaidAmount: prevPaidAmount,
        correctedPaidAmount: nextPaidAmount,
        previousPaymentMode: prevPaymentMode,
        correctedPaymentMode: nextPaymentMode,
        previousPaymentReference: prevPaymentReference,
        correctedPaymentReference: nextPaymentReference,
        previousNotes: prevNotes,
        correctedNotes: nextNotes,
        headerChanges,
        originalItems: baselineItems,
        correctedItems,
        itemDeltas,
        previousAmount: prevEffectiveAmount,
        correctedAmount,
        differenceAmount,
        supplyType: correctionSupplyType,
        previousTaxableValue: prevDocCalc.totals.taxableValue,
        correctedTaxableValue: nextDocTotals.taxableValue,
        previousTotalDiscount: prevDocCalc.totals.totalDiscount,
        correctedTotalDiscount: nextDocTotals.totalDiscount,
        previousTotalGst: prevDocCalc.totals.totalGst,
        correctedTotalGst: nextDocTotals.totalGst,
        previousRoundOff: prevDocCalc.totals.roundOff,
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

      // Capture immutable originalSnapshot ONCE on the first edit of this bill
      const originalBillAmount = round2(Number(bill.originalTotalAmount ?? bill.netAmount ?? bill.totalAmount ?? 0));
      const totalCumulativeDiff = round2(correctedAmount - originalBillAmount);
      const nextCorrectionCount = priorCorrectionsForBill.length + 1;

      const billUpdatePatch: Record<string, unknown> = {
        vendorId: nextVendorId,
        vendorName: nextVendorName,
        billNumber: nextBillNumber,
        billDate: nextBillDate,
        supplyType: correctionSupplyType,
        overallDiscountAmount: nextDocCalc.appliedOverallDiscount,
        roundOffMode: correctionRoundOffMode,
        roundOff: nextDocTotals.roundOff,
        grossSubtotal: nextDocTotals.grossSubtotal,
        totalDiscount: nextDocTotals.totalDiscount,
        taxableValue: nextDocTotals.taxableValue,
        cgstTotal: nextDocTotals.cgstTotal,
        sgstTotal: nextDocTotals.sgstTotal,
        igstTotal: nextDocTotals.igstTotal,
        totalGst: nextDocTotals.totalGst,
        taxAmount: nextDocTotals.totalGst,
        stockPurchaseSubtotal,
        nonStockPurchaseSubtotal,
        items: correctedItems,
        itemsCount: correctedItems.length,
        totalQuantity: nextDocTotals.totalQuantity,
        totalAmount: correctedAmount,
        netAmount: correctedAmount,
        correctedTotalAmount: correctedAmount,
        correctionAdjustmentTotal: totalCumulativeDiff,
        correctionCount: nextCorrectionCount,
        lastCorrectionAt: nowIso,
        lastCorrectionId: correctionId,
        paidAmount: nextPaidAmount,
        remainingAmount: nextRemaining,
        paymentStatus: nextPaymentStatus,
        paymentMode: nextPaymentMode,
        paymentReference: nextPaymentReference,
        notes: nextNotes,
        updatedAt: nowIso,
      };

      if (bill.originalTotalAmount === undefined) {
        billUpdatePatch.originalTotalAmount = originalBillAmount;
      }

      if (!bill.originalSnapshot || typeof bill.originalSnapshot !== 'object') {
        const snapshot: PurchaseOriginalSnapshot = {
          billNumber: prevBillNumber,
          billDate: prevBillDate,
          vendorId: prevVendorId,
          vendorName: prevVendorName,
          supplyType: prevSupplyType,
          overallDiscountAmount: prevOverallDiscount,
          grossSubtotal: prevDocCalc.totals.grossSubtotal,
          totalDiscount: prevDocCalc.totals.totalDiscount,
          taxableValue: prevDocCalc.totals.taxableValue,
          cgstTotal: prevDocCalc.totals.cgstTotal,
          sgstTotal: prevDocCalc.totals.sgstTotal,
          igstTotal: prevDocCalc.totals.igstTotal,
          totalGst: prevDocCalc.totals.totalGst,
          roundOffMode: prevRoundOffMode,
          roundOff: prevDocCalc.totals.roundOff,
          totalAmount: originalBillAmount,
          netAmount: originalBillAmount,
          paymentStatus: prevPaymentStatus,
          paidAmount: prevPaidAmount,
          paymentMode: prevPaymentMode,
          paymentReference: prevPaymentReference,
          notes: prevNotes,
          items: originalItems,
          capturedAt: nowIso,
        };
        billUpdatePatch.originalSnapshot = snapshot;
      }

      await auth.db.setDocument(billPath, billUpdatePatch, true);

      // Immutable Audit Log
      const auditId = `audit_bcorr_${nowMs()}_${sha256Hex(`${correctionId}:${auth.user.uid}`).slice(0, 8)}`;
      const headerSummary =
        headerChanges.length > 0
          ? ` Header changes: ${headerChanges.map((h) => `${h.label} (${h.oldValue} -> ${h.newValue})`).join(', ')}.`
          : '';
      await auth.db.setDocument(`restaurants/${restaurantId}/auditLogs/${auditId}`, {
        id: auditId,
        actorUid: auth.user.uid,
        actorName,
        actorRole,
        action: 'BILL_CORRECTION_APPLIED',
        entity: 'BillCorrection',
        entityId: correctionId,
        details: `Edited Bill #${nextBillNumber}${
          bill.poNumber ? ` (PO #${bill.poNumber})` : ''
        } for ${nextVendorName}. Amount: ₹${prevEffectiveAmount.toFixed(2)} -> ₹${correctedAmount.toFixed(
          2
        )} (Diff: ${differenceAmount >= 0 ? '+' : ''}₹${differenceAmount.toFixed(
          2
        )}). Stock adjusted: ${anyStockAdjusted ? `Yes (${stockAdjustmentTransactionIds.length} txn)` : 'No'}.${headerSummary} Reason: ${correctionReason}`,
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
        error: err instanceof Error ? err.message : 'Failed to save bill changes.',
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

      if (!ctx.role && !ctx.isSuperAdmin) {
        return res.status(403).json({
          code: 'CROSS_TENANT_FORBIDDEN',
          error: 'You do not have access to this restaurant.',
        });
      }

      if (!ctx.isSuperAdmin && !ctx.isEntitled) {
        return res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'An active subscription or trial is required to edit department issue records.',
        });
      }

      const actorRole = (ctx.role || 'SUPER_ADMIN') as UserRole;
      const customPermissions =
        ctx.member?.permissions && typeof ctx.member.permissions === 'object'
          ? ctx.member.permissions
          : undefined;
      const hasIssueStockPermission = ctx.isSuperAdmin
        ? true
        : hasEffectivePermission(actorRole, customPermissions, 'issue_stock');

      if (!ctx.isSuperAdmin && !canUserEditDepartmentIssue({ role: actorRole, hasIssueStockPermission })) {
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
        if (!legDoc || (legDoc.restaurantId && legDoc.restaurantId !== restaurantId)) {
          return res.status(404).json({
            code: 'ISSUE_NOT_FOUND',
            error: 'Department issue record not found.',
          });
        }
        const tz = String(ctx.restaurant.timezone || 'Asia/Kolkata');
        let resolvedLegacyDate = String(legDoc.createdAt || '').slice(0, 10);
        if (legDoc.issueDate && /^\d{4}-\d{2}-\d{2}$/.test(legDoc.issueDate)) {
          resolvedLegacyDate = legDoc.issueDate;
        } else if (legDoc.createdAt) {
          try {
            const parsed = new Date(legDoc.createdAt);
            if (!Number.isNaN(parsed.getTime())) {
              const parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: tz,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
              }).formatToParts(parsed);
              const y = parts.find((p) => p.type === 'year')?.value;
              const m = parts.find((p) => p.type === 'month')?.value;
              const d = parts.find((p) => p.type === 'day')?.value;
              if (y && m && d) resolvedLegacyDate = `${y}-${m}-${d}`;
            }
          } catch {
            // Keep ISO date fallback if timezone formatting fails
          }
        }
        liveSession = {
          id: sessionId,
          issueNumber: legDoc.issueNumber || `LEGACY-${legDoc.id.slice(-5).toUpperCase()}`,
          issueDate: resolvedLegacyDate,
          issueTime: '00:00',
          timezone: tz,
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
        if (!sessDoc || (sessDoc.restaurantId && sessDoc.restaurantId !== restaurantId)) {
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
        if (itemDoc && (!itemDoc.restaurantId || itemDoc.restaurantId === restaurantId)) {
          itemsById.set(itemId, itemDoc);
        }
      }

      // Only scan subsequent stock transactions when item IDs or quantities are actually changing
      // (date-only / department-only / notes-only corrections never modify live stock balances).
      const origItemsForDiff = Array.isArray(liveSession.items) ? liveSession.items : [];
      const hasLineQtyOrItemChange =
        parsedEditedLines.length !== origItemsForDiff.length ||
        parsedEditedLines.some((line, idx) => {
          const orig = origItemsForDiff[idx];
          if (!orig) return true;
          return (
            String(line.itemId || '').trim() !== String(orig.itemId || '').trim() ||
            Math.abs((Number(line.quantity) || 0) - (Number(orig.quantity) || 0)) > 0.0001
          );
        });

      const subsequentTxnsByItemId = new Map<string, { count: number; lastAt?: string }>();
      if (hasLineQtyOrItemChange) {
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
          const rawErr = txnListErr instanceof Error ? txnListErr.message : String(txnListErr);
          const compactErr = rawErr.replace(/\s+/g, ' ').slice(0, 320);
          console.warn(
            `[validate-issue-edit] stockTransactions check skipped for ${restaurantId}: ${compactErr}`
          );
        }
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

  // ============================================================================
  // 5. AI PURCHASE INVOICE UPLOAD & OCR EXTRACTION
  //    Supports multipart/form-data, raw binary streams, chunked uploads (>3 MB),
  //    and JSON fallback up to 20 MB without server crashes or Base64 JSON bloat.
  // ============================================================================
  const MAX_INVOICE_FILE_BYTES = 20 * 1024 * 1024; // 20 MB raw invoice document limit
  const MAX_INVOICE_CHUNK_BYTES = 3 * 1024 * 1024; // 3 MB max per chunk
  const CHUNK_SESSION_TTL_MS = 15 * 60 * 1000;
  const CHUNK_BASE_DIR = path.resolve(os.tmpdir(), 'stoqo-invoice-chunks');

  const ALLOWED_INVOICE_MIME_TYPES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
  ]);

  function normalizeInvoiceMimeType(rawMime: unknown, fileName?: string): string {
    const lower = String(rawMime || '').split(';')[0].trim().toLowerCase();
    if (lower === 'image/jpg') return 'image/jpeg';
    if (ALLOWED_INVOICE_MIME_TYPES.has(lower)) return lower;
    const ext = String(fileName || '').split('.').pop()?.toLowerCase() || '';
    if (ext === 'pdf') return 'application/pdf';
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    return lower;
  }

  class UploadPayloadError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  async function readRequestBinaryBuffer(req: Request, maxBytes: number): Promise<Buffer> {
    const reqAny = req as any;
    if (Buffer.isBuffer(reqAny.rawBody)) {
      if (reqAny.rawBody.length > maxBytes) {
        throw new UploadPayloadError(
          413,
          'FILE_TOO_LARGE',
          `Uploaded payload exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MB maximum limit.`
        );
      }
      return reqAny.rawBody;
    }

    const contentLengthHeader = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
      req.resume();
      throw new UploadPayloadError(
        413,
        'FILE_TOO_LARGE',
        `Uploaded file (${(contentLengthHeader / (1024 * 1024)).toFixed(1)} MB) exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit.`
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new UploadPayloadError(
            413,
            'FILE_TOO_LARGE',
            `Uploaded file exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit.`
          );
        }
        chunks.push(buf);
      }
    } catch (streamErr: any) {
      if (streamErr instanceof UploadPayloadError) throw streamErr;
      throw new UploadPayloadError(
        400,
        'UPLOAD_STREAM_ERROR',
        streamErr?.message || 'Upload connection was interrupted while sending the invoice file. Please retry.'
      );
    }
    return Buffer.concat(chunks);
  }

  function decodeRfc5987Value(rawVal: string): string {
    const stripped = rawVal.replace(/^UTF-8''/i, '').replace(/^utf-8''/i, '');
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }

  function parseMultipartFormData(
    rawBuf: Buffer,
    contentTypeHeader: string
  ): {
    fields: Record<string, string>;
    fileBuffer: Buffer | null;
    fileName: string;
    mimeType: string;
  } {
    const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = boundaryMatch?.[1] || boundaryMatch?.[2] || '';
    if (!boundary) {
      throw new UploadPayloadError(400, 'INVALID_MULTIPART', 'Missing multipart boundary header.');
    }

    const boundaryMarker = Buffer.from(`--${boundary}`, 'latin1');
    const crlfCrlf = Buffer.from('\r\n\r\n', 'latin1');
    const lfLf = Buffer.from('\n\n', 'latin1');
    const fields: Record<string, string> = {};
    let fileBuffer: Buffer | null = null;
    let fileName = '';
    let mimeType = '';

    let pos = rawBuf.indexOf(boundaryMarker);
    while (pos >= 0) {
      pos += boundaryMarker.length;
      // Closing boundary `--`
      if (rawBuf[pos] === 0x2d && rawBuf[pos + 1] === 0x2d) break;
      if (rawBuf[pos] === 0x0d && rawBuf[pos + 1] === 0x0a) pos += 2;
      else if (rawBuf[pos] === 0x0a) pos += 1;

      const nextBoundaryPos = rawBuf.indexOf(boundaryMarker, pos);
      if (nextBoundaryPos < 0) break;

      const crlfHeaderEnd = rawBuf.indexOf(crlfCrlf, pos);
      const lfHeaderEnd = rawBuf.indexOf(lfLf, pos);
      let headerEnd = -1;
      let separatorLen = 4;

      if (crlfHeaderEnd >= 0 && (lfHeaderEnd < 0 || crlfHeaderEnd <= lfHeaderEnd)) {
        headerEnd = crlfHeaderEnd;
        separatorLen = 4;
      } else if (lfHeaderEnd >= 0) {
        headerEnd = lfHeaderEnd;
        separatorLen = 2;
      }

      if (headerEnd < 0 || headerEnd > nextBoundaryPos) {
        pos = nextBoundaryPos;
        continue;
      }

      const headerText = rawBuf.subarray(pos, headerEnd).toString('utf8');
      let bodyEnd = nextBoundaryPos;
      if (bodyEnd >= 2 && rawBuf[bodyEnd - 2] === 0x0d && rawBuf[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 2;
      } else if (bodyEnd >= 1 && rawBuf[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 1;
      }
      const partBody = rawBuf.subarray(headerEnd + separatorLen, Math.max(headerEnd + separatorLen, bodyEnd));

      const dispMatch = headerText.match(/content-disposition:\s*form-data;([^\r\n]+)/i);
      const dispAttrs = dispMatch?.[1] || '';
      const nameMatch = dispAttrs.match(/\bname=(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
      const fieldName = nameMatch?.[1] || nameMatch?.[2] || nameMatch?.[3] || '';
      const fileNameMatch = dispAttrs.match(/\bfilename=(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i);
      const fileNameExtMatch = dispAttrs.match(/\bfilename\*=([^;\r\n]+)/i);
      const partMimeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);

      if (fileNameMatch || fileNameExtMatch) {
        if (!fileBuffer || fieldName === 'file') {
          fileBuffer = partBody;
          const decodedExtName = fileNameExtMatch?.[1]
            ? decodeRfc5987Value(fileNameExtMatch[1].trim().replace(/^["']|["']$/g, ''))
            : '';
          fileName =
            decodedExtName ||
            fileNameMatch?.[1] ||
            fileNameMatch?.[2] ||
            fileNameMatch?.[3] ||
            'invoice';
          mimeType = (partMimeMatch?.[1] || '').trim().toLowerCase();
        }
      } else if (fieldName) {
        fields[fieldName] = partBody.toString('utf8');
      }

      pos = nextBoundaryPos;
    }

    return { fields, fileBuffer, fileName, mimeType };
  }

  function resolveSafeChunkSessionDir(uid: string, uploadId: string): string {
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
      throw new UploadPayloadError(400, 'INVALID_UPLOAD_ID', 'Invalid upload session identifier.');
    }
    const safeUid = sanitizeIdPart(uid) || 'user';
    const sessionDir = path.resolve(CHUNK_BASE_DIR, `${safeUid}_${uploadId}`);
    if (!sessionDir.startsWith(CHUNK_BASE_DIR + path.sep)) {
      throw new UploadPayloadError(400, 'INVALID_UPLOAD_ID', 'Invalid chunk session path.');
    }
    return sessionDir;
  }

  async function pruneExpiredChunkSessions(): Promise<void> {
    try {
      if (!fs.existsSync(CHUNK_BASE_DIR)) return;
      const entries = await fs.promises.readdir(CHUNK_BASE_DIR, { withFileTypes: true });
      const cutoff = Date.now() - CHUNK_SESSION_TTL_MS;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirPath = path.resolve(CHUNK_BASE_DIR, entry.name);
        if (!dirPath.startsWith(CHUNK_BASE_DIR + path.sep)) continue;
        try {
          const stat = await fs.promises.stat(dirPath);
          if (stat.mtimeMs < cutoff) {
            await fs.promises.rm(dirPath, { recursive: true, force: true });
          }
        } catch {
          // ignore concurrent cleanup
        }
      }
    } catch {
      // non-fatal cleanup
    }
  }

  async function authorizeInvoiceScanRequest(req: Request, restaurantId: string) {
    const auth = await authenticateRequest(req);
    if (auth.ok === false) {
      return { ok: false as const, status: auth.status, code: auth.code, error: auth.error };
    }
    if (!isValidTenantId(restaurantId)) {
      return {
        ok: false as const,
        status: 400,
        code: 'INVALID_REQUEST',
        error: 'Valid restaurantId is required.',
      };
    }

    const ctx = await resolveTenantContext(auth.db, restaurantId, auth.user);
    if (!ctx.restaurant || ctx.isDeleted) {
      return { ok: false as const, status: 404, code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' };
    }
    if (!ctx.role && !ctx.isSuperAdmin) {
      return {
        ok: false as const,
        status: 403,
        code: 'CROSS_TENANT_FORBIDDEN',
        error: 'You do not have access to this restaurant.',
      };
    }

    const actorRole = String(ctx.role || 'DEPARTMENT_STAFF').toUpperCase() as UserRole;
    const canScan =
      ctx.isSuperAdmin ||
      ['OWNER', 'MANAGER', 'STOREKEEPER'].includes(actorRole) ||
      hasEffectivePermission(actorRole, ctx.member?.permissions, 'create_inward') ||
      hasEffectivePermission(actorRole, ctx.member?.permissions, 'receive_po');

    if (!canScan) {
      return {
        ok: false as const,
        status: 403,
        code: 'ROLE_FORBIDDEN',
        error: 'Only Owner, Manager, Storekeeper, or authorized procurement staff can scan invoices.',
      };
    }

    if (!ctx.isEntitled && !ctx.isSuperAdmin) {
      return {
        ok: false as const,
        status: 402,
        code: 'SUBSCRIPTION_REQUIRED',
        error: 'An active subscription or trial is required to use AI invoice scanning.',
      };
    }

    return { ok: true as const, user: auth.user };
  }

  const INVOICE_PRIMARY_MODEL = 'gemini-3.5-flash-lite';
  const INVOICE_FALLBACK_MODEL = 'gemini-helium';
  const INVOICE_TOTAL_BUDGET_MS = 48_000;
  const INVOICE_PAGE_TEXT_BUDGET_MS = 22_000;
  const INVOICE_PAGE_IMAGE_BUDGET_MS = 28_000;
  const INVOICE_PRIMARY_MAX_ATTEMPT_MS = 26_000;
  const INVOICE_FALLBACK_MAX_ATTEMPT_MS = 22_000;

  function getConfiguredGeminiApiKey(): string | null {
    const raw = (process.env.GEMINI_API_KEY || '').trim();
    if (!raw || raw === 'MY_GEMINI_API_KEY' || raw.startsWith('YOUR_') || raw.length < 15) {
      return null;
    }
    return raw;
  }

  function extractTextFromInteraction(interaction: any): string {
    if (interaction?.status === 'failed') {
      const firstErr = Array.isArray(interaction?.errors) ? interaction.errors[0] : null;
      const errMsg = String(firstErr?.message || interaction?.error?.message || 'Gemini interaction failed.').trim();
      const errStatus = Number(firstErr?.code || 503);
      const err: any = new Error(errMsg);
      if (errStatus >= 400 && errStatus < 600) err.status = errStatus;
      throw err;
    }

    if (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) {
      return interaction.output_text.trim();
    }

    const outputs = Array.isArray(interaction?.outputs) ? interaction.outputs : [];
    const outputJoined = outputs
      .filter((o: any) => o?.type === 'text' && typeof o?.text === 'string')
      .map((o: any) => o.text)
      .join('')
      .trim();
    if (outputJoined) return outputJoined;

    const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (step?.type !== 'model_output') continue;
      const content = Array.isArray(step?.content) ? step.content : [];
      const joined = content
        .filter((c: any) => c?.type === 'text' && typeof c?.text === 'string')
        .map((c: any) => c.text)
        .join('')
        .trim();
      if (joined) return joined;
    }
    return '';
  }

  function stripJsonCodeFences(raw: string): string {
    const trimmed = raw.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenced?.[1]) return fenced[1].trim();
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }

  function recoverTruncatedInvoiceJson(rawText: string): any | null {
    const itemsKeyIdx = rawText.search(/"items"\s*:\s*\[/);
    if (itemsKeyIdx < 0) return null;
    const arrayStart = rawText.indexOf('[', itemsKeyIdx);
    if (arrayStart < 0) return null;

    let inStr = false;
    let escaped = false;
    let objDepth = 0;
    let lastCompleteObjEnd = -1;

    for (let i = arrayStart + 1; i < rawText.length; i += 1) {
      const ch = rawText[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        if (inStr) escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === '{') {
        objDepth += 1;
      } else if (ch === '}') {
        objDepth -= 1;
        if (objDepth === 0) {
          lastCompleteObjEnd = i;
        }
      }
    }

    if (lastCompleteObjEnd <= arrayStart) return null;
    const salvaged = `${rawText.slice(0, lastCompleteObjEnd + 1)}]}`;
    try {
      const parsed = JSON.parse(salvaged);
      if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
        parsed.warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
        parsed.warnings.push(
          'Invoice was very large and reached output length limits; please verify the last few rows and totals.'
        );
        return parsed;
      }
    } catch {
      // ignore if salvage failed
    }
    return null;
  }

  function parseExtractedInvoiceJson(rawOutput: string): any {
    const cleaned = stripJsonCodeFences(rawOutput);
    try {
      return JSON.parse(cleaned);
    } catch {
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          return JSON.parse(jsonMatch[0]);
        } catch {
          // continue to truncation salvage
        }
      }
      const recovered = recoverTruncatedInvoiceJson(cleaned);
      if (recovered) {
        return recovered;
      }
      throw new UploadPayloadError(
        422,
        'AI_PARSE_FAILED',
        'Invoice formatting could not be structured automatically. You can retry or enter details manually while keeping the bill attached.'
      );
    }
  }

  function classifyGeminiExtractionError(err: any): {
    status: number;
    code: string;
    message: string;
    retryable: boolean;
    tryFallbackModel: boolean;
  } {
    if (err instanceof UploadPayloadError) {
      return {
        status: err.status,
        code: err.code,
        message: err.message,
        retryable: false,
        tryFallbackModel: false,
      };
    }

    const rawStatus = Number(err?.status || err?.statusCode || 0);
    const rawMsg = String(err?.message || err || '').trim();
    const lowerMsg = rawMsg.toLowerCase();

    if (
      rawStatus === 402 ||
      lowerMsg.includes('prepayment credits are depleted') ||
      lowerMsg.includes('credits are depleted') ||
      (lowerMsg.includes('billing') && lowerMsg.includes('depleted')) ||
      lowerMsg.includes('payment_required')
    ) {
      return {
        status: 402,
        code: 'AI_CREDITS_DEPLETED',
        message:
          'Gemini API prepayment credits are depleted for this project. Please add billing credits in AI Studio or select a funded API key in Settings > Secrets, then tap Retry Scan.',
        retryable: false,
        tryFallbackModel: false,
      };
    }

    if (
      rawStatus === 401 ||
      rawStatus === 403 ||
      lowerMsg.includes('api_key_invalid') ||
      lowerMsg.includes('api key not valid') ||
      lowerMsg.includes('permission_denied') ||
      lowerMsg.includes('permission denied') ||
      lowerMsg.includes('unauthorized')
    ) {
      return {
        status: 403,
        code: 'AI_KEY_INVALID',
        message:
          'The configured Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
        retryable: false,
        tryFallbackModel: false,
      };
    }

    if (
      lowerMsg.includes('password') ||
      lowerMsg.includes('encrypted pdf') ||
      lowerMsg.includes('unable to process input image') ||
      lowerMsg.includes('invalid image') ||
      lowerMsg.includes('corrupt') ||
      lowerMsg.includes('no pages')
    ) {
      return {
        status: 422,
        code: 'INVALID_INVOICE_FILE',
        message:
          'This invoice file could not be decoded (it may be password-protected, corrupted, or in an unsupported encoding). Please upload a clear JPG, PNG, WEBP, or unlocked PDF.',
        retryable: false,
        tryFallbackModel: false,
      };
    }

    if (rawStatus === 404 || lowerMsg.includes('not found') || lowerMsg.includes('model not found')) {
      return {
        status: 404,
        code: 'AI_MODEL_NOT_FOUND',
        message: 'Requested AI extraction model is unavailable right now. Switching fallback model or retrying.',
        retryable: false,
        tryFallbackModel: true,
      };
    }

    if (rawStatus === 400 || lowerMsg.includes('invalid_argument')) {
      return {
        status: 422,
        code: 'AI_INVALID_REQUEST',
        message: rawMsg
          ? `AI scanner rejected this document (${rawMsg.slice(0, 160)}). Please retry or try a clearer PDF/photo.`
          : 'AI scanner could not process this document format. Please retry or try a clearer PDF/photo.',
        retryable: false,
        tryFallbackModel: true,
      };
    }

    if (rawStatus === 429 || lowerMsg.includes('resource_exhausted') || lowerMsg.includes('rate limit') || lowerMsg.includes('quota')) {
      return {
        status: 429,
        code: 'AI_RATE_LIMITED',
        message:
          'AI invoice scanner hit a temporary rate or quota limit. Please wait a moment and tap Retry Scan (or upgrade billing tier in Settings > Secrets).',
        retryable: true,
        tryFallbackModel: true,
      };
    }

    const isTimeoutOrNetwork =
      err?.name === 'AbortError' ||
      lowerMsg.includes('timeout') ||
      lowerMsg.includes('timed out') ||
      lowerMsg.includes('fetch failed') ||
      lowerMsg.includes('econnreset') ||
      lowerMsg.includes('socket hang up') ||
      lowerMsg.includes('etimedout');

    if (isTimeoutOrNetwork || rawStatus === 500 || rawStatus === 502 || rawStatus === 503 || rawStatus === 504) {
      const compactDetail = rawMsg ? ` (${rawMsg.replace(/\s+/g, ' ').slice(0, 120)})` : '';
      return {
        status: rawStatus >= 500 ? rawStatus : 503,
        code: isTimeoutOrNetwork ? 'AI_TIMEOUT' : 'AI_TEMPORARY_ERROR',
        message: `AI invoice extraction ${isTimeoutOrNetwork ? 'timed out' : 'encountered a temporary upstream error'}${compactDetail}. Your file is still attached — please tap Retry Scan.`,
        retryable: !isTimeoutOrNetwork,
        tryFallbackModel: true,
      };
    }

    return {
      status: rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500,
      code: 'AI_SCAN_ERROR',
      message: rawMsg || 'Failed to extract invoice data automatically. Please retry or review manually.',
      retryable: false,
      tryFallbackModel: false,
    };
  }

  async function sleepMs(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForUploadedGeminiFileActive(
    ai: GoogleGenAI,
    fileName: string,
    maxWaitMs = 10_000
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1_000, maxWaitMs);
    while (Date.now() < deadline) {
      try {
        const info: any = await ai.files.get({ name: fileName });
        const state = String(info?.state || '').toUpperCase();
        if (!state || state === 'ACTIVE') return;
        if (state === 'FAILED') {
          throw new Error('Uploaded PDF could not be processed by Gemini Files API.');
        }
      } catch (err: any) {
        if (String(err?.message || '').includes('could not be processed')) {
          throw err;
        }
        return;
      }
      await sleepMs(800);
    }
  }

  function createGeminiClient(apiKey: string, timeoutMs: number): GoogleGenAI {
    return new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: Math.max(4_000, Math.round(timeoutMs)),
      },
    });
  }

  const COMPACT_INVOICE_EXTRACTION_SCHEMA = {
    type: 'object',
    properties: {
      v: { type: 'string', description: 'Vendor/supplier business name.' },
      vg: { type: 'string', description: 'Supplier 15-char GSTIN if printed.' },
      no: { type: 'string', description: 'Invoice/bill number.' },
      dt: { type: 'string', description: 'Invoice date as YYYY-MM-DD (prefer DD/MM/YYYY).' },
      st: {
        type: 'string',
        enum: ['INTRA', 'INTER'],
        description: 'INTRA for CGST+SGST, INTER for IGST.',
      },
      od: { type: 'number', description: 'Overall invoice-level discount amount (0 if none).' },
      op: { type: 'number', description: 'Overall invoice-level discount percent (0 if none).' },
      tt: { type: 'number', description: 'Document taxable total before GST.' },
      ct: { type: 'number', description: 'Document CGST total.' },
      sgt: { type: 'number', description: 'Document SGST total.' },
      it: { type: 'number', description: 'Document IGST total.' },
      tg: { type: 'number', description: 'Document total GST.' },
      ro: { type: 'number', description: 'Signed round-off adjustment (0 if none).' },
      gt: { type: 'number', description: 'Final printed net grand total payable.' },
      pc: { type: 'number', description: 'Pages read in this call.' },
      cf: { type: 'string', enum: ['H', 'M', 'L'], description: 'Overall confidence.' },
      uf: { type: 'array', items: { type: 'string' }, description: 'Uncertain header fields.' },
      w: { type: 'array', items: { type: 'string' }, description: 'Warnings (blurry, inclusive tax, etc.).' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            n: { type: 'string', description: 'Product/service description.' },
            h: { type: 'string', description: 'HSN or SAC code.' },
            q: { type: 'number', description: 'Billed quantity.' },
            u: { type: 'string', description: 'Unit (kg, g, ltr, pcs, pkt, box, bag, etc.).' },
            r: { type: 'number', description: 'Pre-tax per-unit rate before line discount.' },
            dp: { type: 'number', description: 'Line discount % if printed.' },
            da: { type: 'number', description: 'Line discount amount if fixed/printed.' },
            ta: { type: 'number', description: 'Line taxable value after discount before GST.' },
            g: { type: 'number', description: 'Total GST % for THIS item (0, 5, 12, 18, 28, etc.).' },
            cp: { type: 'number', description: 'Line CGST % only if needed.' },
            sp: { type: 'number', description: 'Line SGST % only if needed.' },
            ip: { type: 'number', description: 'Line IGST % only if needed.' },
            ca: { type: 'number', description: 'Line CGST amount if printed.' },
            sa: { type: 'number', description: 'Line SGST amount if printed.' },
            ia: { type: 'number', description: 'Line IGST amount if printed.' },
            fa: { type: 'number', description: 'Line final amount incl. GST.' },
            cf: { type: 'string', enum: ['H', 'M', 'L'], description: 'Row confidence.' },
            uf: { type: 'array', items: { type: 'string' }, description: 'Uncertain row fields.' },
          },
          required: ['n', 'q', 'u', 'r', 'g'],
        },
      },
    },
    required: ['items'],
  };

  const COMPACT_INVOICE_SYSTEM_INSTRUCTION =
    'Extract Indian GST purchase invoice data into compact JSON. Return EVERY line item on the provided page(s) faithfully — never summarize, skip, invent, or emit subtotal/total/C-F/B-F rows as items. ' +
    'Rules: (1) Per-item GST% (0%, 5%, 12%, 18%, 28%): NEVER force one GST rate across mixed-rate items; sum CGST%+SGST% into g (st=INTRA), or IGST% into g (st=INTER). If non-GST/exempt bill, set g=0, tg=0. ' +
    '(2) Keep HSN/SAC (h), qty (q), unit (u), pre-tax unit rate (r). If printed rates are tax-inclusive, back-calculate pre-tax rate and note in w. ' +
    '(3) Distinguish line discount (dp for %, da for fixed amount) from overall invoice discount (od/op). Extract signed round-off (ro) and printed grand total (gt) when visible on this page. ' +
    '(4) Convert dates to YYYY-MM-DD (Indian DD/MM/YYYY). ' +
    '(5) Omit zero/empty optional fields to stay concise. Set cf=L/M honestly if ink is faded/handwritten/cropped.';

  async function extractInvoiceWithGemini(params: {
    fileBuffer?: Buffer;
    mimeType?: string;
    pageText?: string;
    pageIndex?: number;
    totalPages?: number;
    fileName: string;
    mode?: string;
    expectedVendorName?: string;
    poNumber?: string;
    budgetMs?: number;
  }) {
    const tStart = Date.now();
    const geminiApiKey = getConfiguredGeminiApiKey();
    if (!geminiApiKey) {
      throw new UploadPayloadError(
        503,
        'AI_KEY_MISSING',
        'GEMINI_API_KEY is not configured on this server. Please configure your Gemini API key in Settings > Secrets to enable automatic invoice extraction.'
      );
    }

    const isTextMode = typeof params.pageText === 'string' && params.pageText.trim().length > 0;
    const isPageScoped = Number.isInteger(params.pageIndex) && Number.isInteger(params.totalPages) && (params.totalPages || 0) >= 1;
    const sourceLabel: 'TEXT' | 'IMAGE' | 'PDF' = isTextMode
      ? 'TEXT'
      : params.mimeType === 'application/pdf'
        ? 'PDF'
        : 'IMAGE';

    const effectiveBudgetMs =
      params.budgetMs ||
      (isTextMode
        ? INVOICE_PAGE_TEXT_BUDGET_MS
        : isPageScoped
          ? INVOICE_PAGE_IMAGE_BUDGET_MS
          : INVOICE_TOTAL_BUDGET_MS);

    const extractionDeadline = Date.now() + effectiveBudgetMs;
    const isLargeDocument =
      !isTextMode && Boolean(params.fileBuffer && params.fileBuffer.length > 4.5 * 1024 * 1024);
    const filesClient = isLargeDocument ? createGeminiClient(geminiApiKey, 15_000) : null;

    const pageLabel = isPageScoped
      ? `Page ${(params.pageIndex || 0) + 1} of ${params.totalPages}. Extract header fields (if visible) and ALL line items on THIS page.`
      : 'Extract header fields, tax totals, discounts, round-off, and ALL line items across all pages.';

    const poHint =
      params.mode === 'PO_RECEIVE' && (params.expectedVendorName || params.poNumber)
        ? `PO Context: ${params.poNumber || ''} (${params.expectedVendorName || ''}). Extract ACTUAL invoice values only.`
        : '';

    let uploadedGeminiFileName: string | null = null;
    let inputBlocks: any[] = [];
    let payloadBytes = 0;

    if (isTextMode) {
      const trimmedText = params.pageText!.trim().slice(0, 60_000);
      payloadBytes = Buffer.byteLength(trimmedText, 'utf8');
      inputBlocks = [
        {
          type: 'text',
          text: `${pageLabel}${poHint ? ' ' + poHint : ''}\nFile: ${String(params.fileName || 'invoice')}\n\nINVOICE TEXT:\n${trimmedText}`,
        },
      ];
    } else if (params.fileBuffer && params.mimeType) {
      payloadBytes = params.fileBuffer.length;
      const contentKind: 'document' | 'image' =
        params.mimeType === 'application/pdf' ? 'document' : 'image';

      let mediaBlock: {
        type: 'document' | 'image';
        mime_type: any;
        uri?: string;
        data?: string;
      };

      if (isLargeDocument && filesClient) {
        try {
          const blob = new Blob([new Uint8Array(params.fileBuffer)], { type: params.mimeType });
          const uploaded = await filesClient.files.upload({
            file: blob,
            config: {
              mimeType: params.mimeType,
              displayName: String(params.fileName || 'invoice').slice(0, 100),
            },
          });
          if (uploaded?.uri) {
            uploadedGeminiFileName = uploaded.name || null;
            if (uploadedGeminiFileName) {
              const waitBudget = Math.min(8_000, Math.max(2_000, extractionDeadline - Date.now() - 18_000));
              await waitForUploadedGeminiFileActive(filesClient, uploadedGeminiFileName, waitBudget);
            }
            mediaBlock = {
              type: contentKind,
              mime_type: params.mimeType as any,
              uri: uploaded.uri,
            };
          } else {
            mediaBlock = {
              type: contentKind,
              mime_type: params.mimeType as any,
              data: params.fileBuffer.toString('base64'),
            };
          }
        } catch (filesErr) {
          console.warn('Gemini Files API upload skipped; falling back to inline content:', filesErr);
          mediaBlock = {
            type: contentKind,
            mime_type: params.mimeType as any,
            data: params.fileBuffer.toString('base64'),
          };
        }
      } else {
        mediaBlock = {
          type: contentKind,
          mime_type: params.mimeType as any,
          data: params.fileBuffer.toString('base64'),
        };
      }

      inputBlocks = [
        mediaBlock,
        {
          type: 'text',
          text: `${pageLabel}${poHint ? ' ' + poHint : ''} Return strict compact JSON.`,
        },
      ];
    } else {
      throw new UploadPayloadError(400, 'MISSING_FILE', 'Invoice page text or file data is required.');
    }

    const prepMs = Date.now() - tStart;
    const modelChain = [INVOICE_PRIMARY_MODEL, INVOICE_FALLBACK_MODEL];
    let lastClassified: ReturnType<typeof classifyGeminiExtractionError> | null = null;

    try {
      for (let mIdx = 0; mIdx < modelChain.length; mIdx += 1) {
        const modelName = modelChain[mIdx];
        const maxAttempts = mIdx === 0 ? 2 : 1;
        const modelMaxTimeout =
          mIdx === 0 ? INVOICE_PRIMARY_MAX_ATTEMPT_MS : INVOICE_FALLBACK_MAX_ATTEMPT_MS;
        const thinkingLevel: 'minimal' | 'low' =
          modelName === 'gemini-3.5-flash-lite' ? 'minimal' : 'low';
        const maxOutputTokens = isPageScoped ? 8192 : 24576;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const remainingMs = extractionDeadline - Date.now();
          if (remainingMs < 3_500) {
            if (lastClassified) {
              throw new UploadPayloadError(
                lastClassified.status,
                lastClassified.code,
                lastClassified.message
              );
            }
            throw new UploadPayloadError(
              504,
              'AI_TIMEOUT',
              'AI invoice extraction timed out before finishing. Your file is still attached — please retry.'
            );
          }

          const attemptTimeoutMs = Math.min(modelMaxTimeout, remainingMs);
          const aiAttemptClient = createGeminiClient(geminiApiKey, attemptTimeoutMs);
          const tAiStart = Date.now();

          try {
            const interaction = await aiAttemptClient.interactions.create({
              model: modelName,
              input: inputBlocks as any,
              system_instruction: COMPACT_INVOICE_SYSTEM_INSTRUCTION,
              generation_config: {
                thinking_level: thinkingLevel,
                max_output_tokens: maxOutputTokens,
              },
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: COMPACT_INVOICE_EXTRACTION_SCHEMA,
              },
              store: false,
            });

            const aiMs = Date.now() - tAiStart;
            const rawOutput = extractTextFromInteraction(interaction);
            if (!rawOutput) {
              throw new UploadPayloadError(
                422,
                'AI_EMPTY_EXTRACTION',
                'Could not read text from this invoice page. Please try a clearer image/PDF or retry.'
              );
            }

            const tParseStart = Date.now();
            const parsedCompact = parseExtractedInvoiceJson(rawOutput);
            const expandedRaw = expandCompactInvoicePayload(parsedCompact);
            const normalizedInvoice = normalizeRawAiInvoicePayload(expandedRaw);
            const parseMs = Date.now() - tParseStart;
            const totalMs = Date.now() - tStart;

            console.log(
              `[InvoiceScanTiming] source=${sourceLabel} model=${modelName} think=${thinkingLevel} page=${isPageScoped ? `${(params.pageIndex || 0) + 1}/${params.totalPages}` : 'ALL'} bytes=${payloadBytes} prepMs=${prepMs} aiMs=${aiMs} parseMs=${parseMs} totalMs=${totalMs} items=${normalizedInvoice.items.length} outChars=${rawOutput.length}`
            );

            return {
              invoice: normalizedInvoice,
              model: modelName,
              source: sourceLabel,
              timings: {
                prepMs,
                aiMs,
                parseMs,
                totalMs,
                outputChars: rawOutput.length,
              },
            };
          } catch (attemptErr: any) {
            const aiFailMs = Date.now() - tAiStart;
            const classified = classifyGeminiExtractionError(attemptErr);
            lastClassified = classified;

            console.warn(
              `[InvoiceScanTiming] FAIL source=${sourceLabel} model=${modelName} attempt=${attempt} page=${isPageScoped ? `${(params.pageIndex || 0) + 1}/${params.totalPages}` : 'ALL'} aiMs=${aiFailMs} code=${classified.code}`
            );

            if (!classified.retryable && !classified.tryFallbackModel) {
              throw new UploadPayloadError(classified.status, classified.code, classified.message);
            }

            const skipSameModelRetry =
              classified.code === 'AI_RATE_LIMITED' ||
              classified.code === 'AI_MODEL_NOT_FOUND' ||
              classified.code === 'AI_INVALID_REQUEST';

            const remainingAfterFail = extractionDeadline - Date.now();
            if (
              !skipSameModelRetry &&
              classified.retryable &&
              attempt < maxAttempts &&
              remainingAfterFail >= 7_000
            ) {
              await sleepMs(350 * attempt);
              continue;
            }

            if (classified.tryFallbackModel && mIdx < modelChain.length - 1 && remainingAfterFail >= 5_000) {
              console.warn(
                `Invoice extraction switching from ${modelName} to ${modelChain[mIdx + 1]} after ${classified.code}`
              );
              break;
            }

            throw new UploadPayloadError(classified.status, classified.code, classified.message);
          }
        }
      }

      if (lastClassified) {
        throw new UploadPayloadError(lastClassified.status, lastClassified.code, lastClassified.message);
      }
      throw new UploadPayloadError(
        503,
        'AI_TEMPORARY_ERROR',
        'AI invoice extraction is temporarily unavailable. Your file is still attached — please retry.'
      );
    } finally {
      if (uploadedGeminiFileName && filesClient) {
        filesClient.files.delete({ name: uploadedGeminiFileName }).catch(() => {});
      }
    }
  }

  // Safe readiness check (never exposes API keys or secrets)
  router.get('/scan-invoice-status', async (req: Request, res: Response) => {
    try {
      const auth = await authenticateRequest(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ code: auth.code, error: auth.error });
      }
      const configured = Boolean(getConfiguredGeminiApiKey());
      return res.json({
        ok: true,
        configured,
        model: INVOICE_PRIMARY_MODEL,
        fallbackModel: INVOICE_FALLBACK_MODEL,
        maxUploadBytes: MAX_INVOICE_FILE_BYTES,
        ...(configured
          ? {}
          : {
              code: 'AI_KEY_MISSING',
              error: 'GEMINI_API_KEY is not configured on this server.',
            }),
      });
    } catch (err: any) {
      return res.status(500).json({
        ok: false,
        code: 'STATUS_CHECK_FAILED',
        error: err?.message || 'Unable to verify AI scanner readiness.',
      });
    }
  });

  // Direct multipart/form-data, application/octet-stream, or legacy JSON scan route
  router.post('/scan-invoice', async (req: Request, res: Response) => {
    try {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();

      let restaurantId = '';
      let fileBuffer: Buffer | null = null;
      let rawMimeType = '';
      let fileName = 'invoice';
      let mode = 'PURCHASE_INWARD';
      let expectedVendorName = '';
      let poNumber = '';

      if (contentType.includes('multipart/form-data')) {
        const rawBody = await readRequestBinaryBuffer(req, MAX_INVOICE_FILE_BYTES + 2 * 1024 * 1024);
        const parsed = parseMultipartFormData(rawBody, String(req.headers['content-type'] || ''));
        restaurantId = parsed.fields.restaurantId || '';
        fileBuffer = parsed.fileBuffer;
        rawMimeType = parsed.fields.mimeType || parsed.mimeType || '';
        fileName = parsed.fields.fileName || parsed.fileName || 'invoice';
        mode = parsed.fields.mode || 'PURCHASE_INWARD';
        expectedVendorName = parsed.fields.expectedVendorName || '';
        poNumber = parsed.fields.poNumber || '';
      } else if (contentType.includes('application/octet-stream')) {
        fileBuffer = await readRequestBinaryBuffer(req, MAX_INVOICE_FILE_BYTES);
        restaurantId = String(req.headers['x-restaurant-id'] || '').trim();
        rawMimeType = String(req.headers['x-mime-type'] || '').trim();
        const safeDecode = (val: unknown, fallback = '') => {
          try {
            return decodeURIComponent(String(val || fallback));
          } catch {
            return String(val || fallback);
          }
        };
        fileName = safeDecode(req.headers['x-file-name'], 'invoice');
        mode = String(req.headers['x-scan-mode'] || 'PURCHASE_INWARD').trim();
        expectedVendorName = safeDecode(req.headers['x-expected-vendor'], '');
        poNumber = safeDecode(req.headers['x-po-number'], '');
      } else {
        const body = req.body || {};
        restaurantId = String(body.restaurantId || '');
        rawMimeType = String(body.mimeType || '');
        fileName = String(body.fileName || 'invoice');
        mode = String(body.mode || 'PURCHASE_INWARD');
        expectedVendorName = String(body.expectedVendorName || '');
        poNumber = String(body.poNumber || '');
        if (typeof body.fileBase64 === 'string' && body.fileBase64.trim()) {
          const cleanBase64 = body.fileBase64.replace(/^data:[^;]+;base64,/, '').trim();
          fileBuffer = Buffer.from(cleanBase64, 'base64');
        }
      }

      const authCheck = await authorizeInvoiceScanRequest(req, restaurantId);
      if (authCheck.ok === false) {
        return res.status(authCheck.status).json({ code: authCheck.code, error: authCheck.error });
      }

      if (!fileBuffer || fileBuffer.length <= 0) {
        return res.status(400).json({
          code: 'MISSING_FILE',
          error: 'Invoice file data is required.',
        });
      }

      if (fileBuffer.length > MAX_INVOICE_FILE_BYTES) {
        return res.status(413).json({
          code: 'FILE_TOO_LARGE',
          error: 'Invoice file exceeds the 20 MB maximum upload limit. Please compress or split the document.',
        });
      }

      const normalizedMime = normalizeInvoiceMimeType(rawMimeType, fileName);
      if (!ALLOWED_INVOICE_MIME_TYPES.has(normalizedMime)) {
        return res.status(400).json({
          code: 'UNSUPPORTED_FILE_TYPE',
          error: 'Unsupported file format. Please upload a PDF, JPG, PNG, or WEBP invoice.',
        });
      }

      const extracted = await extractInvoiceWithGemini({
        fileBuffer,
        mimeType: normalizedMime,
        fileName,
        mode,
        expectedVendorName,
        poNumber,
      });

      return res.json({
        ok: true,
        model: extracted.model,
        source: extracted.source,
        timings: extracted.timings,
        invoice: extracted.invoice,
      });
    } catch (err: any) {
      console.error('POST /api/procurement/scan-invoice error:', err);
      const status = Number(err?.status || err?.statusCode || 500);
      const safeStatus = status >= 400 && status < 600 ? status : 500;
      return res.status(safeStatus).json({
        ok: false,
        code: err?.code || 'AI_SCAN_ERROR',
        error:
          err?.message ||
          'Failed to scan purchase invoice automatically. Please retry or enter the bill manually.',
      });
    }
  });

  // Chunked Binary Upload: receives 1.5 MB raw binary chunks for large PDFs (> 3 MB)
  router.post('/scan-invoice-chunk', async (req: Request, res: Response) => {
    try {
      const restaurantId = String(req.headers['x-restaurant-id'] || '').trim();
      const authCheck = await authorizeInvoiceScanRequest(req, restaurantId);
      if (authCheck.ok === false) {
        return res.status(authCheck.status).json({ code: authCheck.code, error: authCheck.error });
      }

      const uploadId = String(req.headers['x-upload-id'] || '').trim();
      const chunkIndex = Number(req.headers['x-chunk-index']);
      const totalChunks = Number(req.headers['x-total-chunks']);
      let fileName = 'invoice';
      try {
        fileName = decodeURIComponent(String(req.headers['x-file-name'] || 'invoice'));
      } catch {
        fileName = String(req.headers['x-file-name'] || 'invoice');
      }
      const normalizedMime = normalizeInvoiceMimeType(req.headers['x-mime-type'], fileName);

      if (!ALLOWED_INVOICE_MIME_TYPES.has(normalizedMime)) {
        return res.status(400).json({
          code: 'UNSUPPORTED_FILE_TYPE',
          error: 'Unsupported file format. Please upload a PDF, JPG, PNG, or WEBP invoice.',
        });
      }

      if (
        !Number.isInteger(chunkIndex) ||
        !Number.isInteger(totalChunks) ||
        chunkIndex < 0 ||
        totalChunks < 1 ||
        totalChunks > 32 ||
        chunkIndex >= totalChunks
      ) {
        return res.status(400).json({
          code: 'INVALID_CHUNK_METADATA',
          error: 'Invalid chunk index or chunk count.',
        });
      }

      const chunkBuf = await readRequestBinaryBuffer(req, MAX_INVOICE_CHUNK_BYTES);
      if (chunkBuf.length <= 0) {
        return res.status(400).json({
          code: 'EMPTY_CHUNK',
          error: 'Uploaded file chunk is empty.',
        });
      }

      void pruneExpiredChunkSessions();
      const sessionDir = resolveSafeChunkSessionDir(authCheck.user.uid, uploadId);
      await fs.promises.mkdir(sessionDir, { recursive: true });

      const metaPath = path.resolve(sessionDir, 'meta.json');
      let meta: {
        uid: string;
        restaurantId: string;
        fileName: string;
        mimeType: string;
        totalChunks: number;
        chunkSizes: Record<string, number>;
      };

      if (fs.existsSync(metaPath)) {
        meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
        if (meta.uid !== authCheck.user.uid || meta.restaurantId !== restaurantId) {
          return res.status(403).json({
            code: 'CHUNK_SESSION_FORBIDDEN',
            error: 'Upload session does not match your account.',
          });
        }
      } else {
        meta = {
          uid: authCheck.user.uid,
          restaurantId,
          fileName,
          mimeType: normalizedMime,
          totalChunks,
          chunkSizes: {},
        };
      }

      const chunkFilePath = path.resolve(
        sessionDir,
        `chunk_${String(chunkIndex).padStart(4, '0')}.bin`
      );
      if (!chunkFilePath.startsWith(sessionDir + path.sep)) {
        return res.status(400).json({ code: 'INVALID_CHUNK_PATH', error: 'Invalid chunk path.' });
      }

      await fs.promises.writeFile(chunkFilePath, chunkBuf);
      meta.chunkSizes[String(chunkIndex)] = chunkBuf.length;

      const cumulativeBytes = Object.values(meta.chunkSizes).reduce((s, n) => s + Number(n || 0), 0);
      if (cumulativeBytes > MAX_INVOICE_FILE_BYTES) {
        await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
        return res.status(413).json({
          code: 'FILE_TOO_LARGE',
          error: 'Invoice file exceeds the 20 MB maximum upload limit.',
        });
      }

      await fs.promises.writeFile(metaPath, JSON.stringify(meta));

      return res.json({
        ok: true,
        uploadId,
        chunkIndex,
        totalChunks,
        receivedBytes: cumulativeBytes,
      });
    } catch (err: any) {
      console.error('POST /api/procurement/scan-invoice-chunk error:', err);
      const status = Number(err?.status || err?.statusCode || 500);
      const safeStatus = status >= 400 && status < 600 ? status : 500;
      return res.status(safeStatus).json({
        ok: false,
        code: err?.code || 'CHUNK_UPLOAD_ERROR',
        error: err?.message || 'Failed to upload invoice chunk. Please retry.',
      });
    }
  });

  // Chunked Binary Finalize: assembles chunks from /tmp, frees disk, runs AI OCR
  router.post('/scan-invoice-complete', async (req: Request, res: Response) => {
    let sessionDirToClean: string | null = null;
    try {
      const { restaurantId, uploadId, mode, expectedVendorName, poNumber } = req.body || {};
      const authCheck = await authorizeInvoiceScanRequest(req, String(restaurantId || ''));
      if (authCheck.ok === false) {
        return res.status(authCheck.status).json({ code: authCheck.code, error: authCheck.error });
      }

      const sessionDir = resolveSafeChunkSessionDir(authCheck.user.uid, String(uploadId || ''));
      sessionDirToClean = sessionDir;

      const metaPath = path.resolve(sessionDir, 'meta.json');
      if (!fs.existsSync(metaPath)) {
        return res.status(404).json({
          code: 'CHUNK_SESSION_NOT_FOUND',
          error: 'Upload session expired or not found. Please select the file and retry.',
        });
      }

      const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
      if (meta.uid !== authCheck.user.uid || meta.restaurantId !== String(restaurantId)) {
        return res.status(403).json({
          code: 'CHUNK_SESSION_FORBIDDEN',
          error: 'Upload session does not match your account.',
        });
      }

      const parts: Buffer[] = [];
      let totalSize = 0;
      for (let i = 0; i < Number(meta.totalChunks); i += 1) {
        const partPath = path.resolve(sessionDir, `chunk_${String(i).padStart(4, '0')}.bin`);
        if (!partPath.startsWith(sessionDir + path.sep) || !fs.existsSync(partPath)) {
          return res.status(400).json({
            code: 'MISSING_UPLOAD_CHUNK',
            error: `Upload is incomplete (missing part ${i + 1} of ${meta.totalChunks}). Please retry.`,
          });
        }
        const buf = await fs.promises.readFile(partPath);
        totalSize += buf.length;
        if (totalSize > MAX_INVOICE_FILE_BYTES) {
          return res.status(413).json({
            code: 'FILE_TOO_LARGE',
            error: 'Assembled invoice exceeds the 20 MB maximum upload limit.',
          });
        }
        parts.push(buf);
      }

      const fullBuffer = Buffer.concat(parts);
      // Clean temporary chunk files before awaiting Gemini AI extraction
      await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      sessionDirToClean = null;

      const extracted = await extractInvoiceWithGemini({
        fileBuffer: fullBuffer,
        mimeType: meta.mimeType,
        fileName: meta.fileName,
        mode: String(mode || 'PURCHASE_INWARD'),
        expectedVendorName: String(expectedVendorName || ''),
        poNumber: String(poNumber || ''),
      });

      return res.json({
        ok: true,
        model: extracted.model,
        invoice: extracted.invoice,
      });
    } catch (err: any) {
      console.error('POST /api/procurement/scan-invoice-complete error:', err);
      const status = Number(err?.status || err?.statusCode || 500);
      const safeStatus = status >= 400 && status < 600 ? status : 500;
      return res.status(safeStatus).json({
        ok: false,
        code: err?.code || 'AI_SCAN_ERROR',
        error:
          err?.message ||
          'Failed to process uploaded invoice automatically. Please retry or enter manually.',
      });
    } finally {
      if (sessionDirToClean) {
        fs.promises.rm(sessionDirToClean, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  // High-speed single-page invoice extraction route (direct embedded PDF text OR compressed page image/PDF)
  router.post('/scan-invoice-page', async (req: Request, res: Response) => {
    try {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let restaurantId = '';
      let fileBuffer: Buffer | undefined;
      let rawMimeType = '';
      let pageText: string | undefined;
      let pageIndex = 0;
      let totalPages = 1;
      let fileName = 'invoice';
      let mode = 'PURCHASE_INWARD';
      let expectedVendorName = '';
      let poNumber = '';

      if (contentType.includes('multipart/form-data')) {
        const rawBody = await readRequestBinaryBuffer(req, 12 * 1024 * 1024);
        const parsed = parseMultipartFormData(rawBody, String(req.headers['content-type'] || ''));
        restaurantId = parsed.fields.restaurantId || '';
        fileBuffer = parsed.fileBuffer || undefined;
        rawMimeType = parsed.fields.mimeType || parsed.mimeType || '';
        fileName = parsed.fields.fileName || parsed.fileName || 'invoice';
        mode = parsed.fields.mode || 'PURCHASE_INWARD';
        expectedVendorName = parsed.fields.expectedVendorName || '';
        poNumber = parsed.fields.poNumber || '';
        pageIndex = Math.max(0, Math.floor(Number(parsed.fields.pageIndex || 0)));
        totalPages = Math.max(1, Math.floor(Number(parsed.fields.totalPages || 1)));
        if (parsed.fields.pageText) {
          pageText = String(parsed.fields.pageText);
        }
      } else if (contentType.includes('application/octet-stream')) {
        fileBuffer = await readRequestBinaryBuffer(req, 12 * 1024 * 1024);
        restaurantId = String(req.headers['x-restaurant-id'] || '').trim();
        rawMimeType = String(req.headers['x-mime-type'] || 'image/jpeg').trim();
        const safeDecode = (val: unknown, fallback = '') => {
          try {
            return decodeURIComponent(String(val || fallback));
          } catch {
            return String(val || fallback);
          }
        };
        fileName = safeDecode(req.headers['x-file-name'], 'invoice');
        mode = String(req.headers['x-scan-mode'] || 'PURCHASE_INWARD').trim();
        expectedVendorName = safeDecode(req.headers['x-expected-vendor'], '');
        poNumber = safeDecode(req.headers['x-po-number'], '');
        pageIndex = Math.max(0, Math.floor(Number(req.headers['x-page-index'] || 0)));
        totalPages = Math.max(1, Math.floor(Number(req.headers['x-total-pages'] || 1)));
      } else {
        let body: any = req.body;
        if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
          const rawBuf = await readRequestBinaryBuffer(req, 10 * 1024 * 1024).catch(() => Buffer.alloc(0));
          if (rawBuf.length > 0) {
            try {
              body = JSON.parse(rawBuf.toString('utf8'));
            } catch {
              body = {};
            }
          } else {
            body = {};
          }
        }
        restaurantId = String(body.restaurantId || '');
        fileName = String(body.fileName || 'invoice');
        mode = String(body.mode || 'PURCHASE_INWARD');
        expectedVendorName = String(body.expectedVendorName || '');
        poNumber = String(body.poNumber || '');
        pageIndex = Math.max(0, Math.floor(Number(body.pageIndex || 0)));
        totalPages = Math.max(1, Math.floor(Number(body.totalPages || 1)));
        if (typeof body.pageText === 'string' && body.pageText.trim()) {
          pageText = body.pageText;
        }
        if (typeof body.fileBase64 === 'string' && body.fileBase64.trim()) {
          const cleanB64 = body.fileBase64.replace(/^data:[^;]+;base64,/, '').trim();
          fileBuffer = Buffer.from(cleanB64, 'base64');
          rawMimeType = String(body.mimeType || 'image/jpeg');
        }
      }

      const authCheck = await authorizeInvoiceScanRequest(req, restaurantId);
      if (authCheck.ok === false) {
        return res.status(authCheck.status).json({ code: authCheck.code, error: authCheck.error });
      }

      const hasText = Boolean(pageText && pageText.trim().length > 0);
      const hasFile = Boolean(fileBuffer && fileBuffer.length > 0);
      if (!hasText && !hasFile) {
        return res.status(400).json({
          ok: false,
          code: 'MISSING_PAGE_DATA',
          error: `Page ${pageIndex + 1} is missing extractable text or image data.`,
        });
      }

      let normalizedMime: string | undefined;
      if (!hasText && hasFile) {
        normalizedMime = normalizeInvoiceMimeType(rawMimeType, fileName);
        if (!ALLOWED_INVOICE_MIME_TYPES.has(normalizedMime)) {
          return res.status(400).json({
            ok: false,
            code: 'UNSUPPORTED_FILE_TYPE',
            error: 'Unsupported page format. Use PDF, JPG, PNG, or WEBP.',
          });
        }
      }

      const extracted = await extractInvoiceWithGemini({
        pageText: hasText ? pageText : undefined,
        fileBuffer: hasText ? undefined : fileBuffer,
        mimeType: hasText ? undefined : normalizedMime,
        pageIndex,
        totalPages,
        fileName,
        mode,
        expectedVendorName,
        poNumber,
      });

      return res.json({
        ok: true,
        pageIndex,
        totalPages,
        model: extracted.model,
        source: extracted.source,
        timings: extracted.timings,
        invoice: extracted.invoice,
      });
    } catch (err: any) {
      console.error('POST /api/procurement/scan-invoice-page error:', err);
      const status = Number(err?.status || err?.statusCode || 500);
      const safeStatus = status >= 400 && status < 600 ? status : 500;
      return res.status(safeStatus).json({
        ok: false,
        code: err?.code || 'AI_PAGE_SCAN_ERROR',
        error:
          err?.message ||
          'Failed to extract this invoice page. You can retry just this page without re-uploading.',
      });
    }
  });

  // Ensure any oversized body or parser error returns clean JSON instead of HTML errors
  router.use((err: any, _req: Request, res: Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
      return res.status(413).json({
        ok: false,
        code: 'FILE_TOO_LARGE',
        error: 'Uploaded invoice exceeds the 20 MB maximum upload limit.',
      });
    }
    const status = Number(err?.status || err?.statusCode || 500);
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    return res.status(safeStatus).json({
      ok: false,
      code: err?.code || (safeStatus === 400 ? 'BAD_REQUEST' : 'PROCUREMENT_SERVER_ERROR'),
      error: err?.message || 'Unexpected procurement server error. Please retry.',
    });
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
  app.use((err: any, _req: Request, res: Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
      return res.status(413).json({
        ok: false,
        code: 'FILE_TOO_LARGE',
        error: 'Uploaded invoice exceeds the 20 MB maximum upload limit.',
      });
    }
    const status = Number(err?.status || err?.statusCode || 500);
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    return res.status(safeStatus).json({
      ok: false,
      code: err?.code || (safeStatus === 400 ? 'BAD_REQUEST' : 'PROCUREMENT_SERVER_ERROR'),
      error: err?.message || 'Unexpected procurement server error. Please retry.',
    });
  });
  return app;
}
