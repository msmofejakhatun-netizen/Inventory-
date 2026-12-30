import type { Restaurant, Subscription, SubscriptionStatus } from '../types';

/**
 * STOQO Authoritative Subscription & 14-Day Free Trial Constants
 * Shared between frontend and backend to prevent drift or inconsistent pricing.
 */
export const STOQO_MONTHLY_PRICE_INR = 699;
export const STOQO_MONTHLY_AMOUNT_PAISE = 69900;
export const STOQO_MONTHLY_CURRENCY = 'INR';
export const STOQO_MONTHLY_PLAN_ID = 'stoqo_professional_monthly_699';
export const STOQO_MONTHLY_PLAN_NAME = 'STOQO PROFESSIONAL';
export const STOQO_FREE_TRIAL_DAYS = 14;
export const STOQO_SUBSCRIPTION_VALIDITY_DAYS = 30;
export const DEFAULT_SUBSCRIPTION_GRACE_PERIOD_DAYS = 3;
export const MAX_SUBSCRIPTION_GRACE_PERIOD_DAYS = 14;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const STOQO_FREE_TRIAL_MS = STOQO_FREE_TRIAL_DAYS * MS_PER_DAY;
export const STOQO_SUBSCRIPTION_VALIDITY_MS = STOQO_SUBSCRIPTION_VALIDITY_DAYS * MS_PER_DAY;
export const STOQO_DISPLAY_TIMEZONE = 'Asia/Kolkata';

export function resolveGracePeriodDays(raw?: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_SUBSCRIPTION_GRACE_PERIOD_DAYS;
  return Math.max(0, Math.min(MAX_SUBSCRIPTION_GRACE_PERIOD_DAYS, Math.floor(num)));
}

export type LifecycleStatus =
  | 'TRIAL'
  | 'ACTIVE'
  | 'PENDING'
  | 'PAYMENT_FAILED'
  | 'HALTED'
  | 'PAUSED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface CanonicalTrialWindow {
  trialStartIso: string | null;
  trialStartMs: number | null;
  canonicalTrialEndIso: string | null;
  canonicalTrialEndMs: number | null;
  effectiveTrialEndIso: string | null;
  effectiveTrialEndMs: number | null;
  storedTrialEndIso: string | null;
  needsAuditCorrection: boolean;
  needsManualReview: boolean;
  auditFlagReason: string | null;
}

export interface SubscriptionEntitlement {
  status: LifecycleStatus;
  rawStatus: SubscriptionStatus | string;
  isEntitled: boolean;
  isPaidActive: boolean;
  isTrialActive: boolean;
  isTrialExpired: boolean;
  isInGracePeriod: boolean;
  gracePeriodDays: number;
  gracePeriodEndsAt: string | null;
  graceDaysRemaining: number;
  trialStartDate: string | null;
  trialEndDate: string | null;
  activePeriodEndDate: string | null;
  effectiveExpiryDate: string | null;
  remainingDays: number;
  remainingMs: number;
  countdownLabel: string;
  shortBadgeLabel: string;
  formattedExpiryIst: string;
  formattedExpiryDateTimeIst: string;
  formattedTrialStartIst: string;
  needsAuditCorrection: boolean;
  needsManualReview: boolean;
  auditFlagReason: string | null;
  autoPayAuthorized: boolean;
  razorpaySubscriptionStatus: string | null;
  nextChargeAt: string | null;
  paymentSource: 'RAZORPAY' | 'MANUAL' | 'TRIAL' | null;
  activationSource: 'RAZORPAY' | 'MANUAL_ADMIN' | 'SYSTEM' | null;
  authoritativeNowIso: string;
}

export interface TenantAuditRecordInput {
  restaurantId: string;
  restaurantName?: string;
  restaurantCreatedAt?: string | null;
  subscription?: Partial<Subscription> | null;
  legacySubscription?: Record<string, any> | null;
}

