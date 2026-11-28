import React, { useState, useEffect } from 'react';
import {
  CreditCard,
  CheckCircle2,
  ShieldCheck,
  Sparkles,
  Calendar,
  AlertTriangle,
  Info,
  Clock,
} from 'lucide-react';
import { doc, setDoc, updateDoc } from 'firebase/firestore';
import { db } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import { Modal } from '../components/common/Modal';
import { Badge } from '../components/common/Badge';
import { StoqoLogo } from '../components/brand/StoqoLogo';
import { Subscription } from '../types';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_AMOUNT_PAISE,
  STOQO_MONTHLY_CURRENCY,
  STOQO_FREE_TRIAL_DAYS,
  formatDateInIST,
  type LifecycleStatus,
} from '../utils/subscriptionEntitlement';
import {
  startStoqoSubscriptionCheckout,
  type VerifiedPaymentResult,
} from '../services/subscriptionCheckoutService';

export const SubscriptionView: React.FC = () => {
  const {
    activeRestaurant,
    activeRestaurantId,
    user,
    userProfile,
    subscription: subscriptionDoc,
    entitlement,
  } = useAuth();

  const [gatewayStatus, setGatewayStatus] = useState<{
    gatewayConfigured: boolean;
    recurringPlanConfigured: boolean;
    razorpayPlanId: string | null;
    legacyPlan799Detected: boolean;
  } | null>(null);

  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState(false);
  const [verifiedPaymentData, setVerifiedPaymentData] = useState<VerifiedPaymentResult | null>(
    null
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [consentGiven, setConsentGiven] = useState(false);

  // Fetch server-side payment gateway readiness
  useEffect(() => {
    fetch('/api/subscription/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setGatewayStatus({
            gatewayConfigured: Boolean(data.gatewayConfigured),
            recurringPlanConfigured: Boolean(data.recurringPlanConfigured),
            razorpayPlanId: data.razorpayPlanId || null,
            legacyPlan799Detected: Boolean(data.legacyPlan799Detected),
          });
        }
      })
      .catch(() => {
        // Non-fatal
      });
  }, []);

  const legacySub = (activeRestaurant as any)?.subscription;
  const lifecycleStatus = entitlement.status;
  const existingAmount = subscriptionDoc?.amount ?? legacySub?.amount ?? STOQO_MONTHLY_PRICE_INR;
  const isLegacyCustomerPricing =
    entitlement.isPaidActive && existingAmount !== STOQO_MONTHLY_PRICE_INR;

  const formattedRenewalDate = entitlement.formattedExpiryIst;

  const statusBadgeVariant = (status: LifecycleStatus) => {
    switch (status) {
      case 'ACTIVE':
        return 'success';
      case 'TRIAL':
      case 'PENDING':
        return 'warning';
      case 'PAYMENT_FAILED':
      case 'EXPIRED':
        return 'danger';
      case 'CANCELLED':
      default:
        return 'neutral';
    }
  };

  const persistSubscriptionStatusChange = async (
    newStatus: Subscription['status'],
    extraFields: Record<string, any> = {}
  ) => {
    if (!activeRestaurantId) return;
    const nowIso = new Date().toISOString();
    try {
      const subRef = doc(db, 'restaurants', activeRestaurantId, 'subscriptions', 'current');
      await setDoc(
        subRef,
        {
          id: 'current',
          restaurantId: activeRestaurantId,
          status: newStatus,
          updatedAt: nowIso,
          ...extraFields,
        },
        { merge: true }
      );
    } catch (err) {
      console.warn('Could not update subscription subcollection:', err);
    }
  };

  const handleOpenCheckout = () => {
    setErrorMessage(null);
    setPaymentSuccess(false);
    setVerifiedPaymentData(null);
    setConsentGiven(!isLegacyCustomerPricing);
    setIsCheckoutOpen(true);
  };

  const handleInitiateUpgrade = async () => {
    if (!activeRestaurantId) return;
    if (isLegacyCustomerPricing && !consentGiven) {
      setErrorMessage(
        `Please confirm and consent to the updated ₹${STOQO_MONTHLY_PRICE_INR}/month renewal pricing before proceeding.`
      );
      return;
    }

    setErrorMessage(null);
    await startStoqoSubscriptionCheckout({
      restaurantId: activeRestaurantId,
      existingSubscription: subscriptionDoc,
      user,
      userProfile,
      onProcessingChange: setProcessing,
      onError: (msg) => setErrorMessage(msg),
      onVerifiedSuccess: (result) => {
        setVerifiedPaymentData(result);
        setPaymentSuccess(true);
      },
    });
  };

  const handleCancelAtPeriodEnd = async () => {
    if (!activeRestaurantId) return;
    try {
      await persistSubscriptionStatusChange('CANCELLED', {
        cancelAtPeriodEnd: true,
      });
      const restRef = doc(db, 'restaurants', activeRestaurantId);
      await updateDoc(restRef, {
        'subscription.status': 'CANCELLED',
      });
    } catch (err) {
      console.error('Failed to cancel subscription:', err);
    }
  };

  return (
    <div className="space-y-6">
      {/* Subscription Management Header Card */}
      <div className="bg-white rounded-xl border border-stone-200 p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-2xs">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-bold text-stone-900 tracking-tight">
              STOQO Subscription &amp; Billing Management
            </h1>
            <Badge variant={statusBadgeVariant(lifecycleStatus)} size="sm">
              {lifecycleStatus === 'TRIAL' ? entitlement.countdownLabel : lifecycleStatus}
            </Badge>
          </div>
          <p className="text-xs text-stone-500 mt-1">
            Plan:{' '}
            <strong className="text-stone-800 font-semibold">
              STOQO PROFESSIONAL (₹{STOQO_MONTHLY_PRICE_INR} / month)
            </strong>{' '}
            • {entitlement.isPaidActive ? 'Next Renewal Date:' : '14-Day Trial Expires:'}{' '}
            <strong className="text-stone-800 font-semibold">{formattedRenewalDate}</strong>
            {entitlement.formattedExpiryDateTimeIst !== 'N/A' && (
              <span className="text-stone-400"> ({entitlement.formattedExpiryDateTimeIst})</span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          {entitlement.isPaidActive && !subscriptionDoc?.cancelAtPeriodEnd && (
            <button
              id="cancel-sub-btn"
              type="button"
              onClick={handleCancelAtPeriodEnd}
              className="px-3.5 py-2 border border-stone-300 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            >
              Cancel at Period End
            </button>
          )}
          <button
            id="upgrade-sub-btn"
            type="button"
            onClick={handleOpenCheckout}
            className="flex items-center gap-1.5 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
          >
            <Sparkles className="w-4 h-4" />
            <span>
              {entitlement.isPaidActive
                ? `Renew / Manage STOQO Professional (₹${STOQO_MONTHLY_PRICE_INR}/mo)`
                : `Activate STOQO Professional — ₹${STOQO_MONTHLY_PRICE_INR} / month`}
            </span>
          </button>
        </div>
      </div>

      {/* Live 14-Day Free Trial Countdown Banner */}
      {entitlement.isTrialActive && (
        <div
          className={`rounded-xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
            entitlement.remainingDays <= 3
              ? 'bg-rose-50 border-rose-200 text-rose-950'
              : 'bg-amber-50/90 border-amber-200 text-amber-950'
          }`}
        >
          <div className="flex items-start gap-3">
            <Clock
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                entitlement.remainingDays <= 3 ? 'text-rose-600' : 'text-amber-700'
              }`}
            />
            <div className="space-y-0.5">
              <p className="font-bold">
                {STOQO_FREE_TRIAL_DAYS}-Day Free Trial — {entitlement.countdownLabel}
              </p>
              <p className={entitlement.remainingDays <= 3 ? 'text-rose-800' : 'text-amber-800'}>
                Trial started on <strong>{entitlement.formattedTrialStartIst}</strong> and expires
                on <strong>{entitlement.formattedExpiryDateTimeIst}</strong>. Subscribe to STOQO
                Professional (₹{STOQO_MONTHLY_PRICE_INR}/month) before expiry to avoid interruption.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleOpenCheckout}
            className="px-4 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e04812] text-white font-bold text-xs shrink-0 transition-colors cursor-pointer"
          >
            Subscribe Now — ₹{STOQO_MONTHLY_PRICE_INR}/mo
          </button>
        </div>
      )}

      {/* Existing Paid Customer Protection Notice */}
      {isLegacyCustomerPricing && (
        <div className="bg-amber-50/90 border border-amber-200 rounded-xl p-4 flex items-start gap-3 text-xs text-amber-950">
          <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-bold">Active Paid Subscription Preserved</p>
            <p className="text-amber-800">
              Your existing paid subscription cycle (₹{existingAmount}) remains active through{' '}
              <strong>{formattedRenewalDate}</strong>. Future monthly renewals are billed at{' '}
              <strong>STOQO PROFESSIONAL ₹{STOQO_MONTHLY_PRICE_INR} / month</strong> only upon
              verified payment.
            </p>
          </div>
        </div>
      )}

      {/* Main Pricing Card — STOQO PROFESSIONAL ₹699 / month */}
      <div className="max-w-3xl mx-auto pt-2">
        <div className="bg-stone-950 text-white rounded-2xl border border-stone-800 p-6 sm:p-8 shadow-xl relative overflow-hidden space-y-6">
          <div className="absolute top-0 right-0 bg-[#FF5A1F] text-white font-black text-[10px] uppercase tracking-wider px-3.5 py-1.5 rounded-bl-xl">
            Professional Monthly
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-stone-800">
            <div className="space-y-1.5">
              <StoqoLogo variant="compact" theme="dark" size="md" showTagline={true} />
              <h2 className="text-lg sm:text-xl font-black tracking-wide text-white uppercase pt-2">
                STOQO PROFESSIONAL
              </h2>
              <p className="text-xs font-semibold text-[#FF7A29]">
                Smart Stock. Smarter Business.
              </p>
            </div>

            <div className="sm:text-right bg-stone-900/90 border border-stone-800 px-5 py-4 rounded-xl">
              <div className="flex items-baseline sm:justify-end gap-1">
                <span className="text-3xl sm:text-4xl font-black text-white">
                  ₹{STOQO_MONTHLY_PRICE_INR}
                </span>
                <span className="text-xs text-stone-300 font-semibold">/ month</span>
              </div>
              <p className="text-[11px] text-stone-400 mt-1">
                Currency: {STOQO_MONTHLY_CURRENCY} •{' '}
                {STOQO_MONTHLY_AMOUNT_PAISE.toLocaleString('en-IN')} paise • Renews every month
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs text-stone-200">
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Unlimited Inventory SKUs &amp; Store Items</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Weighted Average Costing (WAC) Engine</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Purchase Price Hike Guard &amp; Alerts</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Official WhatsApp Business PO Dispatch</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Multi-Role Staff Access (Owner, Manager, Storekeeper)</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>AI Store Assistant &amp; 15-Day Purchase Planner</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Vendor Ledger, Payments &amp; Invoice Reconciliation</span>
            </div>
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <span>Petpooja / eZee POS Integration &amp; Audit Trail</span>
            </div>
          </div>

          <div className="pt-4 border-t border-stone-800 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2 text-xs text-stone-400">
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>
                {STOQO_FREE_TRIAL_DAYS}-day free trial for new stores • Secure Razorpay verification
              </span>
            </div>

            <button
              id="activate-stoqo-pro-btn"
              type="button"
              onClick={handleOpenCheckout}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-[#FF5A1F] hover:bg-[#e04812] text-white text-xs font-bold uppercase tracking-wider transition-colors shadow-md cursor-pointer"
            >
              {entitlement.isPaidActive
                ? `Renew STOQO Professional (₹${STOQO_MONTHLY_PRICE_INR} / month)`
                : `Subscribe Now — ₹${STOQO_MONTHLY_PRICE_INR} / month`}
            </button>
          </div>
        </div>
      </div>

      {/* Subscription Lifecycle & Payment Details Table */}
      <div className="max-w-3xl mx-auto bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
        <div className="flex items-center justify-between border-b border-stone-100 pb-3">
          <div className="flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-stone-700" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-900">
              Subscription Lifecycle &amp; Billing Summary
            </h3>
          </div>
          <span className="text-[11px] text-stone-500">
            Tenant ID: <code className="font-mono text-stone-700">{activeRestaurant?.id}</code>
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80">
            <span className="text-[10px] font-semibold uppercase text-stone-400 block">
              Plan &amp; Billing Cycle
            </span>
            <p className="font-bold text-stone-900 mt-1">STOQO PROFESSIONAL</p>
            <p className="text-stone-600 mt-0.5">
              ₹{STOQO_MONTHLY_PRICE_INR} / month ({STOQO_MONTHLY_CURRENCY} •{' '}
              {STOQO_MONTHLY_AMOUNT_PAISE.toLocaleString('en-IN')} paise)
            </p>
          </div>

          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80">
            <span className="text-[10px] font-semibold uppercase text-stone-400 block">
              Current Status &amp; Countdown
            </span>
            <div className="mt-1 flex items-center gap-2">
              <Badge variant={statusBadgeVariant(lifecycleStatus)} size="sm">
                {lifecycleStatus}
              </Badge>
            </div>
            <p className="text-stone-700 font-semibold text-[11px] mt-1">
              {entitlement.countdownLabel}
            </p>
          </div>

          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80">
            <span className="text-[10px] font-semibold uppercase text-stone-400 block">
              {entitlement.isPaidActive ? 'Next Renewal Date (IST)' : 'Trial Expiry Date (IST)'}
            </span>
            <p className="font-bold text-stone-900 mt-1 flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-amber-600" />
              {formattedRenewalDate}
            </p>
            <p className="text-stone-500 text-[11px] mt-0.5">
              {subscriptionDoc?.lastVerifiedPaymentAt
                ? `Last verified: ${formatDateInIST(subscriptionDoc.lastVerifiedPaymentAt)}`
                : `Trial started: ${entitlement.formattedTrialStartIst}`}
            </p>
          </div>
        </div>

        {gatewayStatus?.legacyPlan799Detected && (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2">
            <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span>
              Checkout uses server-verified ₹{STOQO_MONTHLY_PRICE_INR} (69,900 paise) Razorpay
              Orders. Configure <code className="font-mono">RAZORPAY_PLAN_ID_MONTHLY_699</code> on
              the server to enable ₹699 recurring subscriptions.
            </span>
          </div>
        )}
      </div>

      {/* Checkout & Payment Confirmation Modal */}
      <Modal
        isOpen={isCheckoutOpen}
        onClose={() => setIsCheckoutOpen(false)}
        title={
          paymentSuccess
            ? 'Payment Confirmed — STOQO PROFESSIONAL'
            : 'STOQO PROFESSIONAL Checkout'
        }
        subtitle={`Smart Stock. Smarter Business. • ₹${STOQO_MONTHLY_PRICE_INR} / month`}
        maxWidth="md"
      >
        {paymentSuccess && verifiedPaymentData ? (
          /* Payment Confirmation Screen */
          <div className="space-y-4">
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-center space-y-1.5">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <h4 className="text-sm font-black text-emerald-950 uppercase tracking-wide">
                STOQO PROFESSIONAL Activated
              </h4>
              <p className="text-xs text-emerald-800 font-semibold">
                ₹{STOQO_MONTHLY_PRICE_INR} / month • Smart Stock. Smarter Business.
              </p>
            </div>

            <div className="p-4 bg-stone-50 rounded-xl border border-stone-200 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-stone-500">Product &amp; Plan:</span>
                <span className="font-bold text-stone-900">STOQO PROFESSIONAL (Monthly)</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Verified Amount Paid:</span>
                <span className="font-bold text-emerald-700">
                  ₹{verifiedPaymentData.amount} / month ({verifiedPaymentData.amountInPaise} paise{' '}
                  {verifiedPaymentData.currency})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Razorpay Payment ID:</span>
                <span className="font-mono text-stone-800">{verifiedPaymentData.paymentId}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Subscription Status:</span>
                <Badge variant="success" size="sm">
                  ACTIVE
                </Badge>
              </div>
              <div className="flex justify-between pt-2 border-t border-stone-200">
                <span className="text-stone-600 font-semibold">Next Monthly Renewal (IST):</span>
                <span className="font-bold text-stone-900">
                  {formatDateInIST(verifiedPaymentData.currentPeriodEnd)}
                </span>
              </div>
            </div>

            <button
              id="close-payment-confirmation-btn"
              type="button"
              onClick={() => {
                setIsCheckoutOpen(false);
                setPaymentSuccess(false);
              }}
              className="w-full py-2.5 bg-stone-900 hover:bg-stone-800 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
            >
              Done
            </button>
          </div>
        ) : (
          /* Checkout Screen */
          <div className="space-y-4">
            <div className="p-4 bg-stone-950 text-white rounded-xl border border-stone-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black tracking-wider uppercase text-[#FF7A29]">
                  STOQO PROFESSIONAL
                </span>
                <span className="text-[11px] bg-stone-800 text-stone-200 px-2 py-0.5 rounded font-semibold">
                  Monthly Billing
                </span>
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-2xl font-black text-white">
                  ₹{STOQO_MONTHLY_PRICE_INR}
                </span>
                <span className="text-xs text-stone-300 font-medium">/ month</span>
              </div>
              <p className="text-[11px] text-stone-400">Smart Stock. Smarter Business.</p>
            </div>

            <div className="p-4 bg-stone-50 rounded-xl border border-stone-200 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-stone-600">Restaurant Tenant:</span>
                <span className="font-bold text-stone-900">{activeRestaurant?.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-600">Plan:</span>
                <span className="font-bold text-stone-900">Professional Monthly</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-600">Billing Cycle &amp; Renewal:</span>
                <span className="font-semibold text-stone-800">Monthly (Every month)</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-600">Currency &amp; Paise:</span>
                <span className="font-mono text-stone-700">
                  {STOQO_MONTHLY_CURRENCY} ({STOQO_MONTHLY_AMOUNT_PAISE} paise)
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-stone-200">
                <span className="text-stone-900 font-bold">Total Payable Today:</span>
                <span className="text-sm font-black text-stone-900">
                  ₹{STOQO_MONTHLY_PRICE_INR} / month
                </span>
              </div>
            </div>

            {isLegacyCustomerPricing && (
              <label className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-950 cursor-pointer">
                <input
                  type="checkbox"
                  checked={consentGiven}
                  onChange={(e) => setConsentGiven(e.target.checked)}
                  className="mt-0.5 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                />
                <span>
                  I acknowledge and consent to renewing my subscription at the{' '}
                  <strong>STOQO PROFESSIONAL ₹{STOQO_MONTHLY_PRICE_INR} / month</strong> rate.
                </span>
              </label>
            )}

            {errorMessage && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">Payment Gateway Notice: </span>
                  {errorMessage}
                </div>
              </div>
            )}

            <button
              id="confirm-upgrade-pay-btn"
              type="button"
              onClick={handleInitiateUpgrade}
              disabled={processing}
              className="w-full py-2.5 bg-[#FF5A1F] hover:bg-[#e04812] text-white rounded-lg text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
            >
              {processing
                ? 'Verifying with Razorpay Server...'
                : `Proceed to Secure Razorpay Payment (₹${STOQO_MONTHLY_PRICE_INR} / month)`}
            </button>
          </div>
        )}
      </Modal>
    </div>
  );
};
