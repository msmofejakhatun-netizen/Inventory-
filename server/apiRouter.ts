import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { whatsappRouter } from '../whatsapp-server';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_AMOUNT_PAISE,
  STOQO_MONTHLY_CURRENCY,
  STOQO_MONTHLY_PLAN_ID,
  STOQO_MONTHLY_PLAN_NAME,
  STOQO_FREE_TRIAL_DAYS,
  evaluateSubscriptionEntitlement,
  type SubscriptionEntitlement,
} from '../src/utils/subscriptionEntitlement';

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
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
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
    // Non-fatal in unit test environments without config file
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

function constantTimeEqualHex(a: string, b: string): boolean {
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

function isValidTenantId(id: unknown): id is string {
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

// Lazy-load Gemini
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({ apiKey });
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

export function createApiRouter(deps: ApiRouterDependencies = {}) {
  const router = express.Router();
  const fetchFn = deps.fetchImpl || fetch;
  const getNowMs = deps.nowMs || (() => Date.now());

  // Idempotency registries (prevent duplicate payment activation and duplicate webhook retries)
  const processedPayments = new Map<string, ProcessedPaymentRecord>();
  const processedWebhookEvents = new Set<string>();

  router.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // Dedicated WhatsApp Business API routes
  router.use('/whatsapp', whatsappRouter);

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

    if (!tenantResult.data.entitlement.isEntitled) {
      return res.status(402).json({
        error: 'TRIAL_EXPIRED',
        code: 'SUBSCRIPTION_REQUIRED',
        message:
          'Your 14-day free trial has expired. Please subscribe to STOQO Professional (₹699/month) to restore access.',
        entitlement: tenantResult.data.entitlement,
      });
    }

    (req as any).authUser = authUser;
    (req as any).tenantContext = tenantResult.data;
    return next();
  }

  // ============================================================================
  // PROTECTED AI ROUTES (ENFORCE AUTH + TENANT ISOLATION + ACTIVE TRIAL/SUBSCRIPTION)
  // ============================================================================
  router.post('/ai/assistant', requireActiveTenantEntitlement, async (req: Request, res: Response) => {
    try {
      const { question, context } = req.body;
      if (!question || typeof question !== 'string') {
        return res.status(400).json({ error: 'Question is required' });
      }

      const ai = getGeminiClient();
      if (!ai) {
        return res.json({
          answer: `[AI Service offline or key not configured]. Based on your live system data: Total stock value is ₹${context?.totalStockValue ?? 0}, excess stock is ₹${context?.totalCashBlocked ?? 0}, and total vendor due is ₹${context?.totalVendorDue ?? 0}.`,
          basedOn: 'Live Firestore store snapshot',
        });
      }

      const prompt = `You are the executive AI Analyst for "STOQO" (Tagline: "Smart Stock. Smarter Business.").
You assist the Boss/Owner and Store Managers.
CRITICAL INTEGRITY RULES:
1. ONLY answer using the ACTUAL Firebase operational data provided in the context below.
2. NEVER invent mock purchases, fake transactions, hallucinated vendors, or imaginary stock levels.
3. You must end every response with a concise "Based on:" section listing the exact records, dates, and metrics consulted.
4. If there is insufficient data in the context to answer the question, state: "I don't have enough data to answer this accurately."

CURRENT RESTAURANT REAL DATA CONTEXT:
${JSON.stringify(context, null, 2)}

USER QUESTION:
"${question}"

Provide a concise, direct, professional response with the required "Based on:" section at the end.`;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
      });

      const text = response.text || 'Unable to generate analysis at this time.';
      res.json({ answer: text });
    } catch (error) {
      console.error('AI assistant error:', error);
      res.status(500).json({
        error: 'Failed to process AI assistant request',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  router.post('/ai/daily-brief', requireActiveTenantEntitlement, async (req: Request, res: Response) => {
    try {
      const { context } = req.body;
      const ai = getGeminiClient();

      if (!ai) {
        return res.json({
          brief: `Good Morning Boss\n\nStore Value: ₹${context?.totalStockValue ?? 0}\nExcess Stock: ₹${context?.totalCashBlocked ?? 0}\nVendor Due: ₹${context?.totalVendorDue ?? 0}\nPrice Hike Alerts: ${context?.priceHikesCount ?? 0}\nEmergency Issues: ${context?.emergencyIssuesCount ?? 0}\nHigh Wastage: ${context?.wastageCount ?? 0}\nRecommended Purchase Today: ₹${context?.recommendedPurchaseTotal ?? 0}`,
        });
      }

      const prompt = `Generate the executive "Good Morning Boss" daily brief for a restaurant owner based strictly on these actual Firebase metrics:
${JSON.stringify(context, null, 2)}

Follow this strict format:
Good Morning Boss

Store Value: ₹...
Excess Stock: ₹...
Vendor Due: ₹...
Price Hike Alerts: ...
Emergency Issues: ...
High Wastage: ...
Recommended Purchase Today: ₹...

Executive Insight: [2 short sentences analyzing priorities for today based ONLY on the above numbers. If any metric has zero records, say "No sufficient data available for this metric." Do not invent numbers.]`;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
      });

      res.json({ brief: response.text });
    } catch (error) {
      console.error('AI brief error:', error);
      res.status(500).json({ error: 'Failed to generate daily brief' });
    }
  });

  // ============================================================================
  // SUBSCRIPTION STATUS, AUTHORITATIVE SERVER CLOCK & ENTITLEMENT ROUTES
  // ============================================================================
  router.get('/subscription/status', (_req: Request, res: Response) => {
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
      razorpayPlanId: razorpayPlanId699,
      legacyPlan799Detected,
      keyId: isConfigured ? razorpayKey : null,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
    });
  });

  router.get('/subscription/entitlement', async (req: Request, res: Response) => {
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

    const nowMs = getNowMs();
    return res.json({
      restaurantId,
      isOwner: tenantResult.data.isOwner,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      entitlement: tenantResult.data.entitlement,
    });
  });

  /**
   * POST /api/subscription/create-order
   * Strictly enforces server-side price of ₹699 (69900 paise, INR).
   * Never trusts any amount or currency sent by the frontend.
   * Requires authenticated restaurant OWNER.
   * Uses ONLY RAZORPAY_PLAN_ID_MONTHLY_699 for recurring plans (never reuses ₹799 plan ID).
   */
  router.post('/subscription/create-order', async (req: Request, res: Response) => {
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
   * 3. Mandatory live Razorpay payment verification:
   *    - status must be 'captured' or 'authorized' (fails closed if API call fails or status is created/failed/refunded)
   *    - amount === 69900 paise (₹699)
   *    - currency === 'INR'
   *    - order_id matches when order-based
   * 4. Idempotency & cross-tenant anti-replay via processedPayments + Firestore processedPaymentIds
   */
  router.post('/subscription/verify-payment', async (req: Request, res: Response) => {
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
   * Verifies Razorpay webhook HMAC-SHA256 signature using RAZORPAY_WEBHOOK_SECRET
   * and processes webhook retries idempotently.
   */
  router.post('/subscription/webhook', (req: Request, res: Response) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return res.status(503).json({
        received: false,
        error: 'RAZORPAY_WEBHOOK_SECRET is not configured on server.',
      });
    }

    const signature = String(req.headers['x-razorpay-signature'] || '');
    const rawBody: Buffer | undefined = (req as any).rawBody;
    if (!signature || !rawBody) {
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
      return res.status(400).json({
        received: false,
        error: 'Invalid Razorpay webhook signature.',
      });
    }

    const eventType = String(req.body?.event || '');
    const paymentEntity = req.body?.payload?.payment?.entity;
    const eventId =
      String(req.headers['x-razorpay-event-id'] || '') ||
      `${eventType}:${paymentEntity?.id || ''}`;

    if (eventId && processedWebhookEvents.has(eventId)) {
      return res.json({
        received: true,
        duplicate: true,
        event: eventType,
      });
    }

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
    }

    if (eventId) {
      processedWebhookEvents.add(eventId);
    }

    return res.json({
      received: true,
      duplicate: false,
      event: eventType,
      paymentId: paymentEntity?.id || null,
      verifiedAmountInPaise: paymentEntity?.amount || null,
    });
  });

  return router;
}

export const apiRouter = createApiRouter();
