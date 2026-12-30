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
  STOQO_SUBSCRIPTION_VALIDITY_DAYS,
  STOQO_SUBSCRIPTION_VALIDITY_MS,
  MS_PER_DAY,
  resolveGracePeriodDays,
  evaluateSubscriptionEntitlement,
  type SubscriptionEntitlement,
} from '../src/utils/subscriptionEntitlement.js';
import {
  resolveEffectivePermissions,
  hasEffectivePermission,
  isMembershipActiveForAccess,
  VALID_USER_ROLES,
  type PermissionKey,
  type RolePermissionsMap,
} from '../src/utils/rbac.js';
import type { SubscriptionPaymentHistoryEntry, UserRole } from '../src/types/index.js';

// ============================================================================
// STOQO PROFESSIONAL 30-DAY SUBSCRIPTION CONFIGURATION (SERVER-AUTHORITATIVE)
// ============================================================================
export const STOQO_PRO_MONTHLY_PLAN = {
  product: 'STOQO',
  planId: STOQO_MONTHLY_PLAN_ID, // 'stoqo_professional_monthly_699'
  planName: STOQO_MONTHLY_PLAN_NAME, // 'STOQO PROFESSIONAL'
  displayPlan: 'Professional 30-Day Recurring',
  tagline: 'Smart Stock. Smarter Business.',
  priceInInr: STOQO_MONTHLY_PRICE_INR, // 699
  amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE, // 69900
  currency: STOQO_MONTHLY_CURRENCY, // 'INR'
  billingCycle: 'monthly',
  validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS, // 30
  renewalInterval: 'Every 30 days',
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
  memberRole?: UserRole;
  memberDepartmentId?: string | null;
  memberPermissions?: RolePermissionsMap;
  entitlement: SubscriptionEntitlement;
}

export function hasTenantPermission(
  tenant: TenantEntitlementContext | null | undefined,
  permission: PermissionKey
): boolean {
  if (!tenant) return false;
  if (tenant.isOwner || tenant.memberRole === 'OWNER') return true;
  if (!tenant.memberRole) return false;
  return hasEffectivePermission(tenant.memberRole, tenant.memberPermissions, permission);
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
  status:
    | 'TRIAL'
    | 'ACTIVE'
    | 'PENDING'
    | 'PAYMENT_FAILED'
    | 'HALTED'
    | 'PAUSED'
    | 'CANCELLED'
    | 'EXPIRED';
  planId: string;
  planName: string;
  amount: number;
  amountInPaise: number;
  currency: string;
  billingCycle: 'MONTHLY';
  razorpayPlanId?: string | null;
  razorpayPaymentId?: string | null;
  razorpayOrderId?: string | null;
  razorpaySubscriptionId?: string | null;
  razorpaySubscriptionStatus?: string | null;
  autoPayAuthorized?: boolean;
  nextChargeAt?: string | null;
  paidCount?: number;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  validityDays?: number;
  gracePeriodDays?: number | null;
  gracePeriodEndsAt?: string | null;
  renewalFailedAt?: string | null;
  paymentHistoryEntry?: SubscriptionPaymentHistoryEntry | null;
  cancelAtPeriodEnd?: boolean;
  lastVerifiedPaymentAt?: string;
  lastError?: string | null;
  updatedAt: string;
}

interface VerifiedPlanCacheEntry {
  planId: string;
  amount: number;
  currency: string;
  period: string;
  interval: number;
  verifiedAtMs: number;
}

const MAX_TRACKED_WEBHOOK_EVENTS = 10000;
const PLAN_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RAZORPAY_TOTAL_MONTHLY_CYCLES = 120; // 10 years of automatic monthly renewals

