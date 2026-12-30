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
  RefreshCw,
  Repeat,
  XCircle,
  History,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { Modal } from '../components/common/Modal';
import { Badge } from '../components/common/Badge';
import { StoqoLogo } from '../components/brand/StoqoLogo';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_FREE_TRIAL_DAYS,
  STOQO_SUBSCRIPTION_VALIDITY_DAYS,
  DEFAULT_SUBSCRIPTION_GRACE_PERIOD_DAYS,
  STOQO_MONTHLY_CURRENCY,
  formatDateInIST,
  type LifecycleStatus,
} from '../utils/subscriptionEntitlement';
import {
  startStoqoSubscriptionCheckout,
  cancelStoqoRecurringSubscription,
  syncStoqoSubscriptionEntitlement,
  type VerifiedPaymentResult,
} from '../services/subscriptionCheckoutService';

export const SubscriptionView: React.FC = () => {
  const {
    activeRestaurant,
    activeRestaurantId,
    activeRole,
    user,
    userProfile,
    subscription: subscriptionDoc,
    entitlement,
  } = useAuth();

  const [gatewayStatus, setGatewayStatus] = useState<{
    gatewayConfigured: boolean;
    recurringPlanConfigured: boolean;
    webhookConfigured: boolean;
    razorpayPlanId: string | null;
    legacyPlan799Detected: boolean;
    validityDays: number;
    gracePeriodDays: number;
  } | null>(null);

  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [paymentSuccess, setPaymentSuccess] = useState(false);
  const [pendingVerification, setPendingVerification] = useState<VerifiedPaymentResult | null>(
    null
  );
  const [verifiedPaymentData, setVerifiedPaymentData] = useState<VerifiedPaymentResult | null>(
    null
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [consentGiven, setConsentGiven] = useState(false);

  // Manage Subscription actions
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [manageFeedback, setManageFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  // Fetch server-side payment gateway readiness
  useEffect(() => {
    fetch('/api/subscription/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setGatewayStatus({
            gatewayConfigured: Boolean(data.gatewayConfigured),
            recurringPlanConfigured: Boolean(data.recurringPlanConfigured),
            webhookConfigured: Boolean(data.webhookConfigured),
            razorpayPlanId: data.razorpayPlanId || null,
            legacyPlan799Detected: Boolean(data.legacyPlan799Detected),
            validityDays: Number(data.validityDays) || STOQO_SUBSCRIPTION_VALIDITY_DAYS,
            gracePeriodDays:
              typeof data.gracePeriodDays === 'number'
                ? data.gracePeriodDays
                : DEFAULT_SUBSCRIPTION_GRACE_PERIOD_DAYS,
          });
        }
      })
      .catch(() => {
        // Non-fatal
      });
  }, []);

  const isOwner = activeRole === 'OWNER' || activeRestaurant?.ownerUid === user?.uid;
  const legacySub = (activeRestaurant as any)?.subscription;
  const lifecycleStatus = entitlement.status;
  const existingAmount = subscriptionDoc?.amount ?? legacySub?.amount ?? STOQO_MONTHLY_PRICE_INR;
  const isLegacyCustomerPricing =
    entitlement.isPaidActive && existingAmount !== STOQO_MONTHLY_PRICE_INR;
  const isAlreadySubscribed = entitlement.isPaidActive && !subscriptionDoc?.cancelAtPeriodEnd;
  const isTrialAutoPayScheduled = entitlement.isTrialActive && entitlement.autoPayAuthorized;
  const canSubscribeNow = !isAlreadySubscribed && !isTrialAutoPayScheduled;

  const formattedRenewalDate = entitlement.formattedExpiryIst;
  const validityDays = gatewayStatus?.validityDays ?? subscriptionDoc?.validityDays ?? STOQO_SUBSCRIPTION_VALIDITY_DAYS;
  const configuredGraceDays =
    gatewayStatus?.gracePeriodDays ??
    entitlement.gracePeriodDays ??
    DEFAULT_SUBSCRIPTION_GRACE_PERIOD_DAYS;
  const paymentHistory = Array.isArray(subscriptionDoc?.paymentHistory)
    ? [...subscriptionDoc.paymentHistory].sort(
        (a, b) => new Date(b.recordedAt || 0).getTime() - new Date(a.recordedAt || 0).getTime()
      )
    : [];

  const statusBadgeVariant = (status: LifecycleStatus) => {
    switch (status) {
      case 'ACTIVE':
        return 'success';
      case 'TRIAL':
      case 'PENDING':
        return 'warning';
      case 'PAYMENT_FAILED':
      case 'HALTED':
      case 'EXPIRED':
        return 'danger';
      case 'PAUSED':
      case 'CANCELLED':
      default:
        return 'neutral';
    }
  };

  const handleOpenCheckout = () => {
    if (!canSubscribeNow || processing) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setPaymentSuccess(false);
    setPendingVerification(null);
    setVerifiedPaymentData(null);
    setConsentGiven(false);
    setIsCheckoutOpen(true);
  };

  const handleInitiateRecurringSubscription = async () => {
    if (!activeRestaurantId || processing) return;
    if (!consentGiven) {
      setErrorMessage(
        `Please check the box confirming your consent to automatic recurring billing of ₹${STOQO_MONTHLY_PRICE_INR}/month before continuing.`
      );
      return;
    }

    setErrorMessage(null);
    setPendingVerification(null);
    await startStoqoSubscriptionCheckout({
      restaurantId: activeRestaurantId,
      existingSubscription: subscriptionDoc,
      recurringConsent: consentGiven,
      user,
      userProfile,
      onProcessingChange: setProcessing,
      onStatusMessage: setStatusMessage,
      onError: (msg) => setErrorMessage(msg),
      onPendingVerification: (result) => {
        setPendingVerification(result);
      },
      onVerifiedSuccess: (result) => {
        setVerifiedPaymentData(result);
        setPaymentSuccess(true);
      },
    });
  };

  const handleConfirmCancel = async () => {
    if (!activeRestaurantId || cancelling) return;
    setCancelling(true);
    setManageFeedback(null);
    try {
      const res = await cancelStoqoRecurringSubscription({
        restaurantId: activeRestaurantId,
        user,
        userProfile,
      });
      setManageFeedback({
        type: res.ok ? 'success' : 'error',
        text: res.message,
      });
      if (res.ok) {
        setConfirmCancelOpen(false);
      }
    } finally {
      setCancelling(false);
    }
  };

  const handleRefreshBillingStatus = async () => {
    if (!activeRestaurantId || syncing) return;
    setSyncing(true);
    setManageFeedback(null);
    try {
      const res = await syncStoqoSubscriptionEntitlement({
        restaurantId: activeRestaurantId,
        user,
        existingSubscription: subscriptionDoc,
      });
      setManageFeedback({
        type: res.ok ? (res.synced ? 'success' : 'info') : 'error',
        text: res.message || 'Billing status refreshed.',
      });
    } finally {
      setSyncing(false);
    }
  };

  const primaryCtaLabel = () => {
    if (isAlreadySubscribed) {
      return `Active Recurring Plan (₹${STOQO_MONTHLY_PRICE_INR}/mo)`;
    }
    if (isTrialAutoPayScheduled) {
      return `Auto-Pay Scheduled for ${formatDateInIST(entitlement.nextChargeAt || entitlement.trialEndDate)}`;
    }
    if (entitlement.isTrialActive) {
      return `Subscribe Now — ₹${STOQO_MONTHLY_PRICE_INR}/mo After Trial`;
    }
    if (
      lifecycleStatus === 'HALTED' ||
      lifecycleStatus === 'PAYMENT_FAILED' ||
      lifecycleStatus === 'PAUSED'
    ) {
      return `Restart Subscription — ₹${STOQO_MONTHLY_PRICE_INR}/month`;
    }
    return `Subscribe Now — ₹${STOQO_MONTHLY_PRICE_INR} / month`;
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
            {entitlement.autoPayAuthorized && (
              <Badge variant="success" size="sm">
                Auto-Pay Active
              </Badge>
            )}
          </div>
          <p className="text-xs text-stone-500 mt-1">
            Plan:{' '}
            <strong className="text-stone-800 font-semibold">
              STOQO PROFESSIONAL (₹{STOQO_MONTHLY_PRICE_INR} / {validityDays} days — Auto-Renewing)
            </strong>{' '}
            •{' '}
            {entitlement.isInGracePeriod
              ? 'Grace Period Ends:'
              : entitlement.isPaidActive
              ? subscriptionDoc?.cancelAtPeriodEnd
                ? 'Access Ends:'
                : 'Next Renewal Date:'
              : '14-Day Trial Expires:'}{' '}
            <strong className="text-stone-800 font-semibold">
              {entitlement.isInGracePeriod && entitlement.gracePeriodEndsAt
                ? formatDateInIST(entitlement.gracePeriodEndsAt)
                : formattedRenewalDate}
            </strong>
            {!entitlement.isInGracePeriod && entitlement.formattedExpiryDateTimeIst !== 'N/A' && (
              <span className="text-stone-400"> ({entitlement.formattedExpiryDateTimeIst})</span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            id="refresh-sub-status-btn"
            type="button"
            onClick={handleRefreshBillingStatus}
            disabled={syncing}
            className="flex items-center gap-1.5 px-3 py-2 border border-stone-300 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing...' : 'Refresh Status'}</span>
          </button>

          {isOwner && canSubscribeNow && (
            <button
              id="upgrade-sub-btn"
              type="button"
              onClick={handleOpenCheckout}
              disabled={processing}
              className="flex items-center gap-1.5 px-4 py-2 bg-[#FF5A1F] hover:bg-[#e04812] text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              <span>{primaryCtaLabel()}</span>
            </button>
          )}
        </div>
      </div>

      {/* Live 14-Day Free Trial Countdown Banner */}
      {entitlement.isTrialActive && (
        <div
          className={`rounded-xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
            isTrialAutoPayScheduled
              ? 'bg-emerald-50/90 border-emerald-200 text-emerald-950'
              : entitlement.remainingDays <= 3
              ? 'bg-rose-50 border-rose-200 text-rose-950'
              : 'bg-amber-50/90 border-amber-200 text-amber-950'
          }`}
        >
          <div className="flex items-start gap-3">
            {isTrialAutoPayScheduled ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
            ) : (
              <Clock
                className={`w-4 h-4 shrink-0 mt-0.5 ${
                  entitlement.remainingDays <= 3 ? 'text-rose-600' : 'text-amber-700'
                }`}
              />
            )}
            <div className="space-y-0.5">
              <p className="font-bold">
                {STOQO_FREE_TRIAL_DAYS}-Day Free Trial — {entitlement.countdownLabel}
                {isTrialAutoPayScheduled && ' • Auto-Pay Scheduled'}
              </p>
              {isTrialAutoPayScheduled ? (
                <p className="text-emerald-800">
                  Recurring billing is authorized. Your 14-day free trial continues uninterrupted
                  until <strong>{entitlement.formattedExpiryDateTimeIst}</strong>, after which{' '}
                  <strong>₹{STOQO_MONTHLY_PRICE_INR}/month</strong> will be charged automatically
                  via Razorpay.
                </p>
              ) : (
                <p className={entitlement.remainingDays <= 3 ? 'text-rose-800' : 'text-amber-800'}>
                  Trial started on <strong>{entitlement.formattedTrialStartIst}</strong> and expires
                  on <strong>{entitlement.formattedExpiryDateTimeIst}</strong>. Authorize recurring
                  monthly billing (<strong>₹{STOQO_MONTHLY_PRICE_INR}/month</strong> after your
                  trial ends) to avoid service interruption.
                </p>
              )}
            </div>
          </div>

          {isOwner && !isTrialAutoPayScheduled && (
            <button
              type="button"
              onClick={handleOpenCheckout}
              disabled={processing}
              className="px-4 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e04812] text-white font-bold text-xs shrink-0 transition-colors disabled:opacity-50 cursor-pointer"
            >
              Subscribe — ₹{STOQO_MONTHLY_PRICE_INR}/mo After Trial
            </button>
          )}
        </div>
      )}

      {/* Active Grace Period Banner (Renewal Payment Pending / Failed) */}
      {entitlement.isInGracePeriod && (
        <div
          id="grace-period-banner"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-bold">
                Renewal Payment {lifecycleStatus === 'PENDING' ? 'Pending' : 'Failed'} — Grace
                Period Active ({entitlement.graceDaysRemaining}{' '}
                {entitlement.graceDaysRemaining === 1 ? 'day' : 'days'} remaining)
              </p>
              <p className="text-amber-900">
                Your store remains unlocked until{' '}
                <strong>
                  {entitlement.gracePeriodEndsAt
                    ? formatDateInIST(entitlement.gracePeriodEndsAt)
                    : 'end of grace window'}
                </strong>{' '}
                ({entitlement.gracePeriodDays}-day grace period). Please complete or re-authorize
                your ₹{STOQO_MONTHLY_PRICE_INR} / {validityDays}-day recurring payment to avoid
                interruption.
              </p>
            </div>
          </div>
          {isOwner && (
            <button
              type="button"
              onClick={handleOpenCheckout}
              disabled={processing}
              className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs shrink-0 transition-colors disabled:opacity-50 cursor-pointer"
            >
              Retry ₹{STOQO_MONTHLY_PRICE_INR} / {validityDays} Days
            </button>
          )}
        </div>
      )}

      {/* Halted / Failed / Pending / Paused Alert Banner (when NOT already shown in Grace Banner) */}
      {!entitlement.isInGracePeriod &&
        (lifecycleStatus === 'PAYMENT_FAILED' ||
          lifecycleStatus === 'HALTED' ||
          lifecycleStatus === 'PAUSED' ||
          lifecycleStatus === 'PENDING') && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-rose-950">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold">
                  {lifecycleStatus === 'PENDING'
                    ? 'Recurring Payment Verification Pending'
                    : lifecycleStatus === 'HALTED'
                    ? 'Recurring Subscription Halted'
                    : lifecycleStatus === 'PAUSED'
                    ? 'Recurring Subscription Paused'
                    : 'Subscription Payment Failed'}
                </p>
                <p className="text-rose-800">
                  {subscriptionDoc?.lastError ||
                    `Your store inventory and historical records are safely preserved. Authorize recurring billing at ₹${STOQO_MONTHLY_PRICE_INR} every ${validityDays} days to restore uninterrupted access.`}
                </p>
              </div>
            </div>
            {isOwner && (
              <button
                type="button"
                onClick={handleOpenCheckout}
                disabled={processing}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs shrink-0 transition-colors disabled:opacity-50 cursor-pointer"
              >
                Authorize ₹{STOQO_MONTHLY_PRICE_INR} / {validityDays}d
              </button>
            )}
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
            Auto-Renews Every {validityDays} Days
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
                <span className="text-xs text-stone-300 font-semibold">/ {validityDays} days</span>
              </div>
              <p className="text-[11px] text-stone-400 mt-1">
                Auto-renews every {validityDays} days • {configuredGraceDays}-day grace period •
                Cancel anytime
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
                {STOQO_FREE_TRIAL_DAYS}-day free trial for new stores • Secure Razorpay Auto-Pay
              </span>
            </div>

            {isOwner ? (
              <button
                id="activate-stoqo-pro-btn"
                type="button"
                onClick={handleOpenCheckout}
                disabled={!canSubscribeNow || processing}
                className="w-full sm:w-auto px-6 py-3 rounded-xl bg-[#FF5A1F] hover:bg-[#e04812] text-white text-xs font-bold uppercase tracking-wider transition-colors shadow-md disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
              >
                {primaryCtaLabel()}
              </button>
            ) : (
              <span className="text-[11px] text-amber-300 font-semibold">
                Owner permission required to manage billing
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Manage Subscription & Recurring Billing Summary */}
      <div className="max-w-3xl mx-auto bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-stone-100 pb-3">
          <div className="flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-stone-700" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-900">
              Manage Subscription &amp; Recurring Billing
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
            <p className="text-stone-600 mt-0.5 flex items-center gap-1">
              <Repeat className="w-3 h-3 text-[#FF5A1F] shrink-0" />
              <span>₹{STOQO_MONTHLY_PRICE_INR} / month (Recurring)</span>
            </p>
          </div>

          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80">
            <span className="text-[10px] font-semibold uppercase text-stone-400 block">
              Subscription &amp; Auto-Pay Status
            </span>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <Badge variant={statusBadgeVariant(lifecycleStatus)} size="sm">
                {lifecycleStatus}
              </Badge>
              {subscriptionDoc?.razorpaySubscriptionStatus && (
                <span className="text-[10px] font-mono text-stone-500 uppercase">
                  ({subscriptionDoc.razorpaySubscriptionStatus})
                </span>
              )}
            </div>
            <p className="text-stone-700 font-semibold text-[11px] mt-1">
              {entitlement.countdownLabel}
            </p>
          </div>

          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80">
            <span className="text-[10px] font-semibold uppercase text-stone-400 block">
              {entitlement.isPaidActive
                ? subscriptionDoc?.cancelAtPeriodEnd
                  ? 'Access Ends On (IST)'
                  : 'Next Auto-Charge (IST)'
                : isTrialAutoPayScheduled
                ? 'First ₹699 Auto-Charge (IST)'
                : 'Trial Expiry Date (IST)'}
            </span>
            <p className="font-bold text-stone-900 mt-1 flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-amber-600" />
              {entitlement.isPaidActive
                ? formattedRenewalDate
                : isTrialAutoPayScheduled
                ? formatDateInIST(entitlement.nextChargeAt || entitlement.trialEndDate)
                : formattedRenewalDate}
            </p>
            <p className="text-stone-500 text-[11px] mt-0.5">
              {subscriptionDoc?.lastVerifiedPaymentAt
                ? `Last verified: ${formatDateInIST(subscriptionDoc.lastVerifiedPaymentAt)}`
                : `Trial started: ${entitlement.formattedTrialStartIst}`}
            </p>
          </div>
        </div>

        {/* Razorpay Subscription Identifiers & Cancellation Controls */}
        {(subscriptionDoc?.razorpaySubscriptionId || subscriptionDoc?.razorpayPaymentId) && (
          <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200/80 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
            {subscriptionDoc.razorpaySubscriptionId && (
              <div>
                <span className="text-stone-500">Razorpay Subscription ID: </span>
                <code className="font-mono text-stone-800 font-semibold">
                  {subscriptionDoc.razorpaySubscriptionId}
                </code>
              </div>
            )}
            {subscriptionDoc.razorpayPaymentId && (
              <div>
                <span className="text-stone-500">Last Verified Payment ID: </span>
                <code className="font-mono text-stone-800 font-semibold">
                  {subscriptionDoc.razorpayPaymentId}
                </code>
              </div>
            )}
          </div>
        )}

        {manageFeedback && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
              manageFeedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : manageFeedback.type === 'error'
                ? 'bg-rose-50 border-rose-200 text-rose-800'
                : 'bg-stone-50 border-stone-200 text-stone-700'
            }`}
          >
            <Info className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{manageFeedback.text}</span>
          </div>
        )}

        {/* Real Razorpay Cancellation Control */}
        {isOwner &&
          (isAlreadySubscribed || isTrialAutoPayScheduled) &&
          !subscriptionDoc?.cancelAtPeriodEnd && (
            <div className="pt-3 border-t border-stone-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <p className="text-[11px] text-stone-500">
                {isTrialAutoPayScheduled
                  ? 'Cancel scheduled auto-pay anytime before your 14-day trial ends to avoid being charged.'
                  : `Need to stop automatic ₹${STOQO_MONTHLY_PRICE_INR} / ${validityDays}-day renewals? You keep full access until ${formattedRenewalDate}, and your payment history & inventory data are preserved.`}
              </p>

              {!confirmCancelOpen ? (
                <button
                  id="cancel-sub-btn"
                  type="button"
                  onClick={() => {
                    setManageFeedback(null);
                    setConfirmCancelOpen(true);
                  }}
                  className="px-3.5 py-2 border border-stone-300 hover:border-rose-300 hover:bg-rose-50 text-stone-700 hover:text-rose-700 rounded-lg text-xs font-semibold transition-colors shrink-0 cursor-pointer"
                >
                  {isTrialAutoPayScheduled ? 'Cancel Scheduled Auto-Pay' : 'Cancel Auto-Renewal'}
                </button>
              ) : (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfirmCancelOpen(false)}
                    disabled={cancelling}
                    className="px-3 py-1.5 border border-stone-300 text-stone-700 rounded-lg text-xs font-semibold hover:bg-stone-50 cursor-pointer"
                  >
                    Keep Plan
                  </button>
                  <button
                    id="confirm-cancel-sub-btn"
                    type="button"
                    onClick={handleConfirmCancel}
                    disabled={cancelling}
                    className="flex items-center gap-1 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>{cancelling ? 'Cancelling...' : 'Confirm Cancel'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

        {gatewayStatus && !gatewayStatus.recurringPlanConfigured && (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2">
            <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span>
              Server recurring plan <code className="font-mono">RAZORPAY_PLAN_ID_MONTHLY_699</code>{' '}
              is required on the server to initiate automatic ₹{STOQO_MONTHLY_PRICE_INR} /{' '}
              {validityDays}-day Razorpay subscriptions.
            </span>
          </div>
        )}
      </div>

      {/* Preserved Payment & Renewal History */}
      <div className="max-w-3xl mx-auto bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-stone-100 pb-3">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-stone-700" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-900">
              Payment &amp; Renewal History
            </h3>
          </div>
          <span className="text-[11px] text-stone-500">
            History is always preserved, even after cancelling auto-renewal
          </span>
        </div>

        {paymentHistory.length === 0 ? (
          <p className="text-xs text-stone-500 py-4 text-center">
            No subscription payment records yet. Verified payments and renewal attempts appear here
            automatically.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-stone-200 text-[10px] uppercase tracking-wider text-stone-400">
                  <th className="py-2 pr-3 font-semibold">Date (IST)</th>
                  <th className="py-2 pr-3 font-semibold">Payment ID</th>
                  <th className="py-2 pr-3 font-semibold">Amount</th>
                  <th className="py-2 pr-3 font-semibold">Validity Period</th>
                  <th className="py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {paymentHistory.map((entry, idx) => (
                  <tr key={`${entry.paymentId}-${entry.status}-${idx}`}>
                    <td className="py-2.5 pr-3 text-stone-700 whitespace-nowrap">
                      {formatDateInIST(entry.recordedAt)}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-stone-800 whitespace-nowrap">
                      {entry.paymentId}
                    </td>
                    <td className="py-2.5 pr-3 font-semibold text-stone-900 whitespace-nowrap">
                      ₹{entry.amount} {entry.currency || STOQO_MONTHLY_CURRENCY}
                    </td>
                    <td className="py-2.5 pr-3 text-stone-600 whitespace-nowrap">
                      {entry.periodEnd ? `Until ${formatDateInIST(entry.periodEnd)}` : '—'}
                    </td>
                    <td className="py-2.5 whitespace-nowrap">
                      <Badge
                        variant={
                          entry.status === 'CAPTURED' || entry.status === 'MANUAL'
                            ? 'success'
                            : entry.status === 'FAILED'
                            ? 'danger'
                            : 'warning'
                        }
                        size="sm"
                      >
                        {entry.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recurring Subscription Checkout & Verification Modal */}
      <Modal
        isOpen={isCheckoutOpen}
        onClose={() => {
          if (!processing) setIsCheckoutOpen(false);
        }}
        title={
          paymentSuccess
            ? verifiedPaymentData?.isDeferredTrialStart
              ? 'Recurring Auto-Pay Scheduled — STOQO PROFESSIONAL'
              : 'Subscription Activated — STOQO PROFESSIONAL'
            : pendingVerification
            ? 'Payment Verification Pending'
            : 'Subscribe to STOQO PROFESSIONAL'
        }
        subtitle={`Smart Stock. Smarter Business. • ₹${STOQO_MONTHLY_PRICE_INR} / month`}
        maxWidth="md"
      >
        {paymentSuccess && verifiedPaymentData ? (
          /* Verified Success Confirmation Screen */
          <div className="space-y-4">
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-center space-y-1.5">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <h4 className="text-sm font-black text-emerald-950 uppercase tracking-wide">
                {verifiedPaymentData.isDeferredTrialStart
                  ? 'Auto-Pay Authorized (14-Day Trial Active)'
                  : 'STOQO PROFESSIONAL Activated'}
              </h4>
              <p className="text-xs text-emerald-800 font-semibold">
                {verifiedPaymentData.isDeferredTrialStart
                  ? `₹${STOQO_MONTHLY_PRICE_INR}/month starts automatically after your trial ends on ${formatDateInIST(
                      verifiedPaymentData.nextChargeAt || verifiedPaymentData.currentPeriodEnd
                    )}`
                  : `₹${STOQO_MONTHLY_PRICE_INR} / month • Automatic monthly renewal enabled`}
              </p>
            </div>

            <div className="p-4 bg-stone-50 rounded-xl border border-stone-200 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-stone-500">Product &amp; Plan:</span>
                <span className="font-bold text-stone-900">STOQO PROFESSIONAL (Monthly)</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Recurring Rate:</span>
                <span className="font-bold text-emerald-700">
                  ₹{verifiedPaymentData.amount} / month ({verifiedPaymentData.currency})
                </span>
              </div>
              {verifiedPaymentData.subscriptionId && (
                <div className="flex justify-between">
                  <span className="text-stone-500">Subscription ID:</span>
                  <span className="font-mono text-stone-800">
                    {verifiedPaymentData.subscriptionId}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-stone-500">Razorpay Payment ID:</span>
                <span className="font-mono text-stone-800">{verifiedPaymentData.paymentId}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Status:</span>
                <Badge variant="success" size="sm">
                  {verifiedPaymentData.isDeferredTrialStart ? 'AUTO-PAY SCHEDULED' : 'ACTIVE'}
                </Badge>
              </div>
              <div className="flex justify-between pt-2 border-t border-stone-200">
                <span className="text-stone-600 font-semibold">
                  {verifiedPaymentData.isDeferredTrialStart
                    ? 'First Automatic Billing (IST):'
                    : 'Next Monthly Renewal (IST):'}
                </span>
                <span className="font-bold text-stone-900">
                  {formatDateInIST(
                    verifiedPaymentData.nextChargeAt || verifiedPaymentData.currentPeriodEnd
                  )}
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
        ) : pendingVerification ? (
          /* Pending Bank/Razorpay Capture State (Never unlocks prematurely) */
          <div className="space-y-4">
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-center space-y-1.5">
              <Clock className="w-8 h-8 text-amber-600 mx-auto" />
              <h4 className="text-sm font-black text-amber-950 uppercase tracking-wide">
                Awaiting Razorpay Charge Confirmation
              </h4>
              <p className="text-xs text-amber-900">
                {pendingVerification.message ||
                  'Your recurring mandate was authorized. Paid access unlocks automatically as soon as Razorpay confirms the ₹699 payment.'}
              </p>
            </div>

            {pendingVerification.subscriptionId && (
              <div className="p-3 bg-stone-50 rounded-lg border border-stone-200 text-xs flex justify-between">
                <span className="text-stone-500">Subscription ID:</span>
                <span className="font-mono text-stone-800">
                  {pendingVerification.subscriptionId}
                </span>
              </div>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleRefreshBillingStatus}
                disabled={syncing}
                className="flex-1 py-2.5 bg-[#FF5A1F] hover:bg-[#e04812] text-white rounded-lg text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
              >
                {syncing ? 'Checking Status...' : 'Check Activation Status'}
              </button>
              <button
                type="button"
                onClick={() => setIsCheckoutOpen(false)}
                className="px-4 py-2.5 border border-stone-300 text-stone-700 rounded-lg text-xs font-bold hover:bg-stone-50 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        ) : (
          /* Recurring Subscription Checkout Screen */
          <div className="space-y-4">
            <div className="p-4 bg-stone-950 text-white rounded-xl border border-stone-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black tracking-wider uppercase text-[#FF7A29]">
                  STOQO PROFESSIONAL
                </span>
                <span className="text-[11px] bg-stone-800 text-stone-200 px-2 py-0.5 rounded font-semibold">
                  Automatic Monthly
                </span>
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-2xl font-black text-white">
                  ₹{STOQO_MONTHLY_PRICE_INR}
                </span>
                <span className="text-xs text-stone-300 font-medium">/ month</span>
              </div>
              <p className="text-[11px] text-stone-400">
                {entitlement.isTrialActive
                  ? `Your ${STOQO_FREE_TRIAL_DAYS}-day free trial continues until ${entitlement.formattedExpiryIst}. First ₹${STOQO_MONTHLY_PRICE_INR} charge occurs automatically after your trial ends.`
                  : 'Billed today and renews automatically every month via Razorpay. Cancel anytime.'}
              </p>
            </div>

            <div className="p-4 bg-stone-50 rounded-xl border border-stone-200 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-stone-600">Restaurant Tenant:</span>
                <span className="font-bold text-stone-900">{activeRestaurant?.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-600">Plan:</span>
                <span className="font-bold text-stone-900">Professional Monthly (Recurring)</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-600">Billing Cycle:</span>
                <span className="font-semibold text-stone-800">
                  Automatic ₹{STOQO_MONTHLY_PRICE_INR} / month ({STOQO_MONTHLY_CURRENCY})
                </span>
              </div>
              {entitlement.isTrialActive && (
                <div className="flex justify-between">
                  <span className="text-stone-600">Remaining Free Trial:</span>
                  <span className="font-semibold text-emerald-700">
                    {entitlement.countdownLabel} (ends {entitlement.formattedExpiryIst})
                  </span>
                </div>
              )}
              <div className="flex justify-between pt-2 border-t border-stone-200">
                <span className="text-stone-900 font-bold">
                  {entitlement.isTrialActive ? 'Charge After Trial:' : 'Total Due Today:'}
                </span>
                <span className="text-sm font-black text-stone-900">
                  ₹{STOQO_MONTHLY_PRICE_INR} / month
                </span>
              </div>
            </div>

            {/* Mandatory Explicit Recurring Billing Consent Checkbox */}
            <label className="flex items-start gap-2.5 p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-950 cursor-pointer">
              <input
                id="recurring-consent-checkbox"
                type="checkbox"
                checked={consentGiven}
                onChange={(e) => {
                  setConsentGiven(e.target.checked);
                  if (e.target.checked) setErrorMessage(null);
                }}
                className="mt-0.5 rounded border-amber-400 text-[#FF5A1F] focus:ring-[#FF5A1F]"
              />
              <span>
                I explicitly authorize automatic recurring monthly charges of{' '}
                <strong>₹{STOQO_MONTHLY_PRICE_INR}/month</strong> via Razorpay for{' '}
                <strong>{activeRestaurant?.name || 'my STOQO account'}</strong>
                {entitlement.isTrialActive
                  ? `, starting automatically after my ${STOQO_FREE_TRIAL_DAYS}-day free trial ends on ${entitlement.formattedExpiryIst}`
                  : ', starting today'}
                . I understand I can cancel auto-renewal anytime in Manage Subscription.
              </span>
            </label>

            {processing && statusMessage && (
              <div className="p-3 bg-stone-100 border border-stone-200 text-stone-700 rounded-lg text-xs flex items-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#FF5A1F] shrink-0" />
                <span>{statusMessage}</span>
              </div>
            )}

            {errorMessage && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">Subscription Notice: </span>
                  {errorMessage}
                </div>
              </div>
            )}

            <button
              id="confirm-upgrade-pay-btn"
              type="button"
              onClick={handleInitiateRecurringSubscription}
              disabled={processing || !consentGiven}
              className="w-full py-2.5 bg-[#FF5A1F] hover:bg-[#e04812] text-white rounded-lg text-xs font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {processing
                ? statusMessage || 'Authorizing with Razorpay...'
                : entitlement.isTrialActive
                ? `Authorize Recurring Auto-Pay (₹${STOQO_MONTHLY_PRICE_INR}/mo after trial)`
                : `Subscribe & Authorize ₹${STOQO_MONTHLY_PRICE_INR} / month`}
            </button>
          </div>
        )}
      </Modal>
    </div>
  );
};