export interface TenantAuditResult {
  restaurantId: string;
  restaurantName: string;
  category:
    | 'ACTIVE_PAID_PRESERVED'
    | 'TRIAL_VALID_UNCHANGED'
    | 'TRIAL_CORRECTED_TO_14_DAYS'
    | 'TRIAL_EXPIRED_LOCKED'
    | 'NEEDS_MANUAL_REVIEW';
  originalTrialStart: string | null;
  previousTrialEnd: string | null;
  correctedTrialEnd: string | null;
  isEntitled: boolean;
  remainingDays: number;
  reason: string;
}

export function parseValidTimestampMs(value?: string | number | Date | null): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) && t > 0 ? t : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Formats a timestamp/ISO string in India Standard Time (Asia/Kolkata) for consistent user display.
 */
export function formatDateInIST(value?: string | number | Date | null): string {
  const ms = parseValidTimestampMs(value);
  if (ms === null) return 'N/A';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: STOQO_DISPLAY_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function formatDateTimeInIST(value?: string | number | Date | null): string {
  const ms = parseValidTimestampMs(value);
  if (ms === null) return 'N/A';
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: STOQO_DISPLAY_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(ms));
    return `${formatted} IST`;
  } catch {
    return `${new Date(ms).toISOString()} UTC`;
  }
}

/**
 * Computes the exact 14-day trial window for a new restaurant signup.
 */
export function buildInitialTrialWindow(startMs: number = Date.now()): {
  startIso: string;
  trialEndIso: string;
} {
  const startIso = new Date(startMs).toISOString();
  const trialEndIso = new Date(startMs + STOQO_FREE_TRIAL_MS).toISOString();
  return { startIso, trialEndIso };
}

/**
 * Adds exact calendar months to a timestamp (in UTC, with safe end-of-month clamping:
 * e.g., Jan 31 + 1 month -> Feb 28/29 instead of overflowing into March).
 */
export function addCalendarMonths(baseMs: number, durationMonths: number): number {
  const safeMonths = Math.max(1, Math.min(24, Math.floor(durationMonths)));
  const start = new Date(baseMs);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const day = start.getUTCDate();
  const hours = start.getUTCHours();
  const minutes = start.getUTCMinutes();
  const seconds = start.getUTCSeconds();
  const ms = start.getUTCMilliseconds();

  const targetMonthIndex = month + safeMonths;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return Date.UTC(targetYear, normalizedMonth, clampedDay, hours, minutes, seconds, ms);
}

/**
 * Resolves the authoritative 14-day trial window for an account without EVER:
 * - Resetting trial start dates on login/refresh
 * - Extending an already-expired trial
 * - Granting a fresh 14-day trial to existing or ambiguous accounts
 */
