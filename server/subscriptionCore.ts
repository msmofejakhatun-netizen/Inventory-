import express, { Request, Response, NextFunction } from 'express';
import type { IncomingMessage, ServerResponse } from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_AMOUNT_PAISE,
  STOQO_MONTHLY_CURRENCY,
  STOQO_MONTHLY_PLAN_ID,
  STOQO_MONTHLY_PLAN_NAME,
  STOQO_FREE_TRIAL_DAYS,
  evaluateSubscriptionEntitlement,
  type SubscriptionEntitlement,
} from '../src/utils/subscriptionEntitlement.js';

// ============================================================================
// STOQO PROFESSIONAL MONTHLY SUBSCRIPTION CONFIGURATION (SERVER-AUTHORITATIVE)
// ============================================================================
export const STOQO_PRO_MONTHLY_PLAN = {
  product: 'STOQO',
  planId: STOQO_MONTHLY_PLAN_ID, // 'stoqo_professional_monthly_699'
  planName: STOQO_MONTHLY_PLAN_NAME, // 'STOQO PROFESSIONAL'
  displayPlan: 'Professional Monthly',
  tagline: 'Smart Stock. Smarter Business.',
  priceInInr: STOQO_MONTHLY_PRICE_INR, // 699
  amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE, // 69900
  currency: STOQO_MONTHLY_CURRENCY, // 'INR'
  billingCycle: 'monthly',
  renewalInterval: 'Every month',
  freeTrialDays: STOQO_FREE_TRIAL_DAYS, // 14 (strictly 14 days)
} as const;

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
    // Ignore when import.meta.url is unavailable in bundled CJS
  }

  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.projectId && parsed?.apiKey) {
        return {
          projectId: parsed.projectId,
          apiKey: parsed.apiKey,
          firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

const FIREBASE_CONFIG = loadFirebaseConfig();

// Convert Firestore REST Document Value JSON into plain JS values
function fromFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const values = val.arrayValue?.values || [];
    return values.map(fromFirestoreValue);
  }
  if ('mapValue' in val) {
    return fromFirestoreFields(val.mapValue?.fields || {});
  }
  return null;
}

export function fromFirestoreFields(fields: Record<string, any> = {}): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) {
    result[key] = fromFirestoreValue(value);
  }
  return result;
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function isValidTenantId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export interface VerifiedAuthUser {
  uid: string;
  email: string;
  idToken: string;
}

export interface TenantEntitlementContext {
  restaurantId: string;
  restaurant: Record<string, any>;
  subscription: Record<string, any> | null;
  isOwner: boolean;
  entitlement: SubscriptionEntitlement;
}

export interface ApiRouterDependencies {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  verifyFirebaseToken?: (idToken: string) => Promise<VerifiedAuthUser | null>;
  loadTenantEntitlement?: (
    restaurantId: string,
    authUser: VerifiedAuthUser
  ) => Promise<{ ok: true; data: TenantEntitlementContext } | { ok: false; status: number; error: string }>;
}

interface ProcessedPaymentRecord {
  restaurantId: string;
  paymentId: string;
  orderId: string | null;
  subscriptionId: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  verifiedAt: string;
}

export interface VerifiedWebhookSubscriptionUpdate {
  restaurantId: string;
  eventId: string;
  eventType: string;
  status: 'ACTIVE' | 'PAYMENT_FAILED' | 'CANCELLED' | 'EXPIRED';
  planId: string;
  planName: string;
  amount: number;
  amountInPaise: number;
  currency: string;
  billingCycle: 'MONTHLY';
  razorpayPaymentId?: string | null;
  razorpayOrderId?: string | null;
  razorpaySubscriptionId?: string | null;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  lastVerifiedPaymentAt?: string;
  lastError?: string;
  updatedAt: string;
}

const MAX_TRACKED_WEBHOOK_EVENTS = 10000;