export function createSubscriptionCore(deps: ApiRouterDependencies = {}) {
  const subscriptionRouter = express.Router();
  const fetchFn = deps.fetchImpl || fetch;
  const getNowMs = deps.nowMs || (() => Date.now());

  // Idempotency & anti-replay registries
  const processedPayments = new Map<string, ProcessedPaymentRecord>();
  const processedSubscriptions = new Map<string, string>(); // razorpaySubscriptionId -> restaurantId
  const processedWebhookEvents = new Set<string>();
  const verifiedWebhookUpdates = new Map<string, VerifiedWebhookSubscriptionUpdate>();
  const pendingCreatedSubscriptions = new Map<string, string>(); // restaurantId -> created sub_...
  const inFlightSubscriptionCreates = new Map<string, Promise<any>>();
  const verifiedPlanCache = new Map<string, VerifiedPlanCacheEntry>();

  function rememberWebhookEventId(eventId: string) {
    if (!eventId) return;
    if (processedWebhookEvents.size >= MAX_TRACKED_WEBHOOK_EVENTS) {
      const oldestKey = processedWebhookEvents.values().next().value;
      if (oldestKey) processedWebhookEvents.delete(oldestKey);
    }
    processedWebhookEvents.add(eventId);
  }

  function getConfiguredGracePeriodDays(): number {
    return resolveGracePeriodDays(process.env.SUBSCRIPTION_GRACE_PERIOD_DAYS);
  }

  function resolveMonthlyPeriodEndIso(
    nowMs: number,
    unixSeconds?: unknown,
    existingPeriodEndIso?: string | null
  ): string {
    const existingEndMs = existingPeriodEndIso ? Date.parse(existingPeriodEndIso) : NaN;
    const baseMs = Number.isFinite(existingEndMs) && existingEndMs > nowMs ? existingEndMs : nowMs;
    const maxPeriodEndMs = baseMs + 35 * MS_PER_DAY;
    if (typeof unixSeconds === 'number' && Number.isFinite(unixSeconds) && unixSeconds > 0) {
      const candidateMs = unixSeconds * 1000;
      if (candidateMs > nowMs && candidateMs <= maxPeriodEndMs) {
        return new Date(candidateMs).toISOString();
      }
    }
    return new Date(baseMs + STOQO_SUBSCRIPTION_VALIDITY_MS).toISOString();
  }

  function mergePaymentHistory(
    existing: unknown,
    entry?: SubscriptionPaymentHistoryEntry | null
  ): SubscriptionPaymentHistoryEntry[] {
    const list: SubscriptionPaymentHistoryEntry[] = Array.isArray(existing)
      ? existing.filter(
          (item): item is SubscriptionPaymentHistoryEntry =>
            Boolean(item && typeof item === 'object' && typeof (item as any).paymentId === 'string')
        )
      : [];
    if (!entry || !entry.paymentId) return list;
    const existsIdx = list.findIndex((i) => i.paymentId === entry.paymentId && i.status === entry.status);
    if (existsIdx >= 0) return list;
    return [entry, ...list].slice(0, 100);
  }

  function getRazorpayAuthHeader(keyId: string, keySecret: string): string {
    return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  }

  /**
   * Validates that RAZORPAY_PLAN_ID_MONTHLY_699 exists in Razorpay and is configured for
   * strictly ₹699 (69900 paise) INR billed monthly (interval = 1).
   */
  async function verifyConfiguredMonthlyPlan699(
    razorpayKey: string,
    razorpaySecret: string,
    planId: string
  ): Promise<{ ok: true; plan: VerifiedPlanCacheEntry } | { ok: false; status: number; error: string }> {
    const nowMs = getNowMs();
    const cached = verifiedPlanCache.get(planId);
    if (cached && nowMs - cached.verifiedAtMs < PLAN_CACHE_TTL_MS) {
      return { ok: true, plan: cached };
    }

    try {
      const planRes = await fetchFn(
        `https://api.razorpay.com/v1/plans/${encodeURIComponent(planId)}`,
        {
          method: 'GET',
          headers: { Authorization: getRazorpayAuthHeader(razorpayKey, razorpaySecret) },
        }
      );

      if (!planRes.ok) {
        const errBody: any = await planRes.json().catch(() => ({}));
        return {
          ok: false,
          status: planRes.status === 404 ? 503 : 502,
          error:
            errBody?.error?.description ||
            'Configured RAZORPAY_PLAN_ID_MONTHLY_699 could not be verified with Razorpay.',
        };
      }

      const planData: any = await planRes.json();
      const amount = Number(planData?.item?.amount);
      const currency = String(planData?.item?.currency || '').toUpperCase();
      const period = String(planData?.period || '').toLowerCase();
      const interval = Number(planData?.interval || 0);

      if (
        amount !== STOQO_PRO_MONTHLY_PLAN.amountInPaise ||
        currency !== STOQO_PRO_MONTHLY_PLAN.currency ||
        period !== 'monthly' ||
        interval !== 1
      ) {
        return {
          ok: false,
          status: 502,
          error: `Configured Razorpay plan (${planId}) does not match STOQO ₹699/month (69900 paise INR, monthly x 1). Found: ${amount} ${currency} / ${period} x ${interval}.`,
        };
      }

      const entry: VerifiedPlanCacheEntry = {
        planId,
        amount,
        currency,
        period,
        interval,
        verifiedAtMs: nowMs,
      };
      verifiedPlanCache.set(planId, entry);
      return { ok: true, plan: entry };
    } catch (err: any) {
      return {
        ok: false,
        status: 502,
        error: err?.message || 'Unable to verify Razorpay monthly plan configuration.',
      };
    }
  }

  /**
   * Reconciles a tenant's stored Razorpay subscription directly against Razorpay's API so
   * Vercel serverless cold starts still reflect asynchronous renewals, halts, pauses, resumes,
   * and cancellations reliably.
   */
  async function reconcileLiveRazorpaySubscription(
    tenant: TenantEntitlementContext
  ): Promise<VerifiedWebhookSubscriptionUpdate | null> {
    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    const configuredPlanId = process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || null;
    if (!razorpayKey || !razorpaySecret) return null;

    const existingSub = tenant.subscription;
    const subId =
      (typeof existingSub?.razorpaySubscriptionId === 'string' && existingSub.razorpaySubscriptionId) ||
      (typeof existingSub?.pendingRazorpaySubscriptionId === 'string' &&
        existingSub.pendingRazorpaySubscriptionId) ||
      null;
    if (!subId || !/^sub_[a-zA-Z0-9_]+$/.test(subId)) return null;

    try {
      const authHeader = getRazorpayAuthHeader(razorpayKey, razorpaySecret);
      const rzpRes = await fetchFn(
        `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subId)}`,
        {
          method: 'GET',
          headers: { Authorization: authHeader },
        }
      );
      if (!rzpRes.ok) return null;

      const rzpSub: any = await rzpRes.json();
      if (!rzpSub || rzpSub.id !== subId) return null;

      // Strict tenant & plan isolation check
      if (rzpSub?.notes?.restaurantId !== tenant.restaurantId) {
        return null;
      }
      if (configuredPlanId && rzpSub.plan_id && rzpSub.plan_id !== configuredPlanId) {
        return null;
      }

      const rzpStatus = String(rzpSub.status || '').toLowerCase();
      if (rzpStatus === 'created') return null;

      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const paidCount = Number(rzpSub.paid_count || 0);
      const currentStartIso =
        typeof rzpSub.current_start === 'number' && rzpSub.current_start > 0
          ? new Date(rzpSub.current_start * 1000).toISOString()
          : undefined;
      const currentEndIso =
        typeof rzpSub.current_end === 'number' && rzpSub.current_end > 0
          ? new Date(rzpSub.current_end * 1000).toISOString()
          : undefined;
      const nextChargeAtIso =
        typeof rzpSub.charge_at === 'number' && rzpSub.charge_at > 0
          ? new Date(rzpSub.charge_at * 1000).toISOString()
          : typeof rzpSub.start_at === 'number' && rzpSub.start_at > 0
          ? new Date(rzpSub.start_at * 1000).toISOString()
          : null;

      let mappedStatus: VerifiedWebhookSubscriptionUpdate['status'] | null = null;
      let autoPayAuthorized = false;
      let cancelAtPeriodEnd = Boolean(existingSub?.cancelAtPeriodEnd);
      let resolvedPaymentId: string | null = existingSub?.razorpayPaymentId || null;

      if (rzpStatus === 'active' && paidCount >= 1) {
        mappedStatus = 'ACTIVE';
        autoPayAuthorized = true;
        cancelAtPeriodEnd = false;

        // Best-effort lookup of latest paid invoice payment_id if we don't have one yet
        if (!resolvedPaymentId) {
          try {
            const invRes = await fetchFn(
              `https://api.razorpay.com/v1/invoices?subscription_id=${encodeURIComponent(subId)}&count=1`,
              { method: 'GET', headers: { Authorization: authHeader } }
            );
            if (invRes.ok) {
              const invData: any = await invRes.json();
              const latestPaid = Array.isArray(invData?.items)
                ? invData.items.find(
                    (inv: any) =>
                      inv?.status === 'paid' &&
                      typeof inv?.payment_id === 'string' &&
                      inv.amount_paid === STOQO_PRO_MONTHLY_PLAN.amountInPaise
                  )
                : null;
              if (latestPaid?.payment_id) {
                resolvedPaymentId = latestPaid.payment_id;
              }
            }
          } catch {
            // Non-fatal
          }
        }
      } else if (rzpStatus === 'authenticated') {
        autoPayAuthorized = true;
        mappedStatus = tenant.entitlement.isTrialActive ? 'TRIAL' : 'PENDING';
      } else if (rzpStatus === 'pending') {
        autoPayAuthorized = true;
        mappedStatus = tenant.entitlement.isTrialActive ? 'TRIAL' : 'PENDING';
      } else if (rzpStatus === 'halted') {
        autoPayAuthorized = false;
        mappedStatus = 'HALTED';
      } else if (rzpStatus === 'paused') {
        autoPayAuthorized = false;
        mappedStatus = 'PAUSED';
      } else if (rzpStatus === 'cancelled' || rzpStatus === 'completed') {
        autoPayAuthorized = false;
        cancelAtPeriodEnd = true;
        const stillInPaidPeriod = Boolean(currentEndIso && Date.parse(currentEndIso) > nowMs);
        mappedStatus = stillInPaidPeriod ? 'CANCELLED' : 'EXPIRED';
      }

      if (!mappedStatus) return null;

      // Avoid redundant sync payloads if Firestore already reflects the exact state
      const existingNormStatus = String(existingSub?.status || '').toUpperCase();
      const targetNormStatus = mappedStatus === 'TRIAL' ? 'TRIALING' : mappedStatus;
      const statusMatches =
        existingNormStatus === mappedStatus ||
        (mappedStatus === 'TRIAL' &&
          (existingNormStatus === 'TRIALING' || existingNormStatus === 'TRIAL'));
      const subStatusMatches =
        String(existingSub?.razorpaySubscriptionStatus || '').toLowerCase() === rzpStatus;
      const periodMatches =
        !currentEndIso || existingSub?.currentPeriodEnd === currentEndIso;
      const autoPayMatches = Boolean(existingSub?.autoPayAuthorized) === autoPayAuthorized;

      if (
        statusMatches &&
        subStatusMatches &&
        periodMatches &&
        autoPayMatches &&
        existingSub?.razorpaySubscriptionId === subId
      ) {
        return null;
      }

      const validPeriodEnd =
        mappedStatus === 'ACTIVE'
          ? resolveMonthlyPeriodEndIso(nowMs, rzpSub.current_end)
          : currentEndIso;

      return {
        restaurantId: tenant.restaurantId,
        eventId: `rzp_sync:${subId}:${rzpStatus}:${paidCount}:${validPeriodEnd || 'none'}`,
        eventType: `razorpay.sync.${rzpStatus}`,
        status: mappedStatus,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        billingCycle: 'MONTHLY',
        razorpayPlanId: rzpSub.plan_id || configuredPlanId,
        razorpayPaymentId: resolvedPaymentId,
        razorpaySubscriptionId: subId,
        razorpaySubscriptionStatus: rzpStatus,
        autoPayAuthorized,
        nextChargeAt: nextChargeAtIso,
        paidCount,
        ...(mappedStatus === 'ACTIVE' && currentStartIso
          ? { currentPeriodStart: currentStartIso }
          : {}),
        ...(validPeriodEnd && (mappedStatus === 'ACTIVE' || mappedStatus === 'CANCELLED')
          ? { currentPeriodEnd: validPeriodEnd }
          : {}),
        cancelAtPeriodEnd,
        ...(mappedStatus === 'ACTIVE' ? { lastVerifiedPaymentAt: nowIso } : {}),
        ...(mappedStatus === 'HALTED'
          ? { lastError: 'Subscription halted after unsuccessful automatic billing retries.' }
          : mappedStatus === 'PAUSED'
          ? { lastError: 'Recurring subscription is currently paused.' }
          : {}),
        updatedAt: nowIso,
      };
    } catch {
      return null;
    }
  }

  function applyVerifiedWebhookOverlay(
    tenant: TenantEntitlementContext,
    explicitSync?: VerifiedWebhookSubscriptionUpdate | null
  ): { tenant: TenantEntitlementContext; pendingWebhookSync: VerifiedWebhookSubscriptionUpdate | null } {
    const webhookUpdate = explicitSync || verifiedWebhookUpdates.get(tenant.restaurantId);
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
      !explicitSync &&
        ((webhookUpdate.razorpayPaymentId &&
          (existingSub?.razorpayPaymentId === webhookUpdate.razorpayPaymentId ||
            existingPaymentIds.includes(webhookUpdate.razorpayPaymentId)) &&
          existingSub?.status === webhookUpdate.status) ||
          (Number.isFinite(existingUpdatedMs) &&
            existingUpdatedMs >= webhookUpdatedMs &&
            existingSub?.status === webhookUpdate.status &&
            String(existingSub?.razorpaySubscriptionStatus || '') ===
              String(webhookUpdate.razorpaySubscriptionStatus || '')))
    );

    if (alreadyPersisted) {
      return { tenant, pendingWebhookSync: null };
    }

    // Never downgrade an active 14-day trial on an unrelated payment.failed event.
    // For previously paid recurring subscriptions experiencing a renewal failure, apply configurable grace period.
    const existingHasPaidCycle = Boolean(
      existingSub?.razorpayPaymentId ||
        existingSub?.lastVerifiedPaymentAt ||
        (typeof existingSub?.paidCount === 'number' && existingSub.paidCount >= 1)
    );
    if (webhookUpdate.status === 'PAYMENT_FAILED' && tenant.entitlement.isTrialActive && !existingHasPaidCycle) {
      return { tenant, pendingWebhookSync: null };
    }

    const graceDays = getConfiguredGracePeriodDays();
    const existingPaidEndMs = existingSub?.currentPeriodEnd
      ? Date.parse(String(existingSub.currentPeriodEnd))
      : NaN;
    const isRenewalFailureEvent =
      (webhookUpdate.status === 'PAYMENT_FAILED' || webhookUpdate.status === 'PENDING') &&
      existingHasPaidCycle &&
      Number.isFinite(existingPaidEndMs);
    const computedGraceEndIso = isRenewalFailureEvent
      ? (() => {
          const baseEndMs = Math.max(getNowMs(), existingPaidEndMs);
          if (graceDays <= 0) return null;
          return webhookUpdate.gracePeriodEndsAt || new Date(baseEndMs + graceDays * MS_PER_DAY).toISOString();
        })()
      : webhookUpdate.gracePeriodEndsAt;

    // Preserve active 14-day trial status when recurring autopay is authenticated for future start_at
    const effectiveStatus =
      webhookUpdate.status === 'TRIAL' && tenant.entitlement.isTrialActive
        ? existingSub?.status || 'trialing'
        : webhookUpdate.status;

    const mergedHistory = mergePaymentHistory(
      existingSub?.paymentHistory,
      webhookUpdate.paymentHistoryEntry
    );

    const mergedSubscription: Record<string, any> = {
      ...(existingSub || {
        id: 'current',
        restaurantId: tenant.restaurantId,
      }),
      planId: webhookUpdate.planId,
      planName: webhookUpdate.planName,
      status: effectiveStatus,
      amount: webhookUpdate.amount,
      amountInPaise: webhookUpdate.amountInPaise,
      currency: webhookUpdate.currency,
      billingCycle: webhookUpdate.billingCycle,
      validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
      gracePeriodDays: graceDays,
      updatedAt: webhookUpdate.updatedAt,
      ...(webhookUpdate.razorpayPlanId ? { razorpayPlanId: webhookUpdate.razorpayPlanId } : {}),
      ...(webhookUpdate.razorpayPaymentId
        ? {
            razorpayPaymentId: webhookUpdate.razorpayPaymentId,
            processedPaymentIds: Array.from(
              new Set([...existingPaymentIds, webhookUpdate.razorpayPaymentId])
            ),
          }
        : {}),
      ...(mergedHistory.length > 0 ? { paymentHistory: mergedHistory } : {}),
      ...(webhookUpdate.razorpayOrderId ? { razorpayOrderId: webhookUpdate.razorpayOrderId } : {}),
      ...(webhookUpdate.razorpaySubscriptionId
        ? { razorpaySubscriptionId: webhookUpdate.razorpaySubscriptionId }
        : {}),
      ...(webhookUpdate.razorpaySubscriptionStatus
        ? { razorpaySubscriptionStatus: webhookUpdate.razorpaySubscriptionStatus }
        : {}),
      ...(typeof webhookUpdate.autoPayAuthorized === 'boolean'
        ? { autoPayAuthorized: webhookUpdate.autoPayAuthorized }
        : {}),
      ...(webhookUpdate.nextChargeAt !== undefined
        ? { nextChargeAt: webhookUpdate.nextChargeAt }
        : {}),
      ...(typeof webhookUpdate.paidCount === 'number'
        ? { paidCount: webhookUpdate.paidCount }
        : {}),
      ...(webhookUpdate.currentPeriodStart
        ? { currentPeriodStart: webhookUpdate.currentPeriodStart }
        : {}),
      ...(webhookUpdate.currentPeriodEnd
        ? { currentPeriodEnd: webhookUpdate.currentPeriodEnd }
        : {}),
      ...(computedGraceEndIso !== undefined
        ? { gracePeriodEndsAt: computedGraceEndIso }
        : webhookUpdate.status === 'ACTIVE'
        ? { gracePeriodEndsAt: null, renewalFailedAt: null }
        : {}),
      ...(webhookUpdate.renewalFailedAt !== undefined
        ? { renewalFailedAt: webhookUpdate.renewalFailedAt }
        : {}),
      ...(typeof webhookUpdate.cancelAtPeriodEnd === 'boolean'
        ? { cancelAtPeriodEnd: webhookUpdate.cancelAtPeriodEnd }
        : {}),
      ...(webhookUpdate.lastVerifiedPaymentAt
        ? { lastVerifiedPaymentAt: webhookUpdate.lastVerifiedPaymentAt }
        : {}),
      ...(webhookUpdate.lastError !== undefined ? { lastError: webhookUpdate.lastError } : {}),
    };

    const resolvedPendingSync: VerifiedWebhookSubscriptionUpdate = {
      ...webhookUpdate,
      validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
      gracePeriodDays: graceDays,
      ...(computedGraceEndIso !== undefined ? { gracePeriodEndsAt: computedGraceEndIso } : {}),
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
      pendingWebhookSync: resolvedPendingSync,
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

      if (
        restaurant.isDeleted === true ||
        String(restaurant.accountStatus || '').toUpperCase() === 'DELETED'
      ) {
        return {
          ok: false,
          status: 403,
          error: 'This restaurant account has been deleted and deactivated.',
        };
      }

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

      // Resolve active membership, role, suspension status, department scope, and effective permissions
      let isOwner = restaurant.ownerUid === authUser.uid;
      let memberRole: UserRole = isOwner ? 'OWNER' : 'DEPARTMENT_STAFF';
      let memberDepartmentId: string | null = null;
      let memberPermissions: RolePermissionsMap = resolveEffectivePermissions(
        isOwner ? 'OWNER' : null
      );

      if (!isOwner) {
        const memberRes = await fetchFn(
          `${baseUrl}/restaurants/${encodeURIComponent(restaurantId)}/users/${encodeURIComponent(authUser.uid)}`,
          { method: 'GET', headers }
        );
        if (!memberRes.ok) {
          return {
            ok: false,
            status: 403,
            error: 'Active restaurant membership is required to access this workspace.',
          };
        }
        const memberJson: any = await memberRes.json();
        const memberData = fromFirestoreFields(memberJson?.fields || {});
        if (!isMembershipActiveForAccess(memberData)) {
          return {
            ok: false,
            status: 403,
            error: 'Your access to this restaurant has been suspended or revoked.',
          };
        }
        const rawRole = String(memberData.role || '') as UserRole;
        memberRole = VALID_USER_ROLES.has(rawRole) ? rawRole : 'DEPARTMENT_STAFF';
        isOwner = memberRole === 'OWNER';
        memberDepartmentId =
          typeof memberData.departmentId === 'string' && memberData.departmentId.trim()
            ? memberData.departmentId.trim()
            : null;
        memberPermissions = resolveEffectivePermissions(memberRole, memberData.permissions || null);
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
          memberRole,
          memberDepartmentId,
          memberPermissions,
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

    if (
      resolvedTenant.restaurant?.isDeleted === true ||
      String(resolvedTenant.restaurant?.accountStatus || '').toUpperCase() === 'DELETED'
    ) {
      return res.status(403).json({
        error: 'TENANT_DELETED',
        code: 'ACCOUNT_DEACTIVATED',
        message: 'This restaurant account has been deleted and deactivated.',
      });
    }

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

  function requireTenantPermission(permission: PermissionKey) {
    return async (req: Request, res: Response, next: NextFunction) => {
      await requireActiveTenantEntitlement(req, res, () => {
        const tenant = (req as any).tenantContext as TenantEntitlementContext | undefined;
        if (!hasTenantPermission(tenant, permission)) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            code: 'PERMISSION_DENIED',
            message: 'You do not have permission to perform this action in this restaurant.',
          });
        }
        return next();
      });
    };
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
      gracePeriodDays: getConfiguredGracePeriodDays(),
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

    // Check warm webhook overlay first; fall back to live Razorpay Subscription API reconciliation
    // so serverless cold starts stay 100% synchronized with Razorpay billing state.
    let { tenant: resolvedTenant, pendingWebhookSync } = applyVerifiedWebhookOverlay(
      tenantResult.data
    );
    if (!pendingWebhookSync) {
      const liveSync = await reconcileLiveRazorpaySubscription(resolvedTenant);
      if (liveSync) {
        const reconciled = applyVerifiedWebhookOverlay(resolvedTenant, liveSync);
        resolvedTenant = reconciled.tenant;
        pendingWebhookSync = reconciled.pendingWebhookSync;
      }
    }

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
   * Shared handler for POST /api/subscription/create-subscription (and /create-order alias).
   * - Exclusively uses Razorpay Subscriptions API (NEVER one-time orders).
   * - Reads plan ID strictly from RAZORPAY_PLAN_ID_MONTHLY_699 and validates ₹699/month INR with Razorpay.
   * - Requires authenticated restaurant OWNER and explicit recurring billing consent.
   * - Prevents duplicate subscriptions via in-flight locks + pending subscription reuse + active checks.
   * - Preserves active 14-day free trial via start_at (when > 15 min remain) without resetting or extending trial.
   */
  const handleCreateRecurringSubscription = async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const { restaurantId, recurringConsent } = req.body || {};
    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        error: 'MISSING_RESTAURANT_ID',
        message: 'A valid restaurantId is required to create a STOQO recurring subscription.',
      });
    }

    if (recurringConsent !== true) {
      return res.status(400).json({
        error: 'CONSENT_REQUIRED',
        message:
          'Explicit recurring billing consent (₹699/month automatic renewal) is required before starting checkout.',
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
        message: 'Only the restaurant Owner can manage billing and authorize recurring subscriptions.',
      });
    }

    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    // Strictly read recurring ₹699 plan ID from env; NEVER hardcode and NEVER reuse legacy ₹799 plan ID
    const razorpayPlanId699 = (process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || '').trim();

    if (!razorpayKey || !razorpaySecret) {
      return res.status(503).json({
        configured: false,
        error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message:
          'Razorpay credentials (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured on the server.',
      });
    }

    if (!razorpayPlanId699) {
      return res.status(503).json({
        configured: false,
        error: 'RECURRING_PLAN_NOT_CONFIGURED',
        message:
          'Recurring monthly plan (RAZORPAY_PLAN_ID_MONTHLY_699) is not configured on the server. One-time orders are disabled for recurring STOQO subscriptions.',
      });
    }

    // Guard against duplicate parallel requests from rapid button clicks
    const existingFlight = inFlightSubscriptionCreates.get(restaurantId);
    if (existingFlight) {
      try {
        const flightResult = await existingFlight;
        return res.status(flightResult.status).json(flightResult.body);
      } catch (err: any) {
        return res.status(500).json({
          error: 'SUBSCRIPTION_CREATE_FAILED',
          message: err?.message || 'Failed to create Razorpay recurring subscription.',
        });
      }
    }

    const createPromise = (async (): Promise<{ status: number; body: Record<string, any> }> => {
      const { tenant: resolvedTenant } = applyVerifiedWebhookOverlay(tenantResult.data);
      const existingSub = resolvedTenant.subscription;
      const entitlement = resolvedTenant.entitlement;

      // Block duplicate active paid subscriptions (unless cancelled/expired/halted/paused)
      if (entitlement.isPaidActive && !existingSub?.cancelAtPeriodEnd) {
        return {
          status: 409,
          body: {
            error: 'ALREADY_SUBSCRIBED',
            message:
              'Your restaurant already has an active STOQO Professional ₹699/month subscription.',
            subscriptionId: existingSub?.razorpaySubscriptionId || null,
          },
        };
      }

      // Validate Razorpay Plan is strictly ₹699 (69900 paise) INR monthly
      const planCheck = await verifyConfiguredMonthlyPlan699(
        razorpayKey,
        razorpaySecret,
        razorpayPlanId699
      );
      if ('error' in planCheck) {
        return {
          status: planCheck.status,
          body: {
            error: 'INVALID_RAZORPAY_PLAN',
            message: planCheck.error,
          },
        };
      }

      const authHeader = getRazorpayAuthHeader(razorpayKey, razorpaySecret);
      const nowMs = getNowMs();
      const nowSec = Math.floor(nowMs / 1000);

      // Compute optional deferred start_at ONLY if user is currently within their existing 14-day trial (>15 min left)
      // Never resets or extends trialEndDate!
      const trialEndMs = entitlement.trialEndDate ? Date.parse(entitlement.trialEndDate) : NaN;
      const isDeferredTrialStart = Boolean(
        entitlement.isTrialActive &&
          Number.isFinite(trialEndMs) &&
          trialEndMs > nowMs + 15 * 60 * 1000
      );
      const desiredStartAtSec = isDeferredTrialStart ? Math.floor(trialEndMs / 1000) : null;

      // Check existing Razorpay subscription to prevent duplicates & reuse incomplete 'created' sessions
      const candidateSubIds = Array.from(
        new Set(
          [
            existingSub?.razorpaySubscriptionId,
            existingSub?.pendingRazorpaySubscriptionId,
            pendingCreatedSubscriptions.get(restaurantId),
          ].filter((v): v is string => typeof v === 'string' && /^sub_[a-zA-Z0-9_]+$/.test(v))
        )
      );

      for (const candidateId of candidateSubIds) {
        try {
          const checkRes = await fetchFn(
            `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(candidateId)}`,
            {
              method: 'GET',
              headers: { Authorization: authHeader },
            }
          );
          if (!checkRes.ok) continue;
          const existingRzpSub: any = await checkRes.json();
          if (
            existingRzpSub?.notes?.restaurantId !== restaurantId ||
            existingRzpSub?.plan_id !== razorpayPlanId699
          ) {
            continue;
          }

          const existingRzpStatus = String(existingRzpSub.status || '').toLowerCase();

          // Already authorized or active on Razorpay -> block creating a second recurring mandate!
          if (existingRzpStatus === 'active' || existingRzpStatus === 'authenticated') {
            return {
              status: 409,
              body: {
                error: 'ALREADY_AUTHORIZED',
                message:
                  existingRzpStatus === 'authenticated'
                    ? 'Recurring auto-pay is already authorized for this restaurant and scheduled to bill ₹699/month automatically.'
                    : 'An active recurring subscription already exists for this restaurant.',
                subscriptionId: existingRzpSub.id,
                razorpaySubscriptionStatus: existingRzpStatus,
              },
            };
          }

          // Incomplete checkout still in 'created' status -> reuse it cleanly instead of creating duplicates!
          if (existingRzpStatus === 'created') {
            const existingStartAtSec =
              typeof existingRzpSub.start_at === 'number' && existingRzpSub.start_at > 0
                ? existingRzpSub.start_at
                : null;
            const startAtStillValid =
              (!desiredStartAtSec && !existingStartAtSec) ||
              (desiredStartAtSec !== null &&
                existingStartAtSec !== null &&
                existingStartAtSec > nowSec + 300 &&
                Math.abs(existingStartAtSec - desiredStartAtSec) <= 3600);

            if (startAtStillValid) {
              pendingCreatedSubscriptions.set(restaurantId, existingRzpSub.id);
              return {
                status: 200,
                body: {
                  mode: 'subscription',
                  subscriptionId: existingRzpSub.id,
                  planId: razorpayPlanId699,
                  stoqoPlanId: STOQO_PRO_MONTHLY_PLAN.planId,
                  keyId: razorpayKey,
                  amount: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
                  priceInInr: STOQO_PRO_MONTHLY_PLAN.priceInInr,
                  currency: STOQO_PRO_MONTHLY_PLAN.currency,
                  totalCount: RAZORPAY_TOTAL_MONTHLY_CYCLES,
                  startAt: existingStartAtSec
                    ? new Date(existingStartAtSec * 1000).toISOString()
                    : null,
                  isDeferredTrialStart: Boolean(existingStartAtSec && existingStartAtSec > nowSec),
                  reusedExisting: true,
                  planName: STOQO_PRO_MONTHLY_PLAN.planName,
                  description: 'STOQO Professional Monthly Subscription (₹699 / month)',
                },
              };
            }
          }
        } catch {
          // Non-fatal check failure; continue to create fresh subscription
        }
      }

      // Create new recurring subscription via Razorpay Subscriptions API
      const createPayload: Record<string, any> = {
        plan_id: razorpayPlanId699,
        total_count: RAZORPAY_TOTAL_MONTHLY_CYCLES,
        quantity: 1,
        customer_notify: 1,
        ...(desiredStartAtSec ? { start_at: desiredStartAtSec } : {}),
        notes: {
          product: STOQO_PRO_MONTHLY_PLAN.product,
          plan: STOQO_PRO_MONTHLY_PLAN.displayPlan,
          planId: STOQO_PRO_MONTHLY_PLAN.planId,
          restaurantId,
          ownerUid: authUser.uid,
          amountInPaise: String(STOQO_PRO_MONTHLY_PLAN.amountInPaise),
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          ...(entitlement.trialEndDate ? { trialEndDate: entitlement.trialEndDate } : {}),
        },
      };

      const subResponse = await fetchFn('https://api.razorpay.com/v1/subscriptions', {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(createPayload),
      });

      const subData: any = await subResponse.json().catch(() => ({}));
      if (!subResponse.ok || !subData.id) {
        return {
          status: subResponse.status || 502,
          body: {
            error: 'RAZORPAY_SUBSCRIPTION_CREATE_FAILED',
            message:
              subData?.error?.description || 'Razorpay API rejected recurring subscription creation.',
          },
        };
      }

      pendingCreatedSubscriptions.set(restaurantId, subData.id);

      return {
        status: 200,
        body: {
          mode: 'subscription',
          subscriptionId: subData.id,
          planId: razorpayPlanId699,
          stoqoPlanId: STOQO_PRO_MONTHLY_PLAN.planId,
          keyId: razorpayKey,
          amount: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
          priceInInr: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          totalCount: RAZORPAY_TOTAL_MONTHLY_CYCLES,
          startAt: desiredStartAtSec ? new Date(desiredStartAtSec * 1000).toISOString() : null,
          isDeferredTrialStart,
          reusedExisting: false,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          description: 'STOQO Professional Monthly Subscription (₹699 / month)',
        },
      };
    })();

    inFlightSubscriptionCreates.set(restaurantId, createPromise);
    try {
      const result = await createPromise;
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      return res.status(500).json({
        error: 'RAZORPAY_NETWORK_ERROR',
        message: err?.message || 'Network error while creating Razorpay recurring subscription.',
      });
    } finally {
      inFlightSubscriptionCreates.delete(restaurantId);
    }
  };

  subscriptionRouter.post('/create-subscription', handleCreateRecurringSubscription);
  subscriptionRouter.post('/create-order', handleCreateRecurringSubscription);

  /**
   * POST /api/subscription/verify-payment
   * Verifies:
   * 1. Authenticated restaurant OWNER
   * 2. Constant-time HMAC-SHA256 signature using server-side RAZORPAY_KEY_SECRET
   * 3. Live Razorpay Subscriptions API ownership & plan verification (notes.restaurantId & RAZORPAY_PLAN_ID_MONTHLY_699)
   * 4. Live Razorpay Payments API capture/amount verification (69900 paise INR for immediate activation)
   * 5. Idempotency & cross-tenant payment/subscription ID replay protection
   */
  subscriptionRouter.post('/verify-payment', async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    const configuredPlanId = (process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || '').trim() || null;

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
      (!razorpay_subscription_id && !razorpay_order_id)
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

    // Cross-tenant subscription ID anti-replay check
    if (razorpay_subscription_id) {
      const boundTenant = processedSubscriptions.get(razorpay_subscription_id);
      if (boundTenant && boundTenant !== restaurantId) {
        return res.status(409).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Subscription ID has already been claimed by another restaurant account.',
        });
      }
    }

    // Cross-tenant payment ID replay or idempotent repeat activation check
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
        unlocked: true,
        status: 'ACTIVE',
        autoPayAuthorized: true,
        razorpaySubscriptionStatus: 'active',
        paymentId: existingProcessed.paymentId,
        orderId: existingProcessed.orderId,
        subscriptionId: existingProcessed.subscriptionId,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        razorpayPlanId: configuredPlanId,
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
        unlocked: true,
        status: 'ACTIVE',
        autoPayAuthorized: true,
        razorpaySubscriptionStatus: persistedSub?.razorpaySubscriptionStatus || 'active',
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id || persistedSub?.razorpayOrderId || null,
        subscriptionId: razorpay_subscription_id || persistedSub?.razorpaySubscriptionId || null,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        razorpayPlanId: persistedSub?.razorpayPlanId || configuredPlanId,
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
          error: 'Invalid payment signature. Subscription was not activated.',
        });
      }

      const authHeader = getRazorpayAuthHeader(razorpayKey, razorpaySecret);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Live Razorpay Subscription verification (tenant ownership + plan validation)
      let subDetails: any = null;
      if (razorpay_subscription_id) {
        const subRes = await fetchFn(
          `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(razorpay_subscription_id)}`,
          { method: 'GET', headers: { Authorization: authHeader } }
        );
        if (!subRes.ok) {
          return res.status(400).json({
            verified: false,
            status: 'PAYMENT_FAILED',
            error:
              'Could not verify recurring subscription details with Razorpay. Subscription was not activated.',
          });
        }
        subDetails = await subRes.json();

        if (subDetails?.notes?.restaurantId !== restaurantId) {
          return res.status(403).json({
            verified: false,
            status: 'PAYMENT_FAILED',
            error: 'Razorpay subscription does not belong to this restaurant tenant.',
          });
        }

        if (configuredPlanId && subDetails.plan_id !== configuredPlanId) {
          return res.status(400).json({
            verified: false,
            status: 'PAYMENT_FAILED',
            error: 'Razorpay subscription plan_id does not match STOQO ₹699/month plan.',
          });
        }
      }

      // 2. Live Razorpay Payment verification (fail closed if unreachable or failed)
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
      const rzpSubStatus = String(subDetails?.status || '').toLowerCase();
      const startAtMs =
        typeof subDetails?.start_at === 'number' && subDetails.start_at > 0
          ? subDetails.start_at * 1000
          : null;
      const isDeferredTrialAuth = Boolean(
        razorpay_subscription_id &&
          rzpSubStatus === 'authenticated' &&
          startAtMs !== null &&
          startAtMs > nowMs &&
          tenantResult.data.entitlement.isTrialActive
      );

      if (paymentDetails.status !== 'captured' && paymentDetails.status !== 'authorized') {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: `Payment is not completed (Razorpay status: ${paymentDetails.status || 'unknown'}). Subscription was not activated.`,
        });
      }

      // Case A: Deferred recurring mandate authorized during active 14-day free trial
      // Keeps 14-day trial window untouched; Razorpay auto-charges ₹699 when trial expires
      if (isDeferredTrialAuth && startAtMs !== null) {
        processedSubscriptions.set(razorpay_subscription_id, restaurantId);
        pendingCreatedSubscriptions.delete(restaurantId);

        const nextChargeAt = new Date(startAtMs).toISOString();
        return res.json({
          verified: true,
          duplicate: false,
          unlocked: true,
          isDeferredTrialStart: true,
          status: 'TRIAL',
          autoPayAuthorized: true,
          razorpaySubscriptionStatus: 'authenticated',
          paymentId: razorpay_payment_id,
          orderId: razorpay_order_id || null,
          subscriptionId: razorpay_subscription_id,
          planId: STOQO_PRO_MONTHLY_PLAN.planId,
          razorpayPlanId: subDetails?.plan_id || configuredPlanId,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          billingCycle: 'MONTHLY',
          nextChargeAt,
          currentPeriodStart: tenantResult.data.entitlement.trialStartDate || nowIso,
          currentPeriodEnd: tenantResult.data.entitlement.trialEndDate || nextChargeAt,
          verifiedAt: nowIso,
        });
      }

      // Case B: Immediate activation — strictly verify exact ₹699 (69900 paise) INR payment
      if (
        paymentDetails.amount !== STOQO_PRO_MONTHLY_PLAN.amountInPaise ||
        paymentDetails.currency !== STOQO_PRO_MONTHLY_PLAN.currency
      ) {
        // If Razorpay subscription is authenticated on an expired account with a ₹0/₹5 mandate auth
        // before the ₹699 first charge captures, return PENDING (never unlock prematurely!)
        if (
          razorpay_subscription_id &&
          (rzpSubStatus === 'authenticated' || rzpSubStatus === 'pending')
        ) {
          processedSubscriptions.set(razorpay_subscription_id, restaurantId);
          pendingCreatedSubscriptions.delete(restaurantId);
          return res.json({
            verified: true,
            duplicate: false,
            unlocked: false,
            status: 'PENDING',
            autoPayAuthorized: rzpSubStatus === 'authenticated',
            razorpaySubscriptionStatus: rzpSubStatus,
            paymentId: razorpay_payment_id,
            subscriptionId: razorpay_subscription_id,
            planId: STOQO_PRO_MONTHLY_PLAN.planId,
            razorpayPlanId: subDetails?.plan_id || configuredPlanId,
            planName: STOQO_PRO_MONTHLY_PLAN.planName,
            amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
            amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
            currency: STOQO_PRO_MONTHLY_PLAN.currency,
            billingCycle: 'MONTHLY',
            verifiedAt: nowIso,
            message:
              'Auto-pay mandate authorized. Waiting for Razorpay to confirm the ₹699 charge before unlocking access.',
          });
        }

        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: `Payment amount mismatch. Expected ${STOQO_PRO_MONTHLY_PLAN.amountInPaise} paise (${STOQO_PRO_MONTHLY_PLAN.currency}), received ${paymentDetails.amount} (${paymentDetails.currency}).`,
        });
      }

      if (razorpay_order_id && paymentDetails.order_id && paymentDetails.order_id !== razorpay_order_id) {
        return res.status(400).json({
          verified: false,
          status: 'PAYMENT_FAILED',
          error: 'Razorpay payment order_id does not match the verified checkout order.',
        });
      }

      const periodStartIso =
        typeof subDetails?.current_start === 'number' && subDetails.current_start > 0
          ? new Date(subDetails.current_start * 1000).toISOString()
          : nowIso;
      const periodEndIso = resolveMonthlyPeriodEndIso(
        nowMs,
        subDetails?.current_end,
        persistedSub?.currentPeriodEnd
      );
      const paymentHistoryEntry: SubscriptionPaymentHistoryEntry = {
        paymentId: razorpay_payment_id,
        subscriptionId: razorpay_subscription_id || null,
        orderId: razorpay_order_id || paymentDetails.order_id || null,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        status: paymentDetails.status === 'authorized' ? 'AUTHORIZED' : 'CAPTURED',
        eventType: 'checkout.verified',
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
        recordedAt: nowIso,
      };

      const activationRecord: ProcessedPaymentRecord = {
        restaurantId,
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id || paymentDetails.order_id || null,
        subscriptionId: razorpay_subscription_id || null,
        currentPeriodStart: periodStartIso,
        currentPeriodEnd: periodEndIso,
        verifiedAt: nowIso,
      };
      processedPayments.set(razorpay_payment_id, activationRecord);
      if (razorpay_subscription_id) {
        processedSubscriptions.set(razorpay_subscription_id, restaurantId);
        pendingCreatedSubscriptions.delete(restaurantId);
      }

      return res.json({
        verified: true,
        duplicate: false,
        unlocked: true,
        status: 'ACTIVE',
        autoPayAuthorized: Boolean(razorpay_subscription_id),
        razorpaySubscriptionStatus: rzpSubStatus || 'active',
        paymentId: razorpay_payment_id,
        orderId: activationRecord.orderId,
        subscriptionId: razorpay_subscription_id || null,
        planId: STOQO_PRO_MONTHLY_PLAN.planId,
        razorpayPlanId: subDetails?.plan_id || configuredPlanId,
        planName: STOQO_PRO_MONTHLY_PLAN.planName,
        amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
        amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        currency: STOQO_PRO_MONTHLY_PLAN.currency,
        billingCycle: 'MONTHLY',
        validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
        gracePeriodDays: getConfiguredGracePeriodDays(),
        paidCount: Number(subDetails?.paid_count || 1),
        nextChargeAt: periodEndIso,
        currentPeriodStart: activationRecord.currentPeriodStart,
        currentPeriodEnd: activationRecord.currentPeriodEnd,
        paymentHistoryEntry,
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
   * POST /api/subscription/cancel
   * Cancels the tenant's active/authenticated Razorpay recurring subscription at cycle end
   * (or immediately if still in trial before first charge) via Razorpay Subscriptions API.
   * Requires authenticated restaurant OWNER and verifies tenant ownership on Razorpay.
   */
  subscriptionRouter.post('/cancel', async (req: Request, res: Response) => {
    const authUser = await extractAuthenticatedUser(req, res);
    if (!authUser) return;

    const { restaurantId } = req.body || {};
    if (!isValidTenantId(restaurantId)) {
      return res.status(400).json({
        cancelled: false,
        error: 'MISSING_RESTAURANT_ID',
        message: 'A valid restaurantId is required to cancel a subscription.',
      });
    }

    const tenantResult = await loadTenantEntitlementFn(restaurantId, authUser);
    if ('error' in tenantResult) {
      return res.status(tenantResult.status).json({
        cancelled: false,
        error: 'TENANT_ACCESS_DENIED',
        message: tenantResult.error,
      });
    }

    if (!tenantResult.data.isOwner) {
      return res.status(403).json({
        cancelled: false,
        error: 'OWNER_REQUIRED',
        message: 'Only the restaurant Owner can cancel a subscription.',
      });
    }

    const existingSub = tenantResult.data.subscription;
    const subId = existingSub?.razorpaySubscriptionId || null;

    if (!subId) {
      // Legacy non-recurring subscription without a Razorpay subscription ID: mark cancel at period end cleanly
      return res.json({
        cancelled: true,
        cancelAtPeriodEnd: true,
        status: tenantResult.data.entitlement.isTrialActive ? 'TRIAL' : 'CANCELLED',
        autoPayAuthorized: false,
        razorpaySubscriptionStatus: 'cancelled',
        currentPeriodEnd: existingSub?.currentPeriodEnd || tenantResult.data.entitlement.effectiveExpiryDate,
      });
    }

    const razorpayKey = process.env.RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!razorpayKey || !razorpaySecret) {
      return res.status(503).json({
        cancelled: false,
        error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message: 'Razorpay credentials are not configured on the server.',
      });
    }

    const authHeader = getRazorpayAuthHeader(razorpayKey, razorpaySecret);
    try {
      // Verify subscription belongs to this tenant before cancelling
      const getRes = await fetchFn(
        `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subId)}`,
        { method: 'GET', headers: { Authorization: authHeader } }
      );
      if (!getRes.ok) {
        return res.status(502).json({
          cancelled: false,
          error: 'RAZORPAY_LOOKUP_FAILED',
          message: 'Unable to verify subscription details with Razorpay.',
        });
      }
      const rzpSub: any = await getRes.json();
      if (rzpSub?.notes?.restaurantId !== restaurantId) {
        return res.status(403).json({
          cancelled: false,
          error: 'TENANT_MISMATCH',
          message: 'Subscription does not belong to this restaurant tenant.',
        });
      }

      const rzpStatus = String(rzpSub.status || '').toLowerCase();
      if (rzpStatus !== 'cancelled' && rzpStatus !== 'completed') {
        // If authenticated during trial (before first charge), cancel immediately so they aren't charged when trial ends;
        // if already active & paid, cancel at end of paid cycle so they keep what they paid for!
        const cancelAtCycleEnd = rzpStatus === 'active' ? 1 : 0;
        const cancelRes = await fetchFn(
          `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subId)}/cancel`,
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ cancel_at_cycle_end: cancelAtCycleEnd }),
          }
        );

        const cancelData: any = await cancelRes.json().catch(() => ({}));
        if (!cancelRes.ok) {
          return res.status(cancelRes.status || 502).json({
            cancelled: false,
            error: 'RAZORPAY_CANCEL_FAILED',
            message:
              cancelData?.error?.description || 'Razorpay rejected subscription cancellation.',
          });
        }
      }

      const isTrialOnly = tenantResult.data.entitlement.isTrialActive && !tenantResult.data.entitlement.isPaidActive;
      return res.json({
        cancelled: true,
        cancelAtPeriodEnd: true,
        subscriptionId: subId,
        status: isTrialOnly ? 'TRIAL' : 'CANCELLED',
        autoPayAuthorized: false,
        razorpaySubscriptionStatus: 'cancelled',
        currentPeriodEnd:
          typeof rzpSub.current_end === 'number' && rzpSub.current_end > 0
            ? new Date(rzpSub.current_end * 1000).toISOString()
            : existingSub?.currentPeriodEnd || tenantResult.data.entitlement.effectiveExpiryDate,
      });
    } catch (err: any) {
      return res.status(500).json({
        cancelled: false,
        error: 'RAZORPAY_CANCEL_ERROR',
        message: err?.message || 'Failed to cancel recurring subscription with Razorpay.',
      });
    }
  });

  /**
   * POST /api/subscription/webhook
   * Verifies Razorpay webhook X-Razorpay-Signature (HMAC-SHA256) using RAZORPAY_WEBHOOK_SECRET
   * over the exact raw request body, validates ₹699 (69900 paise INR) & RAZORPAY_PLAN_ID_MONTHLY_699,
   * enforces duplicate event & payment/subscription replay protection, and handles all required
   * Razorpay subscription & payment lifecycle events idempotently.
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

    const configuredPlanId = (process.env.RAZORPAY_PLAN_ID_MONTHLY_699 || '').trim() || null;
    const paymentEntity = req.body?.payload?.payment?.entity || null;
    const subscriptionEntity = req.body?.payload?.subscription?.entity || null;
    const orderEntity = req.body?.payload?.order?.entity || null;

    // Validate plan_id if subscription entity is present and RAZORPAY_PLAN_ID_MONTHLY_699 is configured
    if (
      configuredPlanId &&
      subscriptionEntity?.plan_id &&
      subscriptionEntity.plan_id !== configuredPlanId
    ) {
      return res.status(400).json({
        received: false,
        error: `Webhook subscription plan_id (${subscriptionEntity.plan_id}) does not match configured RAZORPAY_PLAN_ID_MONTHLY_699.`,
      });
    }

    const rawRestaurantId =
      subscriptionEntity?.notes?.restaurantId ||
      paymentEntity?.notes?.restaurantId ||
      orderEntity?.notes?.restaurantId ||
      null;
    const restaurantId = isValidTenantId(rawRestaurantId) ? rawRestaurantId : null;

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

    // Cross-tenant subscription ID anti-replay protection
    if (subscriptionId && restaurantId) {
      const boundTenant = processedSubscriptions.get(subscriptionId);
      if (boundTenant && boundTenant !== restaurantId) {
        return res.status(409).json({
          received: false,
          error: 'Subscription ID has already been bound to a different restaurant account.',
        });
      }
    }

    const headerEventId = String(req.headers['x-razorpay-event-id'] || '').trim();
    const fallbackEntityParts = [
      paymentId || '',
      subscriptionId || '',
      orderId || '',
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
    const nextChargeAtIso =
      typeof subscriptionEntity?.charge_at === 'number' && subscriptionEntity.charge_at > 0
        ? new Date(subscriptionEntity.charge_at * 1000).toISOString()
        : typeof subscriptionEntity?.start_at === 'number' && subscriptionEntity.start_at > 0
        ? new Date(subscriptionEntity.start_at * 1000).toISOString()
        : null;

    // 1. subscription.authenticated (recurring mandate authorized — NEVER unlocks expired account without ₹699 capture)
    if (eventType === 'subscription.authenticated') {
      let subscriptionUpdated = false;
      if (restaurantId && subscriptionId) {
        processedSubscriptions.set(subscriptionId, restaurantId);
        const startAtFuture =
          typeof subscriptionEntity?.start_at === 'number' &&
          subscriptionEntity.start_at * 1000 > nowMs;

        verifiedWebhookUpdates.set(restaurantId, {
          restaurantId,
          eventId: eventId || `${eventType}:${nowMs}`,
          eventType,
          status: startAtFuture ? 'TRIAL' : 'PENDING',
          planId: STOQO_PRO_MONTHLY_PLAN.planId,
          planName: STOQO_PRO_MONTHLY_PLAN.planName,
          amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
          amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
          currency: STOQO_PRO_MONTHLY_PLAN.currency,
          billingCycle: 'MONTHLY',
          razorpayPlanId: subscriptionEntity?.plan_id || configuredPlanId,
          razorpaySubscriptionId: subscriptionId,
          razorpaySubscriptionStatus: 'authenticated',
          autoPayAuthorized: true,
          nextChargeAt: nextChargeAtIso,
          cancelAtPeriodEnd: false,
          lastError: null,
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
        subscriptionId,
        subscriptionStatus: subscriptionUpdated
          ? verifiedWebhookUpdates.get(restaurantId!)?.status || null
          : null,
        subscriptionUpdated,
      });
    }

    // 2. Successful Payment, Subscription Activation, Renewal, or Resume Events
    if (
      eventType === 'payment.captured' ||
      eventType === 'subscription.charged' ||
      eventType === 'subscription.activated' ||
      eventType === 'subscription.resumed'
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
      } else if (paymentEntity) {
        // If paymentEntity is included on subscription.activated/resumed, verify ₹699 INR
        if (
          paymentEntity.amount !== STOQO_PRO_MONTHLY_PLAN.amountInPaise ||
          paymentEntity.currency !== STOQO_PRO_MONTHLY_PLAN.currency
        ) {
          return res.status(400).json({
            received: false,
            error: `Webhook payment amount/currency mismatch (expected ${STOQO_PRO_MONTHLY_PLAN.amountInPaise} paise ${STOQO_PRO_MONTHLY_PLAN.currency}).`,
          });
        }
      }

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

      const priorUpdate = restaurantId ? verifiedWebhookUpdates.get(restaurantId) : null;
      const periodStartIso =
        typeof subscriptionEntity?.current_start === 'number' && subscriptionEntity.current_start > 0
          ? new Date(subscriptionEntity.current_start * 1000).toISOString()
          : nowIso;
      const periodEndIso = resolveMonthlyPeriodEndIso(
        nowMs,
        subscriptionEntity?.current_end,
        priorUpdate?.currentPeriodEnd
      );
      const paymentHistoryEntry: SubscriptionPaymentHistoryEntry | null = paymentId
        ? {
            paymentId,
            subscriptionId,
            orderId,
            amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
            amountInPaise: STOQO_PRO_MONTHLY_PLAN.amountInPaise,
            currency: STOQO_PRO_MONTHLY_PLAN.currency,
            status: paymentEntity?.status === 'authorized' ? 'AUTHORIZED' : 'CAPTURED',
            eventType,
            periodStart: periodStartIso,
            periodEnd: periodEndIso,
            recordedAt: nowIso,
          }
        : null;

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

        const hasVerifiedPaidSubscriptionCycle = Boolean(
          subscriptionId &&
            subscriptionEntity?.status === 'active' &&
            Number(subscriptionEntity?.paid_count || 0) >= 1 &&
            (!configuredPlanId || subscriptionEntity?.plan_id === configuredPlanId)
        );

        const canActivate =
          (eventType === 'payment.captured' && hasVerified699Payment) ||
          (eventType === 'subscription.charged' && hasVerified699Payment) ||
          (eventType === 'subscription.activated' &&
            (hasVerified699Payment || hasVerifiedPaidSubscriptionCycle)) ||
          (eventType === 'subscription.resumed' && hasVerifiedPaidSubscriptionCycle);

        if (canActivate) {
          if (paymentId) {
            processedPayments.set(paymentId, {
              restaurantId,
              paymentId,
              orderId,
              subscriptionId,
              currentPeriodStart: periodStartIso,
              currentPeriodEnd: periodEndIso,
              verifiedAt: nowIso,
            });
          }
          if (subscriptionId) {
            processedSubscriptions.set(subscriptionId, restaurantId);
          }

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
            validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
            gracePeriodDays: getConfiguredGracePeriodDays(),
            gracePeriodEndsAt: null,
            renewalFailedAt: null,
            paymentHistoryEntry,
            razorpayPlanId: subscriptionEntity?.plan_id || configuredPlanId,
            razorpayPaymentId: paymentId,
            razorpayOrderId: orderId,
            razorpaySubscriptionId: subscriptionId,
            razorpaySubscriptionStatus: 'active',
            autoPayAuthorized: Boolean(subscriptionId),
            nextChargeAt: nextChargeAtIso || periodEndIso,
            paidCount:
              typeof subscriptionEntity?.paid_count === 'number'
                ? subscriptionEntity.paid_count
                : undefined,
            currentPeriodStart: periodStartIso,
            currentPeriodEnd: periodEndIso,
            cancelAtPeriodEnd: false,
            lastVerifiedPaymentAt: nowIso,
            lastError: null,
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
        validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
        currentPeriodEnd: subscriptionUpdated ? periodEndIso : null,
        verifiedAmountInPaise: paymentEntity?.amount ?? STOQO_PRO_MONTHLY_PLAN.amountInPaise,
        subscriptionStatus: subscriptionUpdated ? 'ACTIVE' : null,
        subscriptionUpdated,
      });
    }

    // 3. Payment Failure, Pending Retry, Halted, or Paused Events (NEVER unlock access)
    if (
      eventType === 'payment.failed' ||
      eventType === 'subscription.pending' ||
      eventType === 'subscription.halted' ||
      eventType === 'subscription.paused'
    ) {
      const nextStatus: VerifiedWebhookSubscriptionUpdate['status'] =
        eventType === 'subscription.halted'
          ? 'HALTED'
          : eventType === 'subscription.paused'
          ? 'PAUSED'
          : eventType === 'subscription.pending'
          ? 'PENDING'
          : 'PAYMENT_FAILED';

      const failureReason =
        paymentEntity?.error_description ||
        paymentEntity?.error_reason ||
        (eventType === 'subscription.halted'
          ? 'Recurring billing halted after unsuccessful payment retries.'
          : eventType === 'subscription.paused'
          ? 'Recurring subscription has been paused.'
          : eventType === 'subscription.pending'
          ? 'Recurring charge is pending bank retry.'
          : `Razorpay event: ${eventType}`);

      const graceDays = getConfiguredGracePeriodDays();
      const priorOverlay = restaurantId ? verifiedWebhookUpdates.get(restaurantId) : undefined;
      const priorOverlayPaidEndMs = priorOverlay?.currentPeriodEnd
        ? Date.parse(priorOverlay.currentPeriodEnd)
        : 0;
      const priorOverlayHasPaidCycle = Boolean(
        priorOverlay?.razorpayPaymentId ||
          priorOverlay?.lastVerifiedPaymentAt ||
          (typeof priorOverlay?.paidCount === 'number' && priorOverlay.paidCount >= 1) ||
          (Number.isFinite(priorOverlayPaidEndMs) && priorOverlayPaidEndMs > 0)
      );
      const subEntityEndMs =
        subscriptionEntity && typeof subscriptionEntity.current_end === 'number' && subscriptionEntity.current_end > 0
          ? subscriptionEntity.current_end * 1000
          : 0;
      const hasPriorPaidCycle = Boolean(
        (subscriptionEntity && Number(subscriptionEntity.paid_count || 0) >= 1) ||
          subEntityEndMs > 0 ||
          priorOverlayHasPaidCycle
      );
      const graceBaseMs = Math.max(nowMs, subEntityEndMs, Number.isFinite(priorOverlayPaidEndMs) ? priorOverlayPaidEndMs : 0);
      const gracePeriodEndsAt =
        hasPriorPaidCycle &&
        graceDays > 0 &&
        (nextStatus === 'PAYMENT_FAILED' || nextStatus === 'PENDING')
          ? new Date(graceBaseMs + graceDays * MS_PER_DAY).toISOString()
          : null;
      const failedHistoryEntry: SubscriptionPaymentHistoryEntry | null =
        paymentId && nextStatus === 'PAYMENT_FAILED'
          ? {
              paymentId,
              subscriptionId,
              orderId,
              amount: STOQO_PRO_MONTHLY_PLAN.priceInInr,
              amountInPaise: Number(paymentEntity?.amount) || STOQO_PRO_MONTHLY_PLAN.amountInPaise,
              currency: String(paymentEntity?.currency || STOQO_PRO_MONTHLY_PLAN.currency),
              status: 'FAILED',
              eventType,
              recordedAt: nowIso,
              failureReason: String(failureReason).slice(0, 240),
            }
          : null;

      let subscriptionUpdated = false;
      if (restaurantId) {
        if (subscriptionId) {
          processedSubscriptions.set(subscriptionId, restaurantId);
        }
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
          validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
          gracePeriodDays: graceDays,
          gracePeriodEndsAt,
          renewalFailedAt: nowIso,
          paymentHistoryEntry: failedHistoryEntry,
          razorpayPlanId: subscriptionEntity?.plan_id || configuredPlanId,
          razorpaySubscriptionId: subscriptionId,
          razorpaySubscriptionStatus:
            eventType === 'subscription.halted'
              ? 'halted'
              : eventType === 'subscription.paused'
              ? 'paused'
              : eventType === 'subscription.pending'
              ? 'pending'
              : subscriptionEntity?.status || null,
          autoPayAuthorized: eventType === 'subscription.pending',
          nextChargeAt: nextChargeAtIso,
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
        subscriptionId,
        gracePeriodDays: graceDays,
        gracePeriodEndsAt,
        subscriptionStatus: subscriptionUpdated ? nextStatus : null,
        subscriptionUpdated,
      });
    }

    // 4. Subscription Cancelled / Completed Events
    if (eventType === 'subscription.cancelled' || eventType === 'subscription.completed') {
      const periodEndIso =
        typeof subscriptionEntity?.current_end === 'number' && subscriptionEntity.current_end > 0
          ? new Date(subscriptionEntity.current_end * 1000).toISOString()
          : undefined;
      const isStillInPaidPeriod = Boolean(periodEndIso && Date.parse(periodEndIso) > nowMs);
      const nextStatus: 'CANCELLED' | 'EXPIRED' = isStillInPaidPeriod ? 'CANCELLED' : 'EXPIRED';

      let subscriptionUpdated = false;
      if (restaurantId) {
        if (subscriptionId) {
          processedSubscriptions.set(subscriptionId, restaurantId);
        }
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
          razorpayPlanId: subscriptionEntity?.plan_id || configuredPlanId,
          razorpaySubscriptionId: subscriptionId,
          razorpaySubscriptionStatus:
            eventType === 'subscription.completed' ? 'completed' : 'cancelled',
          autoPayAuthorized: false,
          nextChargeAt: null,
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
        subscriptionId,
        subscriptionStatus: subscriptionUpdated ? nextStatus : null,
        subscriptionUpdated,
      });
    }

    // 5. Benign / Unhandled Razorpay events acknowledged after signature verification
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
    requireTenantPermission,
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
  overrideUrl?: string,
  maxBodyBytes: number = 1024 * 1024
): Promise<void> {
  const reqAny = req as any;
  const method = (req.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD' && !reqAny.rawBody) {
    if (req.readable && !req.readableEnded) {
      const MAX_RAW_BODY_BYTES = Math.max(1024 * 1024, Number(maxBodyBytes) || 1024 * 1024);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufChunk.length;
        if (totalBytes > MAX_RAW_BODY_BYTES) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              ok: false,
              received: false,
              code: 'FILE_TOO_LARGE',
              error: 'Request payload too large. Maximum supported invoice upload is 20 MB.',
            })
          );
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