export function computeCanonicalTrialWindow(
  restaurant?: Pick<Restaurant, 'createdAt'> & { subscription?: Record<string, any> } | null,
  sub?: Partial<Subscription> | null
): CanonicalTrialWindow {
  const legacySub = (restaurant as any)?.subscription;

  // Collect all legitimate candidate start timestamps and pick the EARLIEST valid one
  // so no mutation can push the trial start forward.
  const startCandidatesMs = [
    parseValidTimestampMs(sub?.trialStartDate),
    parseValidTimestampMs(sub?.startDate),
    parseValidTimestampMs(sub?.createdAt),
    parseValidTimestampMs(restaurant?.createdAt),
    parseValidTimestampMs(legacySub?.trialStartDate),
    parseValidTimestampMs(legacySub?.startDate),
  ].filter((t): t is number => t !== null);

  const trialStartMs = startCandidatesMs.length > 0 ? Math.min(...startCandidatesMs) : null;
  const trialStartIso = trialStartMs !== null ? new Date(trialStartMs).toISOString() : null;

  const storedTrialEndMs =
    parseValidTimestampMs(sub?.trialEndDate) ??
    parseValidTimestampMs(legacySub?.trialEndsAt) ??
    parseValidTimestampMs(legacySub?.trialEndDate);
  const storedTrialEndIso = storedTrialEndMs !== null ? new Date(storedTrialEndMs).toISOString() : null;

  if (trialStartMs === null) {
    // Ambiguous record: missing trial start date AND restaurant createdAt.
    // Never invent a fresh 14-day window!
    if (storedTrialEndMs !== null) {
      return {
        trialStartIso: null,
        trialStartMs: null,
        canonicalTrialEndIso: storedTrialEndIso,
        canonicalTrialEndMs: storedTrialEndMs,
        effectiveTrialEndIso: storedTrialEndIso,
        effectiveTrialEndMs: storedTrialEndMs,
        storedTrialEndIso,
        needsAuditCorrection: false,
        needsManualReview: true,
        auditFlagReason: 'MISSING_TRIAL_START_DATE',
      };
    }

    return {
      trialStartIso: null,
      trialStartMs: null,
      canonicalTrialEndIso: null,
      canonicalTrialEndMs: null,
      effectiveTrialEndIso: null,
      effectiveTrialEndMs: null,
      storedTrialEndIso: null,
      needsAuditCorrection: false,
      needsManualReview: true,
      auditFlagReason: 'MISSING_TRIAL_TIMESTAMPS',
    };
  }

  const canonicalTrialEndMs = trialStartMs + STOQO_FREE_TRIAL_MS;
  const canonicalTrialEndIso = new Date(canonicalTrialEndMs).toISOString();

  // Tolerance of 5 minutes for minor timestamp rounding during onboarding batch creation
  const DRIFT_TOLERANCE_MS = 5 * 60 * 1000;

  if (storedTrialEndMs === null) {
    // Missing trialEndDate on an existing account -> derive strictly from original start + 14 days
    return {
      trialStartIso,
      trialStartMs,
      canonicalTrialEndIso,
      canonicalTrialEndMs,
      effectiveTrialEndIso: canonicalTrialEndIso,
      effectiveTrialEndMs: canonicalTrialEndMs,
      storedTrialEndIso: null,
      needsAuditCorrection: true,
      needsManualReview: false,
      auditFlagReason: 'MISSING_TRIAL_END_DERIVED_FROM_START',
    };
  }

  if (storedTrialEndMs > canonicalTrialEndMs + DRIFT_TOLERANCE_MS) {
    // Erroneous trial expiry beyond 14 days (e.g. accidentally set to 30 days) -> clamp back to exact 14 days
    return {
      trialStartIso,
      trialStartMs,
      canonicalTrialEndIso,
      canonicalTrialEndMs,
      effectiveTrialEndIso: canonicalTrialEndIso,
      effectiveTrialEndMs: canonicalTrialEndMs,
      storedTrialEndIso,
      needsAuditCorrection: true,
      needsManualReview: false,
      auditFlagReason: 'TRIAL_EXCEEDED_14_DAYS_CLAMPED',
    };
  }

  // Never extend an existing trial that ended earlier than canonicalTrialEndMs
  const effectiveTrialEndMs = Math.min(storedTrialEndMs, canonicalTrialEndMs);
  const effectiveTrialEndIso = new Date(effectiveTrialEndMs).toISOString();

  return {
    trialStartIso,
    trialStartMs,
    canonicalTrialEndIso,
    canonicalTrialEndMs,
    effectiveTrialEndIso,
    effectiveTrialEndMs,
    storedTrialEndIso,
    needsAuditCorrection: false,
    needsManualReview: false,
    auditFlagReason: null,
  };
}

/**
 * Evaluates full subscription & 14-day trial entitlement against an authoritative clock.
 * - Preserves active paid subscriptions untouched.
 * - Calculates dynamic countdown strictly from stored trial start + 14 days.
 * - Immediately locks access once remainingMs <= 0 (after 14 days without paid activation).
 */
