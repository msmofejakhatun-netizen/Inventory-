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
  formatDateInIST,
} from '../utils/subscriptionEntitlement';

export interface VerifiedPaymentResult {
  paymentId: string;
  orderId: string | null;
  subscriptionId: string | null;
  amount: number;
  amountInPaise: number;
  currency: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  verifiedAt: string;
  duplicate?: boolean;
}

export interface StartCheckoutParams {
  restaurantId: string;
  existingSubscription: Subscription | null;
  user: FirebaseUser | null;
  userProfile: UserProfile | null;
  onProcessingChange?: (processing: boolean) => void;
  onError: (message: string) => void;
  onVerifiedSuccess: (result: VerifiedPaymentResult) => void;
}

/**
 * Initiates the real server-verified Razorpay ₹699/month (69900 paise) checkout flow.
 * - Never sends or trusts client-side pricing.
 * - Never corrupts existing trial/subscription status on modal dismiss.
 * - Activates subscription ONLY after backend HMAC-SHA256 + Razorpay API capture verification.
 * - Preserves historical trial/creation timestamps and prevents duplicate activations.
 */
export async function startStoqoSubscriptionCheckout({
  restaurantId,
  existingSubscription,
  user,
  userProfile,
  onProcessingChange,
  onError,
  onVerifiedSuccess,
}: StartCheckoutParams): Promise<void> {
  if (!restaurantId) {
    onError('No active restaurant selected.');
    return;
  }

  if (!user) {
    onError('Please sign in again to complete your subscription payment.');
    return;
  }

  try {
    onProcessingChange?.(true);
    const idToken = await user.getIdToken();

    // Backend strictly enforces ₹699 (69900 paise, INR) and Owner authorization
    const res = await fetch('/api/subscription/create-order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        restaurantId,
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      onError(
        data.message ||
          data.error ||
          'Payment gateway configuration required (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET not set in server environment).'
      );
      onProcessingChange?.(false);
      return;
    }

    const orderData = await res.json();
    if (!orderData.orderId && !orderData.subscriptionId) {
      onError('Invalid payment session received from server.');
      onProcessingChange?.(false);
      return;
    }

    const Razorpay = (window as any).Razorpay;
    if (!Razorpay) {
      onError(
        'Razorpay Checkout SDK is not loaded. Please check your internet connection and try again.'
      );
      onProcessingChange?.(false);
      return;
    }

    const rzpOptions: Record<string, any> = {
      key: orderData.keyId,
      amount: STOQO_MONTHLY_AMOUNT_PAISE, // 69900 paise (server-enforced)
      currency: STOQO_MONTHLY_CURRENCY, // INR
      name: 'STOQO',
      description: `STOQO PROFESSIONAL — ₹${STOQO_MONTHLY_PRICE_INR} / month`,
      ...(orderData.subscriptionId
        ? { subscription_id: orderData.subscriptionId }
        : { order_id: orderData.orderId }),
      prefill: {
        name: userProfile?.name || user.displayName || '',
        email: user.email || '',
        contact: user.phoneNumber || userProfile?.phone || '',
      },
      modal: {
        ondismiss: () => {
          onProcessingChange?.(false);
        },
      },
      handler: async (response: any) => {
        try {
          onProcessingChange?.(true);
          const freshToken = await user.getIdToken();

          const verifyRes = await fetch('/api/subscription/verify-payment', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${freshToken}`,
            },
            body: JSON.stringify({
              restaurantId,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_subscription_id: response.razorpay_subscription_id,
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

          const nowIso = verifyData.currentPeriodStart || new Date().toISOString();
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

          // Update subscription document ONLY after verified backend payment
          // Preserves original startDate, trialStartDate, trialEndDate, and createdAt
          const subRef = doc(db, 'restaurants', restaurantId, 'subscriptions', 'current');
          const payload: Record<string, any> = {
            id: 'current',
            restaurantId,
            planId: STOQO_MONTHLY_PLAN_ID,
            planName: STOQO_MONTHLY_PLAN_NAME,
            status: 'ACTIVE',
            currentPeriodStart: nowIso,
            currentPeriodEnd: periodEndIsoVerified,
            cancelAtPeriodEnd: false,
            amount: STOQO_MONTHLY_PRICE_INR,
            amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
            currency: STOQO_MONTHLY_CURRENCY,
            billingCycle: 'MONTHLY',
            razorpayPaymentId: verifyData.paymentId,
            razorpayOrderId: verifyData.orderId || null,
            razorpaySubscriptionId: verifyData.subscriptionId || null,
            processedPaymentIds: updatedProcessedIds,
            lastVerifiedPaymentAt: verifyData.verifiedAt || nowIso,
            renewalNoticeAccepted: true,
            updatedAt: nowIso,
          };

          if (!existingSubscription) {
            payload.startDate = nowIso;
            payload.trialStartDate = nowIso;
            payload.trialEndDate = nowIso;
            payload.createdAt = nowIso;
          }

          await setDoc(subRef, payload, { merge: true });

          // Sync summary fields on restaurant document for compatibility
          const restRef = doc(db, 'restaurants', restaurantId);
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
              `Verified Razorpay payment (${verifyData.paymentId}) for STOQO PROFESSIONAL ₹${STOQO_MONTHLY_PRICE_INR}/month (${STOQO_MONTHLY_AMOUNT_PAISE} paise, ${STOQO_MONTHLY_CURRENCY}). Valid until ${formatDateInIST(
                periodEndIsoVerified
              )} IST.`
            );
          }

          onVerifiedSuccess({
            paymentId: verifyData.paymentId,
            orderId: verifyData.orderId || null,
            subscriptionId: verifyData.subscriptionId || null,
            amount: STOQO_MONTHLY_PRICE_INR,
            amountInPaise: STOQO_MONTHLY_AMOUNT_PAISE,
            currency: STOQO_MONTHLY_CURRENCY,
            currentPeriodStart: nowIso,
            currentPeriodEnd: periodEndIsoVerified,
            verifiedAt: verifyData.verifiedAt || nowIso,
            duplicate: Boolean(verifyData.duplicate),
          });
        } catch (e: any) {
          onError('Payment verification error: ' + (e?.message || 'Verification failed'));
        } finally {
          onProcessingChange?.(false);
        }
      },
    };

    const rzp = new Razorpay(rzpOptions);
    rzp.on('payment.failed', (failedResp: any) => {
      const reason = failedResp?.error?.description || 'Payment failed at gateway';
      onError(`Payment failed: ${reason}. Access remains unchanged until payment succeeds.`);
      onProcessingChange?.(false);
    });

    rzp.open();
  } catch (e: any) {
    onError(
      e?.message ||
        'Payment gateway configuration required (Razorpay keys not set in server environment).'
    );
    onProcessingChange?.(false);
  }
}