export function createSubscriptionCore(deps: ApiRouterDependencies = {}) {
  const subscriptionRouter = express.Router();
  const fetchFn = deps.fetchImpl || fetch;
  const getNowMs = deps.nowMs || (() => Date.now());

  // Idempotency registries (prevent duplicate payment activation and duplicate webhook retries)
  const processedPayments = new Map<string, ProcessedPaymentRecord>();
  const processedWebhookEvents = new Set<string>();
  const verifiedWebhookUpdates = new Map<string, VerifiedWebhookSubscriptionUpdate>();

  function rememberWebhookEventId(eventId: string) {
    if (!eventId) return;
    if (processedWebhookEvents.size >= MAX_TRACKED_WEBHOOK_EVENTS) {
      const oldestKey = processedWebhookEvents.values().next().value;
      if (oldestKey) processedWebhookEvents.delete(oldestKey);
    }
    processedWebhookEvents.add(eventId);
  }

  function applyVerifiedWebhookOverlay(
    tenant: TenantEntitlementContext
  ): { tenant: TenantEntitlementContext; pendingWebhookSync: VerifiedWebhookSubscriptionUpdate | null } {
    const webhookUpdate = verifiedWebhookUpdates.get(tenant.restaurantId);
    if (!webhookUpdate) {
      return { tenant, pendingWebhookSync: null };
    }

    const existingSub = tenant.subscription;
    const existingUpdatedMs = existingSub?.updatedAt ? Date.parse(String(existingSub.updatedAt)) : 0;
    const webhookUpdatedMs = Date.parse(webhookUpdate.updatedAt);
    const existingPaymentIds: string[] = Array.isArray(existingSub?.processedPaymentIds)
      ? existingSub.processedPaymentIds
      : [];

    const alreadyPersisted = Boolean(
      (webhookUpdate.razorpayPaymentId &&
        (existingSub?.razorpayPaymentId === webhookUpdate.razorpayPaymentId ||
          existingPaymentIds.includes(webhookUpdate.razorpayPaymentId)) &&
        existingSub?.status === webhookUpdate.status) ||
        (Number.isFinite(existingUpdatedMs) &&
          existingUpdatedMs >= webhookUpdatedMs &&
          existingSub?.status === webhookUpdate.status)
    );

    if (alreadyPersisted) {
      return { tenant, pendingWebhookSync: null };
    }

    // Never downgrade an already-entitled active trial or active paid cycle on an unrelated payment.failed event
    if (webhookUpdate.status === 'PAYMENT_FAILED' && tenant.entitlement.isEntitled) {
      return { tenant, pendingWebhookSync: null };
    }

    const mergedSubscription: Record<string, any> = {
      ...(existingSub || {
        id: 'current',
        restaurantId: tenant.restaurantId,
      }),
      planId: webhookUpdate.planId,
      planName: webhookUpdate.planName,
      status: webhookUpdate.status,
      amount: webhookUpdate.amount,
      amountInPaise: webhookUpdate.amountInPaise,
      currency: webhookUpdate.currency,
      billingCycle: webhookUpdate.billingCycle,
      updatedAt: webhookUpdate.updatedAt,
      ...(webhookUpdate.razorpayPaymentId
        ? {
            razorpayPaymentId: webhookUpdate.razorpayPaymentId,
            processedPaymentIds: Array.from(
              new Set([...existingPaymentIds, webhookUpdate.razorpayPaymentId])
            ),
          }
        : {}),
      ...(webhookUpdate.razorpayOrderId ? { razorpayOrderId: webhookUpdate.razorpayOrderId } : {}),
      ...(webhookUpdate.razorpaySubscriptionId
        ? { razorpaySubscriptionId: webhookUpdate.razorpaySubscriptionId }
        : {}),
      ...(webhookUpdate.currentPeriodStart
        ? { currentPeriodStart: webhookUpdate.currentPeriodStart }
        : {}),
      ...(webhookUpdate.currentPeriodEnd
        ? { currentPeriodEnd: webhookUpdate.currentPeriodEnd }
        : {}),
      ...(typeof webhookUpdate.cancelAtPeriodEnd === 'boolean'
        ? { cancelAtPeriodEnd: webhookUpdate.cancelAtPeriodEnd }
        : {}),
      ...(webhookUpdate.lastVerifiedPaymentAt
        ? { lastVerifiedPaymentAt: webhookUpdate.lastVerifiedPaymentAt }
        : {}),
      ...(webhookUpdate.lastError ? { lastError: webhookUpdate.lastError } : {}),
    };

    const mergedEntitlement = evaluateSubscriptionEntitlement(
      tenant.restaurant as any,
      mergedSubscription as any,
      getNowMs()
    );

    return {
      tenant: {
        ...tenant,
        subscription: mergedSubscription,
        entitlement: mergedEntitlement,
      },
      pendingWebhookSync: webhookUpdate,
    };
  }

  // ============================================================================
  // SERVER-SIDE FIREBASE AUTH & TENANT ENTITLEMENT VERIFICATION
  // ============================================================================
  async function defaultVerifyFirebaseToken(idToken: string): Promise<VerifiedAuthUser | null> {
    if (!idToken || !FIREBASE_CONFIG?.apiKey) return null;
    try {
      const lookupRes = await fetchFn(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_CONFIG.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
        }
      );
      if (!lookupRes.ok) return null;
      const lookupData: any = await lookupRes.json();
      const userRecord = Array.isArray(lookupData?.users) ? lookupData.users[0] : null;
      if (!userRecord?.localId) return null;
      return {
        uid: String(userRecord.localId),
        email: String(userRecord.email || ''),
        idToken,
      };
    } catch {
      return null;
    }
  }

  async function defaultLoadTenantEntitlement(
    restaurantId: string,
    authUser: VerifiedAuthUser
  ): Promise<{ ok: true; data: TenantEntitlementContext } | { ok: false; status: number; error: string }> {
    if (!FIREBASE_CONFIG?.projectId) {
      return { ok: false, status: 503, error: 'Firebase project configuration is unavailable on server.' };
    }

    const dbId = FIREBASE_CONFIG.firestoreDatabaseId || '(default)';
    const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      FIREBASE_CONFIG.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents`;

    const headers = { Authorization: `Bearer ${authUser.idToken}` };

    try {
      const restRes = await fetchFn(
        `${baseUrl}/restaurants/${encodeURIComponent(restaurantId)}`,
        { method: 'GET', headers }
      );

      if (restRes.status === 403 || restRes.status === 401) {
        return { ok: false, status: 403, error: 'Access denied for this restaurant tenant.' };
      }
      if (restRes.status === 404) {
        return { ok: false, status: 404, error: 'Restaurant account not found.' };
      }
      if (!restRes.ok) {
        return { ok: false, status: 502, error: 'Unable to verify restaurant account status.' };
      }

      const restJson: any = await restRes.json();
      const restaurant = fromFirestoreFields(restJson?.fields || {});

      // Read restaurants/{restaurantId}/subscriptions/current (authorized by Firestore Rules)
      let subscription: Record<string, any> | null = null;
      const subRes = await fetchFn(
        `${baseUrl}/restaurants/${encodeURIComponent(restaurantId)}/subscriptions/current`,
        { method: 'GET', headers }
      );
      if (subRes.ok) {
        const subJson: any = await subRes.json();
        subscription = fromFirestoreFields(subJson?.fields || {});
      } else if (subRes.status !== 404) {
        return { ok: false, status: 403, error: 'Unable to verify subscription entitlement.' };
      }

      // Check Owner status (either restaurant.ownerUid === uid OR member role === 'OWNER')
      let isOwner = restaurant.ownerUid === authUser.uid;
      if (!isOwner) {
        const memberRes = await fetchFn(
          `${baseUrl}/restaurants/${encodeURIComponent(restaurantId)}/users/${encodeURIComponent(authUser.uid)}`,
          { method: 'GET', headers }
        );
        if (memberRes.ok) {
          const memberJson: any = await memberRes.json();
          const memberData = fromFirestoreFields(memberJson?.fields || {});
          isOwner = memberData.role === 'OWNER';
        }
      }

      const entitlement = evaluateSubscriptionEntitlement(
        restaurant as any,
        subscription as any,
        getNowMs()
      );

      return {
        ok: true,
        data: {
          restaurantId,
          restaurant,
          subscription,
          isOwner,
          entitlement,
        },
      };
    } catch (err: any) {
      return {
        ok: false,
        status: 502,
        error: err?.message || 'Failed to verify tenant entitlement.',
      };
    }
  }

  const verifyTokenFn = deps.verifyFirebaseToken || defaultVerifyFirebaseToken;
  const loadTenantEntitlementFn = deps.loadTenantEntitlement || defaultLoadTenantEntitlement;

  async function extractAuthenticatedUser(req: Request, res: Response): Promise<VerifiedAuthUser | null> {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Please sign in to STOQO.',
      });
      return null;
    }

    const verified = await verifyTokenFn(match[1].trim());
    if (!verified) {
      res.status(401).json({
        error: 'INVALID_TOKEN',
        message: 'Session expired or invalid authentication token. Please sign in again.',
      });
      return null;
    }
    return verified;
  }

  async function requireActiveTenantEntitlement(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const restaurantId =
      req.body?.restaurantId ||
      req.body?.context?.restaurantId ||
      (typeof req.query.restaurantId === 'string' ? req.query.restaurantId : undefined);

    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        error: 'MISSING_RESTAURANT_ID',
        message: 'A valid restaurantId is required for this request.',
      });
    }

    const tenantResult = await loadTenantEntitlementFn(restaurantId, authUser);
    if ('error' in tenantResult) {
      return res.status(tenantResult.status).json({
        error: 'TENANT_ACCESS_DENIED',
        message: tenantResult.error,
      });
    }

    const { tenant: resolvedTenant } = applyVerifiedWebhookOverlay(tenantResult.data);

    if (!resolvedTenant.entitlement.isEntitled) {
      return res.status(402).json({
        error: 'TRIAL_EXPIRED',
        code: 'SUBSCRIPTION_REQUIRED',
        message:
          'Your 14-day free trial has expired. Please subscribe to STOQO Professional (₹699/month) to restore access.',
        entitlement: resolvedTenant.entitlement,
      });
    }

    (req as any).authUser = authUser;
    (req as any).tenantContext = resolvedTenant;
    return next();
  }

  // ============================================================================
  // SUBSCRIPTION STATUS, AUTHORITATIVE SERVER CLOCK & ENTITLEMENT ROUTES
  // ============================================================================
  subscriptionRouter.get('/status', (_req: Request, res: Response) => {
    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const isConfigured = Boolean(razorpayKey && process.env.RAZORPAY_KEY_SECRET);
    // IMPORTANT: Never reuse legacy RAZORPAY_PLAN_ID_MONTHLY_799 for ₹699 billing
    const razorpayPlanId699 = process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || null;
    const legacyPlan799Detected = Boolean(
      process.env.RAZORPAY_PLAN_ID_MONTHLY_799 && !razorpayPlanId699
    );
    const nowMs = getNowMs();

    res.json({
      ...STOQO_PRO_MONTHLY_PLAN,
      gatewayConfigured: isConfigured,
      recurringPlanConfigured: Boolean(razorpayPlanId699),
      webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
      razorpayPlanId: razorpayPlanId699,
      legacyPlan799Detected,
      keyId: isConfigured ? razorpayKey : null,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
    });
  });

  subscriptionRouter.get('/entitlement', async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const restaurantId = typeof req.query.restaurantId === 'string' ? req.query.restaurantId : '';
    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        error: 'MISSING_RESTAURANT_ID',
        message: 'A valid restaurantId query parameter is required.',
      });
    }

    const tenantResult = await loadTenantEntitlementFn(restaurantId, authUser);
    if ('error' in tenantResult) {
      return res.status(tenantResult.status).json({
        error: 'TENANT_ACCESS_DENIED',
        message: tenantResult.error,
      });
    }

    const { tenant: resolvedTenant, pendingWebhookSync } = applyVerifiedWebhookOverlay(
      tenantResult.data
    );
    const nowMs = getNowMs();
    return res.json({
      restaurantId,
      isOwner: resolvedTenant.isOwner,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      entitlement: resolvedTenant.entitlement,
      verifiedWebhookSync: pendingWebhookSync,
    });
  });

  /**
   * POST /api/subscription/create-order
   * Strictly enforces server-side price of ₹699 (69900 paise, INR).
   * Never trusts any amount or currency sent by the frontend.
   * Requires authenticated restaurant OWNER.
   * Uses ONLY RAZORPAY_PLAN_ID_MONTHLY_699 for recurring plans (never reuses ₹799 plan ID).
   */
  subscriptionRouter.post('/create-order', async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const { restaurantId, billingMode } = req.body || {};
    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        error: 'MISSING_RESTAURANT_ID',
        message: 'A valid restaurantId is required to initiate a STOQO Professional subscription.',
      });
    }

    const tenantResult = await loadTenantEntitlementFn(restaurantId, authUser);
    if ('error' in tenantResult) {
      return res.status(tenantResult.status).json({
        error: 'TENANT_ACCESS_DENIED',
        message: tenantResult.error,
      });
    }

    if (!tenantResult.data.isOwner) {
      return res.status(403).json({
        error: 'OWNER_REQUIRED',
        message: 'Only the restaurant Owner can manage billing and initiate subscription payments.',
      });
    }

    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    // Strictly require the ₹699 plan ID; NEVER fall back to RAZORPAY_PLAN_ID_MONTHLY_799
    const razorpayPlanId699 = process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || null;

    if (!razorpayKey || !razorpaySecret) {
      return res.status(503).json({
        configured: false,
        error: 'Payment gateway configuration required',
        message:
          'Razorpay credentials (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured in the server environment. To enable live ₹699/month (69900 paise) billing, configure RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and optionally RAZORPAY_PLAN_ID_MONTHLY_699 on the server.',
      });
    }

    // Server-authoritative pricing: NEVER trust client-supplied amount or currency
    const strictAmountInPaise = STOQO_PRO_MONTHLY_PLAN.amountInPaise; // 69900
    const strictCurrency = STOQO_PRO_MONTHLY_PLAN.currency; // INR
    const authHeader = 'Basic ' + Buffer.from(`${razorpayKey}:${razorpaySecret}`).toString('base64');

    try {
      if (razorpayPlanId699 && billingMode !== 'one_time_order') {
        const subResponse = await fetchFn('https://api.razorpay.com/v1/subscriptions', {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            plan_id: razorpayPlanId699,
            total_count: 120,
            quantity: 1,
            customer_notify: 1,
            notes: {
              product: STOQO_PRO_MONTHLY_PLAN.product,
              plan: STOQO_PRO_MONTHLY_PLAN.displayPlan,
              planId: STOQO_PRO_MONTHLY_PLAN.planId,
              restaurantId,
              amountInPaise: String(strictAmountInPaise),
              currency: strictCurrency,
            },
          }),
        });

        const subData: any = await subResponse.json();
        if (!subResponse.ok || !subData.id) {
          return res.status(subResponse.status || 502).json({
            error: 'Failed to create Razorpay subscription',
            message: subData?.error?.description || 'Razorpay API rejected subscription creation.',
          });
        }

        return res.json({
          mode: 'subscription',
          subscriptionId: subData.id,
          planId: razorpayPlanId699,
          stoqoPlanId: STOQO_PRO_MONTHLY_PLAN.planId,
          keyId: razorpayKey,
          amount: strictAmountInPaise,
          priceInInr: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          currency: strictCurrency,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          description: 'STOQO Professional Monthly Subscription (₹699 / month)',
        });
      }

      // Standard Razorpay Order creation strictly for ₹699.00 (69900 paise, INR)
      const orderResponse = await fetchFn('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: strictAmountInPaise,
          currency: strictCurrency,
          receipt: `stoqo_699_${restaurantId.slice(0, 12)}_${getNowMs()}`,
          notes: {
            product: STOQO_PRO_MONTHLY_PLAN.product,
            plan: STOQO_PRO_MONTHLY_PLAN.displayPlan,
            planId: STOQO_PRO_MONTHLY_PLAN.planId,
            restaurantId,
            priceInInr: String(STOQO_PRO_MONTHLY_PLAN.priceInInr),
            billingCycle: 'MONTHLY',
          },
        }),
      });

      const orderData: any = await orderResponse.json();
      if (!orderResponse.ok || !orderData.id) {
        return res.status(orderResponse.status || 502).json({
          error: 'Failed to create Razorpay order',
          message: orderData?.error?.description || 'Razorpay API rejected order creation for ₹699.',
        });
      }

      return res.json({
        mode: 'order',
        orderId: orderData.id,
        stoqoPlanId: STOQO_PRO_MONTHLY_PLAN.planId,
        keyId: razorpayKey,
        amount: strictAmountInPaise,
        priceInInr: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        currency: strictCurrency,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        description: 'STOQO Professional Monthly Subscription (₹699 / month)',
      });
    } catch (err: any) {
      return res.status(500).json({
        error: 'Failed to communicate with Razorpay API',
        message: err?.message || 'Network error while creating Razorpay payment session.',
      });
    }
  });

  /**
   * POST /api/subscription/verify-payment
   * Verifies:
   * 1. Authenticated restaurant OWNER
   * 2. Constant-time HMAC-SHA256 signature using server-side RAZORPAY_KEY_SECRET
   * 3. Mandatory live Razorpay payment verification (status captured/authorized, 69900 paise INR)
   * 4. Idempotency & cross-tenant anti-replay
   */
  subscriptionRouter.post('/verify-payment', async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!razorpayKey || !razorpaySecret) {
      return res.status(503).json({
        verified: false,
        error: 'Payment gateway configuration required',
        message:
          'Razorpay credentials (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured in server environment.',
      });
    }

    const {
      restaurantId,
      razorpay_order_id,
      razorpay_subscription_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body || {};

    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        verified: false,
        error: 'Missing or invalid restaurantId',
      });
    }

    if (
      !razorpay_payment_id ||
      typeof razorpay_payment_id !== 'string' ||
      !razorpay_signature ||
      typeof razorpay_signature !== 'string' ||
      (!razorpay_order_id && !razorpay_subscription_id)
    ) {
      return res.status(400).json({
        verified: false,
        error: 'Missing required payment verification parameters',
      });
    }

    const tenantResult = await loadTenantEntitlementFn(restaurantId, authUser);
    if ('error' in tenantResult) {
      return res.status(tenantResult.status).json({
        verified: false,
        error: tenantResult.error,
      });
    }

    if (!tenantResult.data.isOwner) {
      return res.status(403).json({
        verified: false,
        error: 'Only the restaurant Owner can verify and activate subscriptions.',
      });
    }

    // Check cross-tenant replay or idempotent repeat activation BEFORE calling Razorpay
    const existingProcessed = processedPayments.get(razorpay_payment_id);
    if (existingProcessed) {
      if (existingProcessed.restaurantId !== restaurantId) {
        return res.status(409).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Payment ID has already been claimed by another restaurant account.',
        });
      }
      return res.json({
        verified: true,
        duplicate: true,
        status: 'ACTIVE',
        paymentId: existingProcessed.paymentId,
        orderId: existingProcessed.orderId,
        subscriptionId: existingProcessed.subscriptionId,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        billingCycle: 'MONTHLY',
        currentPeriodStart: existingProcessed.currentPeriodStart,
        currentPeriodEnd: existingProcessed.currentPeriodEnd,
        verifiedAt: existingProcessed.verifiedAt,
      });
    }

    // Check Firestore persisted idempotency list for this restaurant
    const persistedSub = tenantResult.data.subscription;
    const persistedIds: string[] = Array.isArray(persistedSub?.processedPaymentIds)
      ? persistedSub.processedPaymentIds
      : [];
    if (
      persistedSub?.razorpayPaymentId === razorpay_payment_id ||
      persistedIds.includes(razorpay_payment_id)
    ) {
      return res.json({
        verified: true,
        duplicate: true,
        status: 'ACTIVE',
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id || persistedSub?.razorpayOrderId || null,
        subscriptionId: razorpay_subscription_id || persistedSub?.razorpaySubscriptionId || null,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        billingCycle: 'MONTHLY',
        currentPeriodStart: persistedSub?.currentPeriodStart || new Date(getNowMs()).toISOString(),
        currentPeriodEnd: persistedSub?.currentPeriodEnd || new Date(getNowMs()).toISOString(),
        verifiedAt: persistedSub?.lastVerifiedPaymentAt || new Date(getNowMs()).toISOString(),
      });
    }

    try {
      const payloadToSign = razorpay_subscription_id
        ? `${razorpay_payment_id}|${razorpay_subscription_id}`
        : `${razorpay_order_id}|${razorpay_payment_id}`;

      const generatedSignature = crypto
        .createHmac('sha256', razorpaySecret)
        .update(payloadToSign)
        .digest('hex');

      if (!constantTimeEqualHex(generatedSignature, razorpay_signature)) {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Invalid payment signature. Payment verification failed.',
        });
      }

      // Mandatory live Razorpay payment verification (fail closed if unreachable or uncaptured)
      const authHeader = 'Basic ' + Buffer.from(`${razorpayKey}:${razorpaySecret}`).toString('base64');
      const paymentRes = await fetchFn(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}`,
        {
          method: 'GET',
          headers: { Authorization: authHeader },
        }
      );

      if (!paymentRes.ok) {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Could not verify payment status with Razorpay. Subscription was not activated.',
        });
      }

      const paymentDetails: any = await paymentRes.json();

      if (
        paymentDetails.amount !== STOQO_PRO_MONTHLY_PLAN.amountInPaise ||
        paymentDetails.currency !== STOQO_PRO_MONTHLY_PLAN.currency
      ) {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: `Payment amount mismatch. Expected ${STOQO_PRO_MONTHLY_PLAN.amountInPaise} paise (${STOQO_PRO_MONTHLY_PLAN.currency}), received ${paymentDetails.amount} (${paymentDetails.currency}).`,
        });
      }

      if (paymentDetails.status !== 'captured' && paymentDetails.status !== 'authorized') {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: `Payment is not completed (Razorpay status: ${paymentDetails.status || 'unknown'}). Subscription was not activated.`,
        });
      }

      if (razorpay_order_id && paymentDetails.order_id && paymentDetails.order_id !== razorpay_order_id) {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Razorpay payment order_id does not match the verified checkout order.',
        });
      }

      const now = new Date(getNowMs());
      const renewalDate = new Date(now.getTime());
      renewalDate.setMonth(renewalDate.getMonth() + 1);

      const activationRecord: ProcessedPaymentRecord = {
        restaurantId,
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id || null,
        subscriptionId: razorpay_subscription_id || null,
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: renewalDate.toISOString(),
        verifiedAt: now.toISOString(),
      };
      processedPayments.set(razorpay_payment_id, activationRecord);

      return res.json({
        verified: true,
        duplicate: false,
        status: 'ACTIVE',
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id || null,
        subscriptionId: razorpay_subscription_id || null,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        billingCycle: 'MONTHLY',
        currentPeriodStart: activationRecord.currentPeriodStart,
        currentPeriodEnd: activationRecord.currentPeriodEnd,
        verifiedAt: activationRecord.verifiedAt,
      });
    } catch (err: any) {
      return res.status(500).json({
        verified: false,
        status: 'PAYMENT_FAILED',
        error: 'Failed to verify payment cryptographic signature',
        details: err?.message,
      });
    }
  });

  /**
   * POST /api/subscription/webhook
   * Verifies Razorpay webhook X-Razorpay-Signature (HMAC-SHA256) using RAZORPAY_WEBHOOK_SECRET,
   * enforces duplicate event & payment idempotency, validates ₹699 (69900 paise, INR) pricing,
   * and updates verified server-side subscription state only after verified events.
   */
  subscriptionRouter.post('/webhook', (req: Request, res: Response) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return res.status(503).json({
        received: false,
        error: 'RAZORPAY_WEBHOOK_SECRET is not configured on server.',
      });
    }

    const signature = String(req.headers['x-razorpay-signature'] || '').trim();
    const rawBody: Buffer | undefined = (req as any).rawBody;
    if (!signature || !rawBody || rawBody.length === 0) {
      return res.status(400).json({
        received: false,
        error: 'Missing Razorpay webhook signature or raw payload.',
      });
    }

    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!constantTimeEqualHex(expectedSignature, signature)) {
      return res.status(401).json({
        received: false,
        error: 'Invalid X-Razorpay-Signature webhook signature.',
      });
    }

    const eventType = String(req.body?.event || '').trim();
    if (!eventType) {
      return res.status(400).json({
        received: false,
        error: 'Missing event type in Razorpay webhook payload.',
      });
    }

    const paymentEntity = req.body?.payload?.payment?.entity || null;
    const subscriptionEntity = req.body?.payload?.subscription?.entity || null;
    const orderEntity = req.body?.payload?.order?.entity || null;

    const rawRestaurantId =
      paymentEntity?.notes?.restaurantId ||
      subscriptionEntity?.notes?.restaurantId ||
      orderEntity?.notes?.restaurantId ||
      null;
    const restaurantId = isValidTenantId(rawRestaurantId) ? rawRestaurantId : null;

    const headerEventId = String(req.headers['x-razorpay-event-id'] || '').trim();
    const fallbackEntityParts = [
      paymentEntity?.id || '',
      subscriptionEntity?.id || '',
      orderEntity?.id || '',
      req.body?.created_at ? String(req.body.created_at) : '',
      restaurantId || '',
    ].filter(Boolean);
    const eventId =
      headerEventId ||
      (fallbackEntityParts.length > 0 ? `${eventType}:${fallbackEntityParts.join(':')}` : '');

    // Duplicate webhook event protection
    if (eventId && processedWebhookEvents.has(eventId)) {
      return res.json({
        received: true,
        duplicate: true,
        event: eventType,
        eventId,
      });
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();

    const resolveMonthlyPeriodEndIso = (unixSeconds?: unknown): string => {
      const maxPeriodEndMs = nowMs + 32 * 24 * 60 * 60 * 1000;
      if (typeof unixSeconds === 'number' && Number.isFinite(unixSeconds) && unixSeconds > 0) {
        const candidateMs = unixSeconds * 1000;
        if (candidateMs > nowMs && candidateMs <= maxPeriodEndMs) {
          return new Date(candidateMs).toISOString();
        }
      }
      const nextMonth = new Date(nowMs);
      nextMonth.setMonth(nextMonth.getMonth() + 1);
      return nextMonth.toISOString();
    };

    // 1. Successful Payment & Subscription Activation / Renewal Events
    if (
      eventType === 'payment.captured' ||
      eventType === 'subscription.charged' ||
      eventType === 'subscription.activated'
    ) {
      if (eventType === 'payment.captured' || eventType === 'subscription.charged') {
        if (
          !paymentEntity ||
          paymentEntity.amount !== STOQO_PRO_MONTHLY_PLAN.amountInPaise ||
          paymentEntity.currency !== STOQO_PRO_MONTHLY_PLAN.currency
        ) {
          return res.status(400).json({
            received: false,
            error: `Webhook payment amount/currency mismatch (expected ${STOQO_PRO_MONTHLY_PLAN.amountInPaise} paise ${STOQO_PRO_MONTHLY_PLAN.currency}).`,
          });
        }

        if (
          paymentEntity.status &&
          paymentEntity.status !== 'captured' &&
          paymentEntity.status !== 'authorized'
        ) {
          return res.status(400).json({
            received: false,
            error: `Webhook payment status is not completed (${paymentEntity.status}).`,
          });
        }
      }

      const paymentId: string | null =
        typeof paymentEntity?.id === 'string' && paymentEntity.id.trim()
          ? paymentEntity.id.trim()
          : null;
      const subscriptionId: string | null =
        typeof subscriptionEntity?.id === 'string' && subscriptionEntity.id.trim()
          ? subscriptionEntity.id.trim()
          : null;
      const orderId: string | null =
        typeof paymentEntity?.order_id === 'string' && paymentEntity.order_id.trim()
          ? paymentEntity.order_id.trim()
          : typeof orderEntity?.id === 'string' && orderEntity.id.trim()
          ? orderEntity.id.trim()
          : null;

      // Cross-check payment idempotency against /verify-payment & earlier webhook events
      if (paymentId && processedPayments.has(paymentId)) {
        const prev = processedPayments.get(paymentId)!;
        if (restaurantId && prev.restaurantId !== restaurantId) {
          return res.status(409).json({
            received: false,
            error: 'Payment ID has already been processed for a different restaurant account.',
          });
        }
        rememberWebhookEventId(eventId);
        return res.json({
          received: true,
          duplicate: true,
          event: eventType,
          eventId: eventId || null,
          paymentId,
          restaurantId: prev.restaurantId,
          subscriptionUpdated: false,
        });
      }

      const periodStartIso =
        typeof subscriptionEntity?.current_start === 'number' && subscriptionEntity.current_start > 0
          ? new Date(subscriptionEntity.current_start * 1000).toISOString()
          : nowIso;
      const periodEndIso = resolveMonthlyPeriodEndIso(subscriptionEntity?.current_end);

      let subscriptionUpdated = false;
      if (restaurantId) {
        const hasVerified699Payment = Boolean(
          paymentId &&
            paymentEntity &&
            paymentEntity.amount === STOQO_PRO_MONTHLY_PLAN.amountInPaise &&
            paymentEntity.currency === STOQO_PRO_MONTHLY_PLAN.currency &&
            (!paymentEntity.status ||
              paymentEntity.status === 'captured' ||
              paymentEntity.status === 'authorized')
        );

        const canActivate =
          hasVerified699Payment &&
          (eventType === 'payment.captured' ||
            eventType === 'subscription.charged' ||
            (eventType === 'subscription.activated' && subscriptionEntity?.status === 'active'));

        if (canActivate && paymentId) {
          processedPayments.set(paymentId, {
            restaurantId,
            paymentId,
            orderId,
            subscriptionId,
            currentPeriodStart: periodStartIso,
            currentPeriodEnd: periodEndIso,
            verifiedAt: nowIso,
          });

          verifiedWebhookUpdates.set(restaurantId, {
            restaurantId,
            eventId: eventId || `${eventType}:${nowMs}`,
            eventType,
            status: 'ACTIVE',
            planId: STOQO_PRO_MONTHLY_PLAN.planId,
            planName: STOQO_PRO_MONTHLY_PLAN.planName,
            amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
            amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
            currency: STOQO_PRO_MONTHLY_PLAN.currency,
            billingCycle: 'MONTHLY',
            razorpayPaymentId: paymentId,
            razorpayOrderId: orderId,
            razorpaySubscriptionId: subscriptionId,
            currentPeriodStart: periodStartIso,
            currentPeriodEnd: periodEndIso,
            cancelAtPeriodEnd: false,
            lastVerifiedPaymentAt: nowIso,
            updatedAt: nowIso,
          });
          subscriptionUpdated = true;
        }
      }

      rememberWebhookEventId(eventId);
      return res.json({
        received: true,
        duplicate: false,
        event: eventType,
        eventId: eventId || null,
        restaurantId,
        paymentId,
        subscriptionId,
        verifiedAmountInPaise: paymentEntity?.amount ?? STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        subscriptionStatus: subscriptionUpdated ? 'ACTIVE' : null,
        subscriptionUpdated,
      });
    }

    // 2. Payment Failure / Subscription Halted / Pending Events (NEVER unlock access)
    if (
      eventType === 'payment.failed' ||
      eventType === 'subscription.halted' ||
      eventType === 'subscription.pending'
    ) {
      const failureReason =
        paymentEntity?.error_description ||
        paymentEntity?.error_reason ||
        `Razorpay event: ${eventType}`;

      let subscriptionUpdated = false;
      if (restaurantId) {
        verifiedWebhookUpdates.set(restaurantId, {
          restaurantId,
          eventId: eventId || `${eventType}:${nowMs}`,
          eventType,
          status: 'PAYMENT_FAILED',
          planId: STOQO_PRO_MONTHLY_PLAN.planId,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          billingCycle: 'MONTHLY',
          razorpaySubscriptionId: subscriptionEntity?.id || null,
          lastError: String(failureReason).slice(0, 240),
          updatedAt: nowIso,
        });
        subscriptionUpdated = true;
      }

      rememberWebhookEventId(eventId);
      return res.json({
        received: true,
        duplicate: false,
        event: eventType,
        eventId: eventId || null,
        restaurantId,
        subscriptionStatus: subscriptionUpdated ? 'PAYMENT_FAILED' : null,
        subscriptionUpdated,
      });
    }

    // 3. Subscription Cancelled / Completed Events
    if (eventType === 'subscription.cancelled' || eventType === 'subscription.completed') {
      const periodEndIso =
        typeof subscriptionEntity?.current_end === 'number' && subscriptionEntity.current_end > 0
          ? new Date(subscriptionEntity.current_end * 1000).toISOString()
          : undefined;
      const isStillInPaidPeriod = Boolean(periodEndIso && Date.parse(periodEndIso) > nowMs);
      const nextStatus: 'CANCELLED' | 'EXPIRED' = isStillInPaidPeriod ? 'CANCELLED' : 'EXPIRED';

      let subscriptionUpdated = false;
      if (restaurantId) {
        verifiedWebhookUpdates.set(restaurantId, {
          restaurantId,
          eventId: eventId || `${eventType}:${nowMs}`,
          eventType,
          status: nextStatus,
          planId: STOQO_PRO_MONTHLY_PLAN.planId,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          billingCycle: 'MONTHLY',
          razorpaySubscriptionId: subscriptionEntity?.id || null,
          ...(periodEndIso ? { currentPeriodEnd: periodEndIso } : {}),
          cancelAtPeriodEnd: true,
          updatedAt: nowIso,
        });
        subscriptionUpdated = true;
      }

      rememberWebhookEventId(eventId);
      return res.json({
        received: true,
        duplicate: false,
        event: eventType,
        eventId: eventId || null,
        restaurantId,
        subscriptionStatus: subscriptionUpdated ? nextStatus : null,
        subscriptionUpdated,
      });
    }

    // 4. Benign / Unhandled Razorpay events acknowledged after signature verification
    rememberWebhookEventId(eventId);
    return res.json({
      received: true,
      duplicate: false,
      ignored: true,
      event: eventType,
      eventId: eventId || null,
    });
  });

  // Explicit 405 Method Not Allowed for non-POST calls to /webhook
  subscriptionRouter.all('/webhook', (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({
      received: false,
      error: 'Method not allowed. Razorpay webhooks must use HTTP POST.',
    });
  });

  return {
    subscriptionRouter,
    extractAuthenticatedUser,
    requireActiveTenantEntitlement,
    applyVerifiedWebhookOverlay,
  };
}