export function evaluateSubscriptionEntitlement(
  restaurant?: (Pick<Restaurant, 'createdAt'> & { subscription?: Record<string, any> }) | null,
  sub?: Partial<Subscription> | null,
  authoritativeNowMs: number = Date.now()
): SubscriptionEntitlement {
  const legacySub = (restaurant as any)?.subscription;
  const rawStatus = (sub?.status || legacySub?.status || 'trialing') as string;
  const normalizedRaw = rawStatus.toUpperCase();
  const nowIso = new Date(authoritativeNowMs).toISOString();

  const trialWindow = computeCanonicalTrialWindow(restaurant, sub);

  const autoPayAuthorized = Boolean(
    sub?.autoPayAuthorized ||
      (sub?.razorpaySubscriptionId &&
        ['authenticated', 'active'].includes(
          String(sub?.razorpaySubscriptionStatus || '').toLowerCase()
        ))
  );
  const razorpaySubscriptionStatus = sub?.razorpaySubscriptionStatus
    ? String(sub.razorpaySubscriptionStatus).toLowerCase()
    : null;
  const nextChargeAt = sub?.nextChargeAt || null;

  const isManualPayment = Boolean(
    sub?.paymentSource === 'MANUAL' ||
      sub?.activationSource === 'MANUAL_ADMIN' ||
      sub?.manualPaymentId ||
      legacySub?.paymentSource === 'MANUAL' ||
      legacySub?.activationSource === 'MANUAL_ADMIN'
  );

  const hasRazorpayEvidence = Boolean(
    sub?.razorpayPaymentId || sub?.razorpaySubscriptionId
  );

  const resolvedPaymentSource: 'RAZORPAY' | 'MANUAL' | 'TRIAL' | null = isManualPayment
    ? 'MANUAL'
    : hasRazorpayEvidence
    ? 'RAZORPAY'
    : normalizedRaw === 'TRIAL' || normalizedRaw === 'TRIALING'
    ? 'TRIAL'
    : null;

  const resolvedActivationSource: 'RAZORPAY' | 'MANUAL_ADMIN' | 'SYSTEM' | null = isManualPayment
    ? 'MANUAL_ADMIN'
    : hasRazorpayEvidence
    ? 'RAZORPAY'
    : 'SYSTEM';

  // 1. Check active paid subscription first (ALWAYS preserve active paid subscriptions)
  const paidPeriodEndMs =
    parseValidTimestampMs(sub?.currentPeriodEnd) ??
    parseValidTimestampMs(legacySub?.currentPeriodEnd);

  const hasPaidActivationEvidence = Boolean(
    sub?.razorpayPaymentId ||
      sub?.lastVerifiedPaymentAt ||
      sub?.razorpaySubscriptionId ||
      isManualPayment ||
      normalizedRaw === 'ACTIVE'
  );

  const isPaidStatus =
    normalizedRaw === 'ACTIVE' ||
    ((normalizedRaw === 'CANCELLED' || normalizedRaw === 'CANCELED') &&
      Boolean(sub?.cancelAtPeriodEnd) &&
      hasPaidActivationEvidence);

  const configuredGraceDays = resolveGracePeriodDays(sub?.gracePeriodDays);

  if (isPaidStatus && paidPeriodEndMs !== null && paidPeriodEndMs > authoritativeNowMs) {
    const remainingMs = Math.max(0, paidPeriodEndMs - authoritativeNowMs);
    const remainingDays = Math.max(1, Math.ceil(remainingMs / MS_PER_DAY));
    const activePeriodEndIso = new Date(paidPeriodEndMs).toISOString();

    return {
      status: normalizedRaw === 'CANCELLED' || normalizedRaw === 'CANCELED' ? 'CANCELLED' : 'ACTIVE',
      rawStatus,
      isEntitled: true,
      isPaidActive: true,
      isTrialActive: false,
      isTrialExpired: false,
      isInGracePeriod: false,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: null,
      graceDaysRemaining: 0,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: trialWindow.effectiveTrialEndIso,
      activePeriodEndDate: activePeriodEndIso,
      effectiveExpiryDate: activePeriodEndIso,
      remainingDays,
      remainingMs,
      countdownLabel:
        normalizedRaw === 'CANCELLED' || normalizedRaw === 'CANCELED'
          ? `Active until ${formatDateInIST(activePeriodEndIso)}`
          : isManualPayment
          ? `Pro Active • Valid until ${formatDateInIST(activePeriodEndIso)}`
          : `Pro Active • Renews ${formatDateInIST(activePeriodEndIso)}`,
      shortBadgeLabel:
        normalizedRaw === 'CANCELLED' || normalizedRaw === 'CANCELED' ? 'Cancelling' : 'Pro Active',
      formattedExpiryIst: formatDateInIST(activePeriodEndIso),
      formattedExpiryDateTimeIst: formatDateTimeInIST(activePeriodEndIso),
      formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
      needsAuditCorrection: false,
      needsManualReview: false,
      auditFlagReason: null,
      autoPayAuthorized: normalizedRaw === 'ACTIVE' && !isManualPayment ? true : false,
      razorpaySubscriptionStatus: isManualPayment ? null : razorpaySubscriptionStatus,
      nextChargeAt: isManualPayment ? null : nextChargeAt || activePeriodEndIso,
      paymentSource: resolvedPaymentSource || 'RAZORPAY',
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // 1b. Bounded grace period ONLY for previously verified paid subscriptions experiencing a renewal failure/pending retry.
  // Never grants grace time to unpaid or expired 14-day free trials.
  const isRenewalIssueStatus =
    normalizedRaw === 'PAYMENT_FAILED' ||
    normalizedRaw === 'PAST_DUE' ||
    normalizedRaw === 'PENDING';
  const hasPriorPaidProof = Boolean(
    sub?.razorpayPaymentId ||
      sub?.lastVerifiedPaymentAt ||
      (typeof sub?.paidCount === 'number' && sub.paidCount >= 1) ||
      isManualPayment
  );
  const rawGraceEndMs = parseValidTimestampMs(sub?.gracePeriodEndsAt);
  const maxAllowedGraceEndMs =
    paidPeriodEndMs !== null
      ? paidPeriodEndMs + MAX_SUBSCRIPTION_GRACE_PERIOD_DAYS * MS_PER_DAY
      : null;
  const effectiveGraceEndMs =
    isRenewalIssueStatus && hasPriorPaidProof && paidPeriodEndMs !== null && rawGraceEndMs !== null && maxAllowedGraceEndMs !== null
      ? Math.min(rawGraceEndMs, maxAllowedGraceEndMs)
      : null;

  if (effectiveGraceEndMs !== null && effectiveGraceEndMs > authoritativeNowMs) {
    const graceRemainingMs = Math.max(0, effectiveGraceEndMs - authoritativeNowMs);
    const graceDaysRemaining = Math.max(1, Math.ceil(graceRemainingMs / MS_PER_DAY));
    const graceEndIso = new Date(effectiveGraceEndMs).toISOString();
    const graceStatus: LifecycleStatus = normalizedRaw === 'PENDING' ? 'PENDING' : 'PAYMENT_FAILED';
    return {
      status: graceStatus,
      rawStatus,
      isEntitled: true,
      isPaidActive: false,
      isTrialActive: false,
      isTrialExpired: false,
      isInGracePeriod: true,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: graceEndIso,
      graceDaysRemaining,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: trialWindow.effectiveTrialEndIso,
      activePeriodEndDate: paidPeriodEndMs !== null ? new Date(paidPeriodEndMs).toISOString() : null,
      effectiveExpiryDate: graceEndIso,
      remainingDays: graceDaysRemaining,
      remainingMs: graceRemainingMs,
      countdownLabel:
        graceStatus === 'PENDING'
          ? `Renewal pending • ${graceDaysRemaining}d grace left`
          : `Payment failed • ${graceDaysRemaining}d grace left`,
      shortBadgeLabel: `Grace ${graceDaysRemaining}d`,
      formattedExpiryIst: formatDateInIST(graceEndIso),
      formattedExpiryDateTimeIst: formatDateTimeInIST(graceEndIso),
      formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
      needsAuditCorrection: false,
      needsManualReview: false,
      auditFlagReason: null,
      autoPayAuthorized,
      razorpaySubscriptionStatus,
      nextChargeAt,
      paymentSource: resolvedPaymentSource || 'RAZORPAY',
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // If paid subscription exists and has already expired
  if (normalizedRaw === 'ACTIVE' && paidPeriodEndMs !== null && paidPeriodEndMs <= authoritativeNowMs) {
    const expiredIso = new Date(paidPeriodEndMs).toISOString();
    return {
      status: 'EXPIRED',
      rawStatus,
      isEntitled: false,
      isPaidActive: false,
      isTrialActive: false,
      isTrialExpired: true,
      isInGracePeriod: false,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: null,
      graceDaysRemaining: 0,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: trialWindow.effectiveTrialEndIso,
      activePeriodEndDate: expiredIso,
      effectiveExpiryDate: expiredIso,
      remainingDays: 0,
      remainingMs: 0,
      countdownLabel: 'Subscription expired',
      shortBadgeLabel: 'Expired',
      formattedExpiryIst: formatDateInIST(expiredIso),
      formattedExpiryDateTimeIst: formatDateTimeInIST(expiredIso),
      formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
      needsAuditCorrection: false,
      needsManualReview: false,
      auditFlagReason: null,
      autoPayAuthorized: false,
      razorpaySubscriptionStatus,
      nextChargeAt,
      paymentSource: resolvedPaymentSource,
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // Explicitly HALTED or PAUSED recurring subscriptions lose paid access (unless still within an unexpired trial? No — halted/paused after payment failure locks access safely without deleting data)
  if (normalizedRaw === 'HALTED' || normalizedRaw === 'PAUSED') {
    const refEndIso =
      (paidPeriodEndMs !== null ? new Date(paidPeriodEndMs).toISOString() : null) ||
      trialWindow.effectiveTrialEndIso;
    const isHalted = normalizedRaw === 'HALTED';
    return {
      status: isHalted ? 'HALTED' : 'PAUSED',
      rawStatus,
      isEntitled: false,
      isPaidActive: false,
      isTrialActive: false,
      isTrialExpired: true,
      isInGracePeriod: false,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: null,
      graceDaysRemaining: 0,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: trialWindow.effectiveTrialEndIso,
      activePeriodEndDate: paidPeriodEndMs !== null ? new Date(paidPeriodEndMs).toISOString() : null,
      effectiveExpiryDate: refEndIso,
      remainingDays: 0,
      remainingMs: 0,
      countdownLabel: isHalted ? 'Subscription halted — payment required' : 'Subscription paused',
      shortBadgeLabel: isHalted ? 'Halted' : 'Paused',
      formattedExpiryIst: formatDateInIST(refEndIso),
      formattedExpiryDateTimeIst: formatDateTimeInIST(refEndIso),
      formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
      needsAuditCorrection: false,
      needsManualReview: false,
      auditFlagReason: null,
      autoPayAuthorized: false,
      razorpaySubscriptionStatus: razorpaySubscriptionStatus || (isHalted ? 'halted' : 'paused'),
      nextChargeAt,
      paymentSource: resolvedPaymentSource,
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // 2. Evaluate 14-day Free Trial strictly from canonical trial window
  const effectiveTrialEndMs = trialWindow.effectiveTrialEndMs;
  const effectiveTrialEndIso = trialWindow.effectiveTrialEndIso;

  // If record is ambiguous with no valid end timestamp at all -> fail closed (do NOT grant free time)
  if (effectiveTrialEndMs === null || effectiveTrialEndIso === null) {
    return {
      status: 'EXPIRED',
      rawStatus,
      isEntitled: false,
      isPaidActive: false,
      isTrialActive: false,
      isTrialExpired: true,
      isInGracePeriod: false,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: null,
      graceDaysRemaining: 0,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: null,
      activePeriodEndDate: null,
      effectiveExpiryDate: null,
      remainingDays: 0,
      remainingMs: 0,
      countdownLabel: 'Trial expired',
      shortBadgeLabel: 'Expired',
      formattedExpiryIst: 'N/A',
      formattedExpiryDateTimeIst: 'N/A',
      formattedTrialStartIst: 'N/A',
      needsAuditCorrection: false,
      needsManualReview: true,
      auditFlagReason: trialWindow.auditFlagReason || 'MISSING_TRIAL_TIMESTAMPS',
      autoPayAuthorized,
      razorpaySubscriptionStatus,
      nextChargeAt,
      paymentSource: resolvedPaymentSource,
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // Explicitly expired/cancelled accounts stay expired (never re-opened)
  const explicitlyEnded =
    normalizedRaw === 'EXPIRED' ||
    normalizedRaw === 'CANCELLED' ||
    normalizedRaw === 'CANCELED';

  const remainingMs = effectiveTrialEndMs - authoritativeNowMs;

  if (explicitlyEnded || remainingMs <= 0) {
    const expiredStatus: LifecycleStatus =
      normalizedRaw === 'PAYMENT_FAILED' || normalizedRaw === 'PAST_DUE'
        ? 'PAYMENT_FAILED'
        : normalizedRaw === 'PENDING'
        ? 'PENDING'
        : normalizedRaw === 'CANCELLED' || normalizedRaw === 'CANCELED'
        ? 'CANCELLED'
        : 'EXPIRED';

    return {
      status: expiredStatus,
      rawStatus,
      isEntitled: false,
      isPaidActive: false,
      isTrialActive: false,
      isTrialExpired: true,
      isInGracePeriod: false,
      gracePeriodDays: configuredGraceDays,
      gracePeriodEndsAt: effectiveGraceEndMs !== null ? new Date(effectiveGraceEndMs).toISOString() : null,
      graceDaysRemaining: 0,
      trialStartDate: trialWindow.trialStartIso,
      trialEndDate: effectiveTrialEndIso,
      activePeriodEndDate: null,
      effectiveExpiryDate: effectiveTrialEndIso,
      remainingDays: 0,
      remainingMs: 0,
      countdownLabel:
        expiredStatus === 'PENDING'
          ? 'Payment verification pending'
          : expiredStatus === 'PAYMENT_FAILED'
          ? 'Payment failed — action required'
          : 'Trial expired',
      shortBadgeLabel:
        expiredStatus === 'PENDING'
          ? 'Pending'
          : expiredStatus === 'PAYMENT_FAILED'
          ? 'Payment failed'
          : 'Trial expired',
      formattedExpiryIst: formatDateInIST(effectiveTrialEndIso),
      formattedExpiryDateTimeIst: formatDateTimeInIST(effectiveTrialEndIso),
      formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
      needsAuditCorrection: trialWindow.needsAuditCorrection,
      needsManualReview: trialWindow.needsManualReview,
      auditFlagReason: trialWindow.auditFlagReason,
      autoPayAuthorized,
      razorpaySubscriptionStatus,
      nextChargeAt,
      paymentSource: resolvedPaymentSource,
      activationSource: resolvedActivationSource,
      authoritativeNowIso: nowIso,
    };
  }

  // Active within the 14-day free trial window
  // Cap at 14 days max; Day 0 -> 14 days remaining, Day 1 -> 13 days remaining, ..., Day 13 -> 1 day remaining
  const remainingDays = Math.min(
    STOQO_FREE_TRIAL_DAYS,
    Math.max(1, Math.ceil(remainingMs / MS_PER_DAY))
  );
  const countdownLabel =
    remainingDays === 1 ? '1 day remaining' : `${remainingDays} days remaining`;
  const shortBadgeLabel = remainingDays === 1 ? '1 day left' : `${remainingDays} days left`;

  return {
    status: 'TRIAL',
    rawStatus,
    isEntitled: true,
    isPaidActive: false,
    isTrialActive: true,
    isTrialExpired: false,
    isInGracePeriod: false,
    gracePeriodDays: configuredGraceDays,
    gracePeriodEndsAt: null,
    graceDaysRemaining: 0,
    trialStartDate: trialWindow.trialStartIso,
    trialEndDate: effectiveTrialEndIso,
    activePeriodEndDate: null,
    effectiveExpiryDate: effectiveTrialEndIso,
    remainingDays,
    remainingMs,
    countdownLabel,
    shortBadgeLabel,
    formattedExpiryIst: formatDateInIST(effectiveTrialEndIso),
    formattedExpiryDateTimeIst: formatDateTimeInIST(effectiveTrialEndIso),
    formattedTrialStartIst: formatDateInIST(trialWindow.trialStartIso),
    needsAuditCorrection: trialWindow.needsAuditCorrection,
    needsManualReview: trialWindow.needsManualReview,
    auditFlagReason: trialWindow.auditFlagReason,
    autoPayAuthorized,
    razorpaySubscriptionStatus,
    nextChargeAt: nextChargeAt || (autoPayAuthorized ? effectiveTrialEndIso : null),
    paymentSource: 'TRIAL',
    activationSource: resolvedActivationSource,
    authoritativeNowIso: nowIso,
  };
}

/**
 * Audits a batch of restaurant accounts and classifies safe corrective actions.
 * Guarantees:
 * - Never grants a fresh 14-day trial to existing accounts
 * - Never resets original trial start dates
 * - Never extends an already-expired trial
 * - Preserves active paid subscriptions completely
 * - Flags ambiguous records for review rather than granting extra free time
 */
export function auditRestaurantSubscriptionRecords(
  records: TenantAuditRecordInput[],
  authoritativeNowMs: number = Date.now()
): TenantAuditResult[] {
  return records.map((rec) => {
    const restMock = {
      createdAt: rec.restaurantCreatedAt || '',
      subscription: rec.legacySubscription || undefined,
    };
    const entitlement = evaluateSubscriptionEntitlement(
      restMock,
      rec.subscription || null,
      authoritativeNowMs
    );

    const previousTrialEnd =
      rec.subscription?.trialEndDate ||
      rec.legacySubscription?.trialEndsAt ||
      rec.legacySubscription?.trialEndDate ||
      null;

    if (entitlement.isPaidActive) {
      return {
        restaurantId: rec.restaurantId,
        restaurantName: rec.restaurantName || rec.restaurantId,
        category: 'ACTIVE_PAID_PRESERVED',
        originalTrialStart: entitlement.trialStartDate,
        previousTrialEnd,
        correctedTrialEnd: entitlement.trialEndDate,
        isEntitled: true,
        remainingDays: entitlement.remainingDays,
        reason: 'Active paid subscription preserved without modification.',
      };
    }

    if (entitlement.needsManualReview) {
      return {
        restaurantId: rec.restaurantId,
        restaurantName: rec.restaurantName || rec.restaurantId,
        category: 'NEEDS_MANUAL_REVIEW',
        originalTrialStart: entitlement.trialStartDate,
        previousTrialEnd,
        correctedTrialEnd: entitlement.trialEndDate,
        isEntitled: entitlement.isEntitled,
        remainingDays: entitlement.remainingDays,
        reason: `Flagged for manual review (${entitlement.auditFlagReason}); no extra free trial time granted.`,
      };
    }

    if (entitlement.needsAuditCorrection) {
      return {
        restaurantId: rec.restaurantId,
        restaurantName: rec.restaurantName || rec.restaurantId,
        category: 'TRIAL_CORRECTED_TO_14_DAYS',
        originalTrialStart: entitlement.trialStartDate,
        previousTrialEnd,
        correctedTrialEnd: entitlement.trialEndDate,
        isEntitled: entitlement.isEntitled,
        remainingDays: entitlement.remainingDays,
        reason: `Trial expiry corrected to exact original start + 14 days (${entitlement.auditFlagReason}).`,
      };
    }

    if (!entitlement.isEntitled) {
      return {
        restaurantId: rec.restaurantId,
        restaurantName: rec.restaurantName || rec.restaurantId,
        category: 'TRIAL_EXPIRED_LOCKED',
        originalTrialStart: entitlement.trialStartDate,
        previousTrialEnd,
        correctedTrialEnd: entitlement.trialEndDate,
        isEntitled: false,
        remainingDays: 0,
        reason: '14-day free trial expired; account locked until verified ₹699/month payment.',
      };
    }

    return {
      restaurantId: rec.restaurantId,
      restaurantName: rec.restaurantName || rec.restaurantId,
      category: 'TRIAL_VALID_UNCHANGED',
      originalTrialStart: entitlement.trialStartDate,
      previousTrialEnd,
      correctedTrialEnd: entitlement.trialEndDate,
      isEntitled: true,
      remainingDays: entitlement.remainingDays,
      reason: `Valid 14-day free trial (${entitlement.countdownLabel}).`,
    };
  });
}
