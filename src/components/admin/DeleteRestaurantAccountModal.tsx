import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CreditCard,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  cancelTenantSubscriptionAsAdmin,
  deleteRestaurantAccountAsAdmin,
  fetchAdminDeletionPreview,
} from '../../services/adminService';
import { formatDateInIST } from '../../utils/subscriptionEntitlement';
import type {
  AdminDeleteRestaurantResponse,
  AdminDeletionPreviewResponse,
  AdminTenantSummary,
} from '../../types';

interface DeleteRestaurantAccountModalProps {
  tenant: AdminTenantSummary;
  onClose: () => void;
  onDeleted: (result: AdminDeleteRestaurantResponse) => void;
  onSubscriptionChanged?: () => void;
}

export const DeleteRestaurantAccountModal: React.FC<DeleteRestaurantAccountModalProps> = ({
  tenant,
  onClose,
  onDeleted,
  onSubscriptionChanged,
}) => {
  const [step, setStep] = useState<1 | 2>(1);
  const [loadingPreview, setLoadingPreview] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<AdminDeletionPreviewResponse | null>(null);

  // Separate Razorpay cancellation state
  const [cancelMode, setCancelMode] = useState<'END_OF_CYCLE' | 'IMMEDIATE'>('END_OF_CYCLE');
  const [confirmCancelSubChecked, setConfirmCancelSubChecked] = useState(false);
  const [cancellingSub, setCancellingSub] = useState(false);
  const [cancelSubSuccess, setCancelSubSuccess] = useState<string | null>(null);
  const [cancelSubError, setCancelSubError] = useState<string | null>(null);

  // Deletion confirmation state
  const [ackActiveSubWarning, setAckActiveSubWarning] = useState(false);
  const [ackContinuedBillingRisk, setAckContinuedBillingRisk] = useState(false);
  const [deletionReason, setDeletionReason] = useState('');
  const [typedRestaurantName, setTypedRestaurantName] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadPreview = useCallback(async () => {
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const data = await fetchAdminDeletionPreview(tenant.tenantId);
      setPreview(data);
    } catch (err: any) {
      setPreviewError(err?.message || 'Unable to inspect authoritative subscription status.');
    } finally {
      setLoadingPreview(false);
    }
  }, [tenant.tenantId]);

  useEffect(() => {
    loadPreview();
  }, [loadPreview]);

  const expectedName = (preview?.restaurantName || tenant.restaurantName || '').trim();
  const isNameExactMatch = typedRestaurantName.trim() === expectedName && expectedName.length > 0;
  const hasActiveSub = Boolean(preview?.hasActiveSubscription);

  const handleSeparateCancelSubscription = async () => {
    if (!preview || !preview.canCancelRazorpaySubscription || !confirmCancelSubChecked || cancellingSub) {
      return;
    }

    setCancellingSub(true);
    setCancelSubError(null);
    setCancelSubSuccess(null);

    try {
      const res = await cancelTenantSubscriptionAsAdmin({
        tenantId: tenant.tenantId,
        cancelMode,
        confirmCancellation: true,
        reason:
          deletionReason.trim() ||
          `Cancelled via Super Admin Panel (${cancelMode}) before restaurant account deletion`,
      });
      setCancelSubSuccess(res.message);
      setConfirmCancelSubChecked(false);
      // Reload authoritative preview to reflect verified Razorpay status
      await loadPreview();
      onSubscriptionChanged?.();
    } catch (err: any) {
      setCancelSubError(
        err?.message || 'Razorpay cancellation failed. Local subscription status was NOT changed.'
      );
    } finally {
      setCancellingSub(false);
    }
  };

  const handleProceedToStep2 = () => {
    setActionError(null);
    if (!preview) return;

    if (deletionReason.trim().length < 3) {
      setActionError('Please enter a deletion reason (at least 3 characters) for the audit log.');
      return;
    }

    if (hasActiveSub && !ackActiveSubWarning) {
      setActionError(
        'Please review the Active Subscription warning and check the acknowledgment box before continuing.'
      );
      return;
    }

    if (hasActiveSub && !ackContinuedBillingRisk) {
      setActionError(
        'This restaurant still has an active subscription. Please confirm the second warning regarding continued billing before proceeding.'
      );
      return;
    }

    setStep(2);
  };

  const handleConfirmPermanentDelete = async () => {
    if (!preview || deleting) return;
    setActionError(null);

    if (!isNameExactMatch) {
      setActionError(`Please type "${expectedName}" exactly to confirm deletion.`);
      return;
    }

    setDeleting(true);
    try {
      const result = await deleteRestaurantAccountAsAdmin({
        tenantId: tenant.tenantId,
        confirmRestaurantName: typedRestaurantName.trim(),
        reason: deletionReason.trim(),
        acknowledgeActiveSubscriptionWarning: hasActiveSub ? ackActiveSubWarning : false,
        acknowledgeContinuedBillingRisk: hasActiveSub ? ackContinuedBillingRisk : false,
      });
      onDeleted(result);
    } catch (err: any) {
      setActionError(err?.message || 'Failed to delete restaurant account.');
    } finally {
      setDeleting(false);
    }
  };

  const formatAmount = (amount?: number, currency?: string) => {
    const val = Math.round(Number(amount || 699));
    return `${currency === 'INR' || !currency ? '₹' : `${currency} `}${val.toLocaleString('en-IN')}`;
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-2xl overflow-hidden my-auto">
        {/* Header */}
        <div className="bg-rose-950 text-white px-5 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5 text-rose-300" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-extrabold truncate">
                Delete Restaurant Account — Step {step} of 2
              </h2>
              <p className="text-[11px] text-rose-200 truncate">
                {tenant.restaurantName} • Tenant ID: {tenant.tenantId}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={deleting || cancellingSub}
            className="p-1.5 rounded-lg hover:bg-white/10 text-rose-200 hover:text-white disabled:opacity-40"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          {loadingPreview ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-xs text-stone-600">
              <div className="w-6 h-6 rounded-full border-2 border-stone-300 border-t-rose-600 animate-spin" />
              <p className="font-semibold">
                Inspecting authoritative subscription & Razorpay billing status...
              </p>
            </div>
          ) : previewError ? (
            <div className="rounded-xl bg-rose-50 border border-rose-200 p-4 space-y-3">
              <div className="flex items-start gap-2.5 text-rose-800 text-xs font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{previewError}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={loadPreview}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-bold hover:bg-rose-800"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry Inspection
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 rounded-lg border border-stone-300 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                >
                  Cancel – Keep Account
                </button>
              </div>
            </div>
          ) : preview && step === 1 ? (
            <>
              {/* Account Summary Grid */}
              <div className="rounded-xl bg-stone-50 border border-stone-200 p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-stone-400">
                      Target Restaurant
                    </p>
                    <p className="text-base font-extrabold text-[#0D2149]">
                      {preview.restaurantName}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold border ${
                        preview.hasActiveSubscription
                          ? 'bg-rose-100 text-rose-800 border-rose-300'
                          : 'bg-stone-200 text-stone-700 border-stone-300'
                      }`}
                    >
                      Subscription: {preview.subscriptionStatus}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-stone-200">
                  <div>
                    <span className="text-[10px] uppercase text-stone-400 block">
                      Registered Owner
                    </span>
                    <span className="font-bold text-stone-800">{preview.ownerName}</span>
                    {preview.ownerEmail && (
                      <span className="block text-[11px] text-stone-500 break-all">
                        {preview.ownerEmail}
                      </span>
                    )}
                    {preview.ownerPhone && (
                      <span className="block text-[11px] text-stone-500">{preview.ownerPhone}</span>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] uppercase text-stone-400 block">
                      Users & Access Impact
                    </span>
                    <span className="font-bold text-stone-800 inline-flex items-center gap-1">
                      <Users className="w-3.5 h-3.5 text-stone-500" />
                      {preview.activeStaffCount} active user(s) ({preview.staffCount} total)
                    </span>
                    <span className="block text-[11px] text-stone-500">
                      Only memberships in this restaurant are revoked. Shared user accounts in other
                      restaurants remain unaffected.
                    </span>
                  </div>
                </div>
              </div>

              {/* ACTIVE SUBSCRIPTION WARNING (EXACT REQUIRED COPY + AUTHORITATIVE BILLING DETAILS) */}
              {preview.hasActiveSubscription && (
                <div className="rounded-xl bg-rose-50 border-2 border-rose-400 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                    <div className="text-xs text-rose-950 space-y-2">
                      <p className="font-black text-sm tracking-tight text-rose-800">
                        ACTIVE SUBSCRIPTION DETECTED!
                      </p>
                      <p className="font-semibold">
                        This restaurant currently has an active STOQO subscription.
                      </p>
                      <div>
                        <p className="font-semibold">Deleting this account may affect:</p>
                        <ul className="list-disc pl-5 mt-1 space-y-0.5 text-rose-900">
                          <li>Current subscription access.</li>
                          <li>Automatic monthly payment renewal.</li>
                          <li>All restaurant users and their access.</li>
                          <li>Inventory, purchase and billing records.</li>
                          <li>Historical business information.</li>
                        </ul>
                      </div>
                      <p className="font-bold text-rose-900">
                        Please review the subscription and confirm carefully before continuing.
                      </p>
                    </div>
                  </div>

                  {/* Authoritative Subscription Breakdown */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 bg-white rounded-lg border border-rose-200 p-3 text-[11px]">
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">Restaurant</span>
                      <span className="font-bold text-[#0D2149]">{preview.restaurantName}</span>
                    </div>
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">
                        Registered Owner
                      </span>
                      <span className="font-bold text-stone-800">{preview.ownerName}</span>
                    </div>
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">
                        Subscription Status
                      </span>
                      <span className="font-extrabold text-rose-700">
                        {preview.subscriptionStatus}
                        {preview.razorpaySubscriptionStatus
                          ? ` (Razorpay: ${preview.razorpaySubscriptionStatus})`
                          : ''}
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">
                        Plan & Amount
                      </span>
                      <span className="font-bold text-stone-800">
                        {preview.planName} • {formatAmount(preview.amount, preview.currency)}/mo
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">
                        Next Billing / Expiry
                      </span>
                      <span className="font-bold text-stone-800">
                        {preview.nextBillingDate
                          ? formatDateInIST(preview.nextBillingDate)
                          : preview.currentPeriodEnd
                          ? formatDateInIST(preview.currentPeriodEnd)
                          : 'N/A'}
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-400 block uppercase text-[10px]">
                        Razorpay Subscription ID
                      </span>
                      <span className="font-mono text-[10px] font-bold text-stone-800 break-all">
                        {preview.razorpaySubscriptionId || 'None (Manual / Non-Razorpay)'}
                      </span>
                    </div>
                  </div>

                  {preview.razorpayLiveError && (
                    <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 font-medium">
                      Live Razorpay verification note: {preview.razorpayLiveError}
                    </p>
                  )}

                  {/* Explicit Acknowledgment #1 */}
                  <label className="flex items-start gap-2.5 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={ackActiveSubWarning}
                      onChange={(e) => setAckActiveSubWarning(e.target.checked)}
                      className="mt-0.5 rounded border-rose-400 text-rose-700 focus:ring-rose-500"
                    />
                    <span className="text-xs font-bold text-rose-950">
                      I have reviewed the active subscription details above and understand the
                      impact of deleting this restaurant account.
                    </span>
                  </label>
                </div>
              )}

              {/* SEPARATE RAZORPAY SUBSCRIPTION CANCELLATION CONTROL (NEVER SILENT) */}
              {preview.razorpaySubscriptionId && (
                <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CreditCard className="w-4 h-4 text-amber-800" />
                      <h3 className="text-xs font-extrabold uppercase tracking-wider text-amber-950">
                        Separate Recurring Subscription Action (Razorpay)
                      </h3>
                    </div>
                    <span className="font-mono text-[10px] text-amber-900 bg-amber-100 px-2 py-0.5 rounded">
                      {preview.razorpaySubscriptionId}
                    </span>
                  </div>

                  <p className="text-[11px] text-amber-900 leading-relaxed">
                    Deleting a restaurant account <strong>never</strong> silently cancels or
                    modifies its Razorpay subscription. If you want to stop future recurring
                    charges, cancel the subscription explicitly here first.
                  </p>

                  {cancelSubSuccess && (
                    <div className="rounded-lg bg-emerald-50 border border-emerald-300 px-3 py-2 text-xs font-semibold text-emerald-900 flex items-start gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      <span>{cancelSubSuccess}</span>
                    </div>
                  )}

                  {cancelSubError && (
                    <div className="rounded-lg bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-semibold text-rose-800 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <span>{cancelSubError}</span>
                    </div>
                  )}

                  {preview.canCancelRazorpaySubscription ? (
                    <div className="space-y-2.5 pt-1">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <label
                          className={`flex items-start gap-2 p-2.5 rounded-lg border cursor-pointer text-xs ${
                            cancelMode === 'END_OF_CYCLE'
                              ? 'bg-white border-[#0D2149] shadow-xs'
                              : 'bg-white/60 border-amber-200'
                          }`}
                        >
                          <input
                            type="radio"
                            name="cancelMode"
                            checked={cancelMode === 'END_OF_CYCLE'}
                            onChange={() => setCancelMode('END_OF_CYCLE')}
                            disabled={cancellingSub}
                            className="mt-0.5"
                          />
                          <div>
                            <span className="font-bold text-[#0D2149] block">
                              End of Billing Period
                            </span>
                            <span className="text-[11px] text-stone-600">
                              Stops future monthly auto-renewals while letting the already-paid
                              billing cycle finish.
                            </span>
                          </div>
                        </label>

                        <label
                          className={`flex items-start gap-2 p-2.5 rounded-lg border cursor-pointer text-xs ${
                            cancelMode === 'IMMEDIATE'
                              ? 'bg-white border-rose-600 shadow-xs'
                              : 'bg-white/60 border-amber-200'
                          }`}
                        >
                          <input
                            type="radio"
                            name="cancelMode"
                            checked={cancelMode === 'IMMEDIATE'}
                            onChange={() => setCancelMode('IMMEDIATE')}
                            disabled={cancellingSub}
                            className="mt-0.5"
                          />
                          <div>
                            <span className="font-bold text-rose-800 block">
                              Immediate Cancellation
                            </span>
                            <span className="text-[11px] text-stone-600">
                              Terminates the Razorpay subscription immediately and stops all
                              upcoming renewals right away.
                            </span>
                          </div>
                        </label>
                      </div>

                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={confirmCancelSubChecked}
                          onChange={(e) => setConfirmCancelSubChecked(e.target.checked)}
                          disabled={cancellingSub}
                          className="mt-0.5 rounded border-amber-500 text-amber-800"
                        />
                        <span className="text-[11px] font-bold text-amber-950">
                          I separately confirm cancelling Razorpay subscription{' '}
                          <span className="font-mono">{preview.razorpaySubscriptionId}</span> (
                          {cancelMode === 'IMMEDIATE' ? 'Immediate' : 'End of Billing Period'}).
                        </span>
                      </label>

                      <button
                        type="button"
                        disabled={!confirmCancelSubChecked || cancellingSub}
                        onClick={handleSeparateCancelSubscription}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-extrabold disabled:opacity-50 transition-colors"
                      >
                        {cancellingSub ? (
                          <>
                            <div className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                            Verifying with Razorpay...
                          </>
                        ) : (
                          <>
                            <Ban className="w-3.5 h-3.5" />
                            Cancel Recurring Subscription via Razorpay
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-[11px] font-semibold text-emerald-800">
                      Recurring auto-renewal is already cancelled or inactive on Razorpay (
                      {preview.razorpaySubscriptionStatus || 'cancelled'}).
                    </div>
                  )}
                </div>
              )}

              {/* SECOND EXPLICIT WARNING IF SUBSCRIPTION IS STILL ACTIVE */}
              {preview.hasActiveSubscription && (
                <div className="rounded-xl bg-orange-50 border-2 border-orange-400 p-4 space-y-2.5">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-orange-700 shrink-0 mt-0.5" />
                    <div className="text-xs text-orange-950 space-y-1">
                      <p className="font-extrabold text-orange-900">
                        Second Warning — Active Subscription Still Present
                      </p>
                      <p>
                        Because this restaurant still has an active subscription, deleting the
                        account now will <strong>NOT</strong> cancel Razorpay billing automatically.
                        The customer may continue to be billed unless the subscription is cancelled
                        separately.
                      </p>
                    </div>
                  </div>
                  <label className="flex items-start gap-2.5 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={ackContinuedBillingRisk}
                      onChange={(e) => setAckContinuedBillingRisk(e.target.checked)}
                      className="mt-0.5 rounded border-orange-500 text-orange-700"
                    />
                    <span className="text-xs font-bold text-orange-950">
                      I understand that the active subscription may continue billing if not
                      cancelled separately, and I explicitly choose to proceed with deleting this
                      restaurant account.
                    </span>
                  </label>
                </div>
              )}

              {/* Deletion Reason (Required for Immutable Audit Log) */}
              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Deletion Reason (Recorded in Immutable Admin Audit Log) *
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={deletionReason}
                  onChange={(e) => setDeletionReason(e.target.value)}
                  placeholder="e.g. Restaurant closed permanently per verified owner request / duplicate test tenant"
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs text-stone-900 focus:outline-none focus:border-rose-600"
                />
              </div>

              {/* Safe Staged Deletion & Retention Summary */}
              <div className="rounded-xl bg-stone-50 border border-stone-200 p-3 text-[11px] text-stone-700 space-y-1">
                <p className="font-bold text-[#0D2149]">Safe Staged Deletion & Data Retention:</p>
                <ul className="list-disc pl-4 space-y-0.5">
                  <li>
                    Immediately deactivates the restaurant, removes it from active business
                    listings, revokes all staff access, and blocks existing sessions/tokens.
                  </li>
                  <li>
                    Shared user accounts belonging to other restaurants are never deleted or
                    affected.
                  </li>
                  <li>
                    Reversible for <strong>{preview.retentionDays} days</strong> before operational
                    data becomes eligible for a separate permanent purge.
                  </li>
                  <li>
                    Legally required billing, payment, subscription, and audit records are always
                    preserved.
                  </li>
                </ul>
              </div>

              {actionError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-semibold text-rose-700">
                  {actionError}
                </div>
              )}

              {/* Step 1 Footer */}
              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2 pt-2 border-t border-stone-100">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={cancellingSub}
                  className="px-4 py-2 rounded-lg border border-stone-300 text-xs font-bold text-stone-700 hover:bg-stone-50"
                >
                  Cancel – Keep Account
                </button>
                <button
                  type="button"
                  onClick={handleProceedToStep2}
                  disabled={cancellingSub}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-extrabold transition-colors"
                >
                  Continue to Final Confirmation
                </button>
              </div>
            </>
          ) : preview && step === 2 ? (
            <>
              {/* Step 2 Final Confirmation Summary */}
              <div className="rounded-xl bg-rose-50 border-2 border-rose-300 p-4 space-y-2 text-xs text-rose-950">
                <p className="font-black text-sm text-rose-800">
                  Final Confirmation — Permanently Deactivate & Schedule Account Deletion
                </p>
                <p>
                  You are about to delete restaurant{' '}
                  <strong className="text-rose-900">{expectedName}</strong> (Tenant ID:{' '}
                  <span className="font-mono">{preview.tenantId}</span>).
                </p>
                <p>
                  <strong>Reason:</strong> {deletionReason.trim()}
                </p>
                <p>
                  <strong>Subscription Status:</strong> {preview.subscriptionStatus}
                  {preview.hasActiveSubscription
                    ? ' (WARNING: Still active — will NOT be silently cancelled)'
                    : ' (No active recurring renewal)'}
                </p>
              </div>

              {/* Exact Restaurant Name Typing Verification */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-stone-800">
                  Type the exact restaurant name{' '}
                  <span className="px-1.5 py-0.5 rounded bg-stone-100 border border-stone-300 font-mono text-rose-700 select-all">
                    {expectedName}
                  </span>{' '}
                  to confirm:
                </label>
                <input
                  type="text"
                  value={typedRestaurantName}
                  onChange={(e) => setTypedRestaurantName(e.target.value)}
                  disabled={deleting}
                  autoComplete="off"
                  placeholder={expectedName}
                  className={`w-full px-3 py-2.5 rounded-lg border text-sm font-bold focus:outline-none ${
                    typedRestaurantName.length === 0
                      ? 'border-stone-300 text-stone-900 focus:border-rose-600'
                      : isNameExactMatch
                      ? 'border-emerald-500 bg-emerald-50/40 text-emerald-900'
                      : 'border-rose-400 bg-rose-50/30 text-rose-900'
                  }`}
                />
                {typedRestaurantName.length > 0 && !isNameExactMatch && (
                  <p className="text-[11px] font-semibold text-rose-600">
                    Exact case-sensitive match required: "{expectedName}"
                  </p>
                )}
              </div>

              {actionError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-semibold text-rose-700">
                  {actionError}
                </div>
              )}

              {/* Step 2 Footer — Two Clear Separate Options */}
              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-stone-100">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => {
                    setActionError(null);
                    setStep(1);
                  }}
                  className="px-3.5 py-2 rounded-lg text-xs font-semibold text-stone-600 hover:bg-stone-100"
                >
                  ← Back to Step 1
                </button>
                <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center gap-2">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={onClose}
                    className="px-4 py-2 rounded-lg border border-stone-300 text-xs font-bold text-stone-700 hover:bg-stone-50"
                  >
                    Cancel – Keep Account
                  </button>
                  <button
                    type="button"
                    disabled={!isNameExactMatch || deleting}
                    onClick={handleConfirmPermanentDelete}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-extrabold disabled:opacity-45 transition-colors"
                  >
                    {deleting ? (
                      <>
                        <div className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                        Deleting Account...
                      </>
                    ) : (
                      <>
                        <Trash2 className="w-3.5 h-3.5" />
                        Permanently Delete Account
                      </>
                    )}
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
};