/**
 * Lightweight Express app containing ONLY subscription & Razorpay webhook routes.
 * Zero heavy native dependencies (no @napi-rs/canvas, no Gemini SDK) — ideal for Vercel Serverless Functions.
 */
export function createSubscriptionExpressApp(deps: ApiRouterDependencies = {}) {
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  const { subscriptionRouter } = createSubscriptionCore(deps);
  app.use('/api/subscription', subscriptionRouter);
  app.use('/subscription', subscriptionRouter);
  return app;
}

/**
 * Buffers exact raw request bytes before invoking Express inside Vercel Serverless Functions
 * so X-Razorpay-Signature HMAC-SHA256 verification always operates on unmodified wire bytes.
 */
export async function handleVercelNodeRequest(
  app: express.Express,
  req: IncomingMessage,
  res: ServerResponse,
  overrideUrl?: string
): Promise<void> {
  const reqAny = req as any;
  const method = (req.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD' && !reqAny.rawBody) {
    if (req.readable && !req.readableEnded) {
      const MAX_RAW_BODY_BYTES = 1024 * 1024; // 1 MiB cap for webhook & API JSON bodies
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufChunk.length;
        if (totalBytes > MAX_RAW_BODY_BYTES) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ received: false, error: 'Request payload too large.' }));
          return;
        }
        chunks.push(bufChunk);
      }
      const rawBuf = Buffer.concat(chunks);
      reqAny.rawBody = rawBuf;
      reqAny._body = true;

      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (rawBuf.length > 0 && contentType.includes('application/json')) {
        try {
          reqAny.body = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ received: false, error: 'Invalid JSON request body.' }));
          return;
        }
      } else if (rawBuf.length === 0) {
        reqAny.body = {};
      }
    } else if (typeof reqAny.body === 'string' || Buffer.isBuffer(reqAny.body)) {
      const rawBuf = Buffer.isBuffer(reqAny.body)
        ? reqAny.body
        : Buffer.from(reqAny.body, 'utf8');
      reqAny.rawBody = rawBuf;
      reqAny._body = true;
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (rawBuf.length > 0 && contentType.includes('application/json')) {
        try {
          reqAny.body = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ received: false, error: 'Invalid JSON request body.' }));
          return;
        }
      }
    }
  }

  if (overrideUrl) {
    req.url = overrideUrl;
  }

  await new Promise<void>((resolve) => {
    res.once('finish', resolve);
    res.once('close', resolve);
    app(req as any, res as any);
  });
}
