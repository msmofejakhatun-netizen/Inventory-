import type { User as FirebaseUser } from 'firebase/auth';
import { doc, setDoc, updateDoc } from 'firebase/firestore';
import { db } from '../firebase/config';
import type { Subscription, UserProfile } from '../types';
import { logAuditEvent } from './restaurantService';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_AMOUNT_PAISE,
  STOQO_MONTHLY_CURRENCY,
  STOQO_MONTHLY_PLAN_ID,
  STOQO_MONTHLY_PLAN_NAME,
  STOQO_SUBSCRIPTION_VALIDITY_DAYS,
  formatDateInIST,
} from '../utils/subscriptionEntitlement';
import type { SubscriptionPaymentHistoryEntry } from '../types';

export function mergeSubscriptionPaymentHistory(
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
  const dup = list.some((i) => i.paymentId === entry.paymentId && i.status === entry.status);
  if (dup) return list;
  return [entry, ...list].slice(0, 100);
}

export interface VerifiedPaymentResult {
  status: 'ACTIVE' | 'TRIAL' | 'PENDING';
  unlocked: boolean;
  isDeferredTrialStart?: boolean;
  autoPayAuthorized: boolean;
  razorpaySubscriptionStatus: string | null;
  paymentId: string;
  orderId: string | null;
  subscriptionId: string | null;
  razorpayPlanId: string | null;
  amount: number;
  amountInPaise: number;
  currency: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  nextChargeAt: string | null;
  verifiedAt: string;
  duplicate?: boolean;
  message?: string;
}

export interface StartCheckoutParams {
  restaurantId: string;
  existingSubscription: Subscription | null;
  recurringConsent: boolean;
  user: FirebaseUser | null;
  userProfile: UserProfile | null;
  onProcessingChange?: (processing: boolean) => void;
  onStatusMessage?: (message: string | null) => void;
  onError: (message: string) => void;
  onPendingVerification?: (result: VerifiedPaymentResult) => void;
  onVerifiedSuccess: (result: VerifiedPaymentResult) => void;
}

let razorpayScriptPromise: Promise<boolean> | null = null;
let checkoutSessionInFlight = false;

/**
 * Dynamically ensures Razorpay's official Checkout SDK (v1/checkout.js) is loaded
 * before initializing the subscription authorization modal.
 */
export async function ensureRazorpayCheckoutLoaded(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if ((window as any).Razorpay) return true;

  if (!razorpayScriptPromise) {
    razorpayScriptPromise = new Promise<boolean>((resolve) => {
      const existingScript = document.querySelector<HTMLScriptElement>(
        'script[src*="checkout.razorpay.com/v1/checkout.js"]'
      );

      const timeoutId = window.setTimeout(() => {
        resolve(Boolean((window as any).Razorpay));
      }, 10000);

      const finish = (ok: boolean) => {
        window.clearTimeout(timeoutId);
        resolve(ok);
      };

      if (existingScript) {
        if ((window as any).Razorpay) {
          finish(true);
          return;
        }
        existingScript.addEventListener('load', () => finish(Boolean((window as any).Razorpay)), {
          once: true,
        });
        existingScript.addEventListener('error', () => finish(false), { once: true });
        return;
      }

      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => finish(Boolean((window as any).Razorpay));
      script.onerror = () => finish(false);
      document.head.appendChild(script);
    }).then((loaded) => {
      if (!loaded) razorpayScriptPromise = null;
      return loaded;
    });
  }

  return razorpayScriptPromise;
}

/**
 * Initiates the production Razorpay recurring monthly subscription flow (₹699 / month).
 * - Exclusively uses Razorpay Subscriptions API (/api/subscription/create-subscription).
 * - Requires explicit recurring billing consent and authenticated Owner session.
 * - Prevents duplicate subscription creation via client + server locks.
 * - Activates paid access ONLY after backend HMAC-SHA256 + Razorpay API verification.
 * - Preserves existing 14-day free trial timestamps (never resets or extends trials).
 */
export async function startStoqoSubscriptionCheckout({
  restaurantId,
  existingSubscription,
  recurringConsent,
  user,
  userProfile,
  onProcessingChange,
  onStatusMessage,
  onError,
  onPendingVerification,
  onVerifiedSuccess,
}: StartCheckoutParams): Promise<void> {
  if (checkoutSessionInFlight) {
    return;
  }

  if (!restaurantId) {
    onError('No active restaurant selected.');
    return;
  }

  if (!recurringConsent) {
    onError(
      `Please confirm your consent to automatic recurring monthly billing (₹${STOQO_MONTHLY_PRICE_INR}/month) before proceeding.`
    );
    return;
  }

  if (!user) {
    onError('Please sign in again to authorize your recurring subscription.');
    return;
  }

  checkoutSessionInFlight = true;

  try {
    onProcessingChange?.(true);
    onStatusMessage?.('Preparing secure Razorpay recurring subscription...');

    const sdkReady = await ensureRazorpayCheckoutLoaded();
    const Razorpay = (window as any).Razorpay;
    if (!sdkReady || !Razorpay) {
      onError(
        'Razorpay Checkout SDK could not be loaded. Please check your internet connection and try again.'
      );
      checkoutSessionInFlight = false;
      onProcessingChange?.(false);
      onStatusMessage?.(null);
      return;
    }

    const idToken = await user.getIdToken();

    // Backend strictly enforces ₹699/month (69900 paise INR), RAZORPAY_PLAN_ID_MONTHLY_699, and Owner authorization
    const res = await fetch('/api/subscription/create-subscription', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        restaurantId,
        recurringConsent: true,
      }),
    });

    const subSession = await res.json().catch(() => ({}));

    if (!res.ok) {
      onError(
        subSession.message ||
          subSession.error ||
          'Unable to initialize Razorpay recurring subscription. Please try again.'
      );
      checkoutSessionInFlight = false;
      onProcessingChange?.(false);
      onStatusMessage?.(null);
      return;
    }

    if (!subSession.subscriptionId || !subSession.keyId) {
      onError('Invalid recurring subscription session received from server.');
      checkoutSessionInFlight = false;
      onProcessingChange?.(false);
      onStatusMessage?.(null);
      return;
    }

    // Store pendingRazorpaySubscriptionId against this tenant without modifying trial dates or entitlement status
    // so reopening checkout reuses the exact same Razorpay subscription instead of creating duplicates.
    if (existingSubscription) {
      try {
        const subRef = doc(db, 'restaurants', restaurantId, 'subscriptions', 'current');
        await updateDoc(subRef, {
          pendingRazorpaySubscriptionId: subSession.subscriptionId,
          razorpayPlanId: subSession.planId || null,
          recurringConsentAcceptedAt: new Date().toISOString(),
          renewalNoticeAccepted: true,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: server also caches pending subscription ID
      }
    }

    onStatusMessage?.('Waiting for Razorpay recurring payment authorization...');

    const rzpOptions: Record<string, any> = {
      key: subSession.keyId,
      subscription_id: subSession.subscriptionId,
      name: 'STOQO',
      description: subSession.isDeferredTrialStart
        ? `STOQO PROFESSIONAL — ₹${STOQO_MONTHLY_PRICE_INR}/mo after 14-day trial`
        : `STOQO PROFESSIONAL — ₹${STOQO_MONTHLY_PRICE_INR}/month (Auto-Renewing)`,
      recurring: true,
      prefill: {
        name: userProfile?.name || user.displayName || '',
        email: user.email || '',
        contact: user.phoneNumber || userProfile?.phone || '',
      },
      theme: {
        color: '#FF5A1F',
      },
      modal: {
        ondismiss: () => {
          checkoutSessionInFlight = false;
          onProcessingChange?.(false);
          onStatusMessage?.(null);
        },
      },
      handler: async (response: any) => {
        try {
          onProcessingChange?.(true);
          onStatusMessage?.('Verifying Razorpay subscription signature with server...');
          const freshToken = await user.getIdToken();

          const verifyRes = await fetch('/api/subscription/verify-payment', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${freshToken}`,
            },
            body: JSON.stringify({
              restaurantId,
              razorpay_subscription_id:
                response.razorpay_subscription_id || subSession.subscriptionId,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });

          const verifyData = await verifyRes.json().catch(() => ({}));

          if (!verifyRes.ok || !verifyData.verified) {
            onError(
              verifyData.error ||
                verifyData.message ||
                'Server payment verification rejected. Subscription was not activated.'
            );
            return;
          }

          const verifiedAtIso = verifyData.verifiedAt || new Date().toISOString();
          const subRef = doc(db, 'restaurants', restaurantId, 'subscriptions', 'current');
          const restRef = doc(db, 'restaurants', restaurantId);

          // Case 1: Deferred recurring mandate authorized during active 14-day free trial
          // Preserves exact trialStartDate, trialEndDate, and trial status untouched!
          if (verifyData.status === 'TRIAL' && verifyData.isDeferredTrialStart) {
            const trialUpdatePayload: Record<string, any> = {
              id: 'current',
              restaurantId,
              planId: STOQO_MONTHLY_PLAN_ID,
              planName: STOQO_MONTHLY_PLAN_NAME,
              amount: STOQO_MONTHLY_PRICE_INR,
              amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
              currency: STOQO_MONTHLY_CURRENCY,
              billingCycle: 'MONTHLY',
              razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
              razorpaySubscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
              pendingRazorpaySubscriptionId: null,
              razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'authenticated',
              autoPayAuthorized: true,
              nextChargeAt: verifyData.nextChargeAt || subSession.startAt || null,
              cancelAtPeriodEnd: false,
              renewalNoticeAccepted: true,
              recurringConsentAcceptedAt: verifiedAtIso,
              lastError: null,
              updatedAt: verifiedAtIso,
            };

            await setDoc(subRef, trialUpdatePayload, { merge: true });

            await logAuditEvent(
              restaurantId,
              user.uid,
              userProfile?.name || user.displayName || 'Owner',
              'RECURRING_AUTOPAY_AUTHORIZED',
              'Subscription',
              'current',
              `Authorized Razorpay recurring subscription (${verifyData.subscriptionId}) for ₹${STOQO_MONTHLY_PRICE_INR}/month. Automatic billing starts after 14-day free trial on ${formatDateInIST(
                verifyData.nextChargeAt || verifyData.currentPeriodEnd
              )} IST.`
            );

            onVerifiedSuccess({
              status: 'TRIAL',
              unlocked: true,
              isDeferredTrialStart: true,
              autoPayAuthorized: true,
              razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'authenticated',
              paymentId: verifyData.paymentId,
              orderId: null,
              subscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
              razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
              amount: STOQO_MONTHLY_PRICE_INR,
              amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
              currency: STOQO_MONTHLY_CURRENCY,
              currentPeriodStart: verifyData.currentPeriodStart || verifiedAtIso,
              currentPeriodEnd: verifyData.currentPeriodEnd || verifyData.nextChargeAt || verifiedAtIso,
              nextChargeAt: verifyData.nextChargeAt || subSession.startAt || null,
              verifiedAt: verifiedAtIso,
              duplicate: Boolean(verifyData.duplicate),
              message: `Recurring auto-pay authorized. Your 14-day free trial remains active until ${formatDateInIST(
                verifyData.nextChargeAt || verifyData.currentPeriodEnd
              )}, after which ₹${STOQO_MONTHLY_PRICE_INR}/month will be billed automatically.`,
            });
            return;
          }

          // Case 2: Mandate authorized on expired account, awaiting final ₹699 payment capture
          // NEVER unlocks access prematurely!
          if (verifyData.status === 'PENDING' || verifyData.unlocked === false) {
            await setDoc(
              subRef,
              {
                id: 'current',
                restaurantId,
                status: 'PENDING',
                razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
                razorpaySubscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
                pendingRazorpaySubscriptionId: null,
                razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'authenticated',
                autoPayAuthorized: Boolean(verifyData.autoPayAuthorized),
                renewalNoticeAccepted: true,
                recurringConsentAcceptedAt: verifiedAtIso,
                updatedAt: verifiedAtIso,
              },
              { merge: true }
            );

            const pendingResult: VerifiedPaymentResult = {
              status: 'PENDING',
              unlocked: false,
              autoPayAuthorized: Boolean(verifyData.autoPayAuthorized),
              razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'authenticated',
              paymentId: verifyData.paymentId,
              orderId: null,
              subscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
              razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
              amount: STOQO_MONTHLY_PRICE_INR,
              amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
              currency: STOQO_MONTHLY_CURRENCY,
              currentPeriodStart: verifiedAtIso,
              currentPeriodEnd: verifiedAtIso,
              nextChargeAt: null,
              verifiedAt: verifiedAtIso,
              message:
                verifyData.message ||
                'Auto-pay mandate authorized. Waiting for Razorpay to confirm the ₹699 charge — access will unlock automatically once verified.',
            };

            if (onPendingVerification) {
              onPendingVerification(pendingResult);
            } else {
              onError(pendingResult.message || 'Payment verification is pending.');
            }
            return;
          }

          // Case 3: Verified ACTIVE ₹699/month paid subscription
          const periodStartIso = verifyData.currentPeriodStart || verifiedAtIso;
          const periodEndIsoVerified = verifyData.currentPeriodEnd;
          if (!periodEndIsoVerified) {
            onError('Invalid billing period returned by payment verification server.');
            return;
          }

          const existingProcessedIds = Array.isArray(existingSubscription?.processedPaymentIds)
            ? existingSubscription.processedPaymentIds
            : [];
          const updatedProcessedIds = Array.from(
            new Set([...existingProcessedIds, verifyData.paymentId].filter(Boolean))
          );

          const updatedPaymentHistory = mergeSubscriptionPaymentHistory(
            existingSubscription?.paymentHistory,
            verifyData.paymentHistoryEntry || {
              paymentId: verifyData.paymentId,
              subscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
              orderId: verifyData.orderId || null,
              amount: STOQO_MONTHLY_PRICE_INR,
              amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
              currency: STOQO_MONTHLY_CURRENCY,
              status: 'CAPTURED',
              eventType: 'checkout.verified',
              periodStart: periodStartIso,
              periodEnd: periodEndIsoVerified,
              recordedAt: verifiedAtIso,
            }
          );

          // Update subscription document ONLY after verified backend payment
          // Preserves original startDate, trialStartDate, trialEndDate, and createdAt
          const payload: Record<string, any> = {
            id: 'current',
            restaurantId,
            planId: STOQO_MONTHLY_PLAN_ID,
            planName: STOQO_MONTHLY_PLAN_NAME,
            status: 'ACTIVE',
            currentPeriodStart: periodStartIso,
            currentPeriodEnd: periodEndIsoVerified,
            validityDays: STOQO_SUBSCRIPTION_VALIDITY_DAYS,
            ...(typeof verifyData.gracePeriodDays === 'number'
              ? { gracePeriodDays: verifyData.gracePeriodDays }
              : {}),
            gracePeriodEndsAt: null,
            renewalFailedAt: null,
            cancelAtPeriodEnd: false,
            amount: STOQO_MONTHLY_PRICE_INR,
            amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
            currency: STOQO_MONTHLY_CURRENCY,
            billingCycle: 'MONTHLY',
            razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
            razorpayPaymentId: verifyData.paymentId,
            razorpayOrderId: verifyData.orderId || null,
            razorpaySubscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
            pendingRazorpaySubscriptionId: null,
            razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'active',
            autoPayAuthorized: true,
            nextChargeAt: verifyData.nextChargeAt || periodEndIsoVerified,
            paidCount: verifyData.paidCount || 1,
            processedPaymentIds: updatedProcessedIds,
            paymentHistory: updatedPaymentHistory,
            lastVerifiedPaymentAt: verifiedAtIso,
            renewalNoticeAccepted: true,
            recurringConsentAcceptedAt: verifiedAtIso,
            lastError: null,
            updatedAt: verifiedAtIso,
          };

          if (!existingSubscription) {
            payload.startDate = periodStartIso;
            payload.trialStartDate = periodStartIso;
            payload.trialEndDate = periodStartIso;
            payload.createdAt = periodStartIso;
          }

          await setDoc(subRef, payload, { merge: true });

          // Sync summary fields on restaurant document for compatibility
          await updateDoc(restRef, {
            'subscription.plan': STOQO_MONTHLY_PLAN_NAME,
            'subscription.planId': STOQO_MONTHLY_PLAN_ID,
            'subscription.status': 'ACTIVE',
            'subscription.amount': STOQO_MONTHLY_PRICE_INR,
            'subscription.amountInPaise': STOQO_MONTHLY_AMOUNT_PAISE,
            'subscription.currency': STOQO_MONTHLY_CURRENCY,
            'subscription.billingCycle': 'MONTHLY',
            'subscription.currentPeriodEnd': periodEndIsoVerified,
          });

          if (!verifyData.duplicate) {
            await logAuditEvent(
              restaurantId,
              user.uid,
              userProfile?.name || user.displayName || 'Owner',
              'SUBSCRIPTION_ACTIVATED',
              'Subscription',
              'current',
              `Verified Razorpay recurring subscription (${verifyData.subscriptionId}) payment (${verifyData.paymentId}) for STOQO PROFESSIONAL ₹${STOQO_MONTHLY_PRICE_INR}/month (${STOQO_MONTHLY_AMOUNT_PAISE} paise, ${STOQO_MONTHLY_CURRENCY}). Next renewal on ${formatDateInIST(
                periodEndIsoVerified
              )} IST.`
            );
          }

          onVerifiedSuccess({
            status: 'ACTIVE',
            unlocked: true,
            autoPayAuthorized: true,
            razorpaySubscriptionStatus: verifyData.razorpaySubscriptionStatus || 'active',
            paymentId: verifyData.paymentId,
            orderId: verifyData.orderId || null,
            subscriptionId: verifyData.subscriptionId || subSession.subscriptionId,
            razorpayPlanId: verifyData.razorpayPlanId || subSession.planId || null,
            amount: STOQO_MONTHLY_PRICE_INR,
            amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
            currency: STOQO_MONTHLY_CURRENCY,
            currentPeriodStart: periodStartIso,
            currentPeriodEnd: periodEndIsoVerified,
            nextChargeAt: verifyData.nextChargeAt || periodEndIsoVerified,
            verifiedAt: verifiedAtIso,
            duplicate: Boolean(verifyData.duplicate),
          });
        } catch (e: any) {
          onError('Payment verification error: ' + (e?.message || 'Verification failed'));
        } finally {
          checkoutSessionInFlight = false;
          onProcessingChange?.(false);
          onStatusMessage?.(null);
        }
      },
    };

    const rzp = new Razorpay(rzpOptions);
    rzp.on('payment.failed', (failedResp: any) => {
      const reason = failedResp?.error?.description || 'Payment authorization failed at gateway';
      onError(`Payment failed: ${reason}. Access remains unchanged until payment succeeds.`);
      checkoutSessionInFlight = false;
      onProcessingChange?.(false);
      onStatusMessage?.(null);
    });

    rzp.open();
  } catch (e: any) {
    onError(
      e?.message ||
        'Unable to connect to Razorpay subscription gateway. Please check server configuration.'
    );
    checkoutSessionInFlight = false;
    onProcessingChange?.(false);
    onStatusMessage?.(null);
  }
}

/**
 * Cancels the active/authenticated recurring Razorpay subscription via the backend API
 * so Razorpay stops future monthly auto-debits, then persists the verified status to Firestore.
 */
export async function cancelStoqoRecurringSubscription(params: {
  restaurantId: string;
  user: FirebaseUser | null;
  userProfile: UserProfile | null;
}): Promise<{ ok: boolean; message: string }> {
  const { restaurantId, user, userProfile } = params;
  if (!restaurantId || !user) {
    return { ok: false, message: 'Sign in as the restaurant Owner to cancel your subscription.' };
  }

  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/subscription/cancel', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ restaurantId }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.cancelled) {
      return {
        ok: false,
        message: data.message || data.error || 'Could not cancel recurring subscription with Razorpay.',
      };
    }

    const nowIso = new Date().toISOString();
    const subRef = doc(db, 'restaurants', restaurantId, 'subscriptions', 'current');
    const updatePayload: Record<string, any> = {
      cancelAtPeriodEnd: true,
      autoPayAuthorized: false,
      razorpaySubscriptionStatus: 'cancelled',
      nextChargeAt: null,
      updatedAt: nowIso,
    };

    // Only change status to CANCELLED if not still within active trial
    if (data.status === 'CANCELLED') {
      updatePayload.status = 'CANCELLED';
    }

    await setDoc(subRef, updatePayload, { merge: true });

    if (data.status === 'CANCELLED') {
      await updateDoc(doc(db, 'restaurants', restaurantId), {
        'subscription.status': 'CANCELLED',
      });
    }

    await logAuditEvent(
      restaurantId,
      user.uid,
      userProfile?.name || user.displayName || 'Owner',
      'SUBSCRIPTION_CANCELLED',
      'Subscription',
      'current',
      `Cancelled Razorpay recurring auto-renewal (${data.subscriptionId || 'local'}). Access continues until ${formatDateInIST(
        data.currentPeriodEnd
      )} IST.`
    );

    return {
      ok: true,
      message:
        data.status === 'TRIAL'
          ? 'Automatic recurring billing has been cancelled. Your remaining 14-day free trial is unaffected.'
          : `Auto-renewal cancelled. You will retain full access until ${formatDateInIST(
              data.currentPeriodEnd
            )} IST.`,
    };
  } catch (err: any) {
    return {
      ok: false,
      message: err?.message || 'Network error while cancelling recurring subscription.',
    };
  }
}

/**
 * Triggers live backend entitlement + Razorpay subscription status reconciliation.
 */
export async function syncStoqoSubscriptionEntitlement(params: {
  restaurantId: string;
  user: FirebaseUser | null;
  existingSubscription: Subscription | null;
}): Promise<{ ok: boolean; synced: boolean; status?: string; message?: string }> {
  const { restaurantId, user, existingSubscription } = params;
  if (!restaurantId || !user) {
    return { ok: false, synced: false, message: 'Sign in to refresh subscription status.' };
  }

  try {
    const idToken = await user.getIdToken();
    const res = await fetch(
      `/api/subscription/entitlement?restaurantId=${encodeURIComponent(restaurantId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${idToken}` },
        cache: 'no-store',
      }
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, synced: false, message: data.message || 'Could not refresh billing status.' };
    }

    const pending = data?.verifiedWebhookSync;
    if (pending && data.isOwner) {
      const subRef = doc(db, 'restaurants', restaurantId, 'subscriptions', 'current');
      const existingIds = Array.isArray(existingSubscription?.processedPaymentIds)
        ? existingSubscription.processedPaymentIds
        : [];
      const effectiveStatus =
        pending.status === 'TRIAL' && existingSubscription?.status
          ? existingSubscription.status
          : pending.status;

      const updatedHistory = mergeSubscriptionPaymentHistory(
        existingSubscription?.paymentHistory,
        pending.paymentHistoryEntry
      );

      const payload: Record<string, any> = {
        id: 'current',
        restaurantId,
        planId: pending.planId,
        planName: pending.planName,
        status: effectiveStatus,
        amount: pending.amount,
        amountInPaise: pending.amountInPaise,
        currency: pending.currency,
        billingCycle: pending.billingCycle,
        validityDays: pending.validityDays || STOQO_SUBSCRIPTION_VALIDITY_DAYS,
        ...(typeof pending.gracePeriodDays === 'number'
          ? { gracePeriodDays: pending.gracePeriodDays }
          : {}),
        ...(pending.gracePeriodEndsAt !== undefined
          ? { gracePeriodEndsAt: pending.gracePeriodEndsAt }
          : {}),
        ...(pending.renewalFailedAt !== undefined
          ? { renewalFailedAt: pending.renewalFailedAt }
          : {}),
        ...(updatedHistory.length > 0 ? { paymentHistory: updatedHistory } : {}),
        updatedAt: pending.updatedAt,
        ...(pending.razorpayPlanId ? { razorpayPlanId: pending.razorpayPlanId } : {}),
        ...(pending.razorpayPaymentId
          ? {
              razorpayPaymentId: pending.razorpayPaymentId,
              processedPaymentIds: Array.from(new Set([...existingIds, pending.razorpayPaymentId])),
            }
          : {}),
        ...(pending.razorpayOrderId ? { razorpayOrderId: pending.razorpayOrderId } : {}),
        ...(pending.razorpaySubscriptionId
          ? {
              razorpaySubscriptionId: pending.razorpaySubscriptionId,
              pendingRazorpaySubscriptionId: null,
            }
          : {}),
        ...(pending.razorpaySubscriptionStatus
          ? { razorpaySubscriptionStatus: pending.razorpaySubscriptionStatus }
          : {}),
        ...(typeof pending.autoPayAuthorized === 'boolean'
          ? { autoPayAuthorized: pending.autoPayAuthorized }
          : {}),
        ...(pending.nextChargeAt !== undefined ? { nextChargeAt: pending.nextChargeAt } : {}),
        ...(typeof pending.paidCount === 'number' ? { paidCount: pending.paidCount } : {}),
        ...(pending.currentPeriodStart ? { currentPeriodStart: pending.currentPeriodStart } : {}),
        ...(pending.currentPeriodEnd ? { currentPeriodEnd: pending.currentPeriodEnd } : {}),
        ...(typeof pending.cancelAtPeriodEnd === 'boolean'
          ? { cancelAtPeriodEnd: pending.cancelAtPeriodEnd }
          : {}),
        ...(pending.lastVerifiedPaymentAt
          ? { lastVerifiedPaymentAt: pending.lastVerifiedPaymentAt }
          : {}),
        ...(pending.lastError !== undefined ? { lastError: pending.lastError } : {}),
      };

      await setDoc(subRef, payload, { merge: true });

      if (pending.status === 'ACTIVE' && pending.currentPeriodEnd) {
        await updateDoc(doc(db, 'restaurants', restaurantId), {
          'subscription.plan': pending.planName,
          'subscription.planId': pending.planId,
          'subscription.status': 'ACTIVE',
          'subscription.amount': pending.amount,
          'subscription.amountInPaise': pending.amountInPaise,
          'subscription.currency': pending.currency,
          'subscription.billingCycle': pending.billingCycle,
          'subscription.currentPeriodEnd': pending.currentPeriodEnd,
        });
      }

      return {
        ok: true,
        synced: true,
        status: data?.entitlement?.status,
        message: 'Subscription status synced with Razorpay.',
      };
    }

    return {
      ok: true,
      synced: false,
      status: data?.entitlement?.status,
      message: 'Subscription status is up to date.',
    };
  } catch (err: any) {
    return {
      ok: false,
      synced: false,
      message: err?.message || 'Failed to refresh billing status.',
    };
  }
}
