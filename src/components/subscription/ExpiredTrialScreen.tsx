import React, { useState } from 'react';
import {
  Lock,
  ShieldCheck,
  Calendar,
  Building2,
  AlertTriangle,
  LogOut,
  Headphones,
  CheckCircle2,
  CreditCard,
  Mail,
  ChevronDown,
  Store,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { StoqoLogo } from '../brand/StoqoLogo';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_AMOUNT_PAISE,
} from '../../utils/subscriptionEntitlement';
import {
  startStoqoSubscriptionCheckout,
  type VerifiedPaymentResult,
} from '../../services/subscriptionCheckoutService';

export const ExpiredTrialScreen: React.FC = () => {
  const {
    user,
    userProfile,
    activeRestaurant,
    activeRestaurantId,
    activeRole,
    userRestaurants,
    switchRestaurant,
    subscription,
    entitlement,
    logout,
  } = useAuth();

  const [processing, setProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [verifiedPayment, setVerifiedPayment] = useState<VerifiedPaymentResult | null>(null);
  const [isStoreMenuOpen, setIsStoreMenuOpen] = useState(false);

  const isOwner = activeRole === 'OWNER' || activeRestaurant?.ownerUid === user?.uid;
  const isPreviouslyPaid = Boolean(
    subscription?.razorpayPaymentId || subscription?.lastVerifiedPaymentAt
  );

  const handleSubscribeNow = async () => {
    if (!activeRestaurantId) return;
    setErrorMessage(null);

    await startStoqoSubscriptionCheckout({
      restaurantId: activeRestaurantId,
      existingSubscription: subscription,
      user,
      userProfile,
      onProcessingChange: setProcessing,
      onError: (msg) => setErrorMessage(msg),
      onVerifiedSuccess: (result) => {
        setVerifiedPayment(result);
      },
    });
  };

  return (
    <div className="min-h-screen bg-stone-100 flex flex-col justify-between font-sans text-stone-900">
      {/* Top Bar */}
      <header className="w-full bg-white border-b border-stone-200 px-4 sm:px-8 h-16 flex items-center justify-between">
        <StoqoLogo variant="compact" theme="light" size="md" showTagline={true} />

        <div className="flex items-center gap-2.5">
          {userRestaurants.length > 1 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setIsStoreMenuOpen((prev) => !prev)}
                className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-stone-200 bg-stone-50 hover:bg-stone-100 text-xs font-semibold text-stone-800 transition-colors"
              >
                <Store className="w-3.5 h-3.5 text-amber-600" />
                <span className="max-w-[140px] truncate">{activeRestaurant?.name}</span>
                <ChevronDown className="w-3.5 h-3.5 text-stone-400" />
              </button>

              {isStoreMenuOpen && (
                <div
                  className="absolute right-0 mt-1.5 w-64 bg-white rounded-xl shadow-lg border border-stone-200 py-1.5 z-50"
                  onClick={() => setIsStoreMenuOpen(false)}
                >
                  <div className="px-3 py-1.5 text-[10px] font-bold text-stone-400 uppercase tracking-wider">
                    Switch Restaurant ({userRestaurants.length})
                  </div>
                  {userRestaurants.map((rest) => (
                    <button
                      key={rest.id}
                      type="button"
                      onClick={() => switchRestaurant(rest.id)}
                      className={`w-full text-left px-3 py-2 text-xs flex items-center justify-between hover:bg-stone-50 ${
                        activeRestaurant?.id === rest.id
                          ? 'font-bold text-amber-700 bg-amber-50/50'
                          : 'text-stone-700'
                      }`}
                    >
                      <span className="truncate">{rest.name}</span>
                      <span className="text-[10px] text-stone-400">{rest.currency}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            id="expired-screen-signout-btn"
            type="button"
            onClick={logout}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 hover:bg-rose-50 hover:border-rose-200 text-xs font-semibold text-stone-700 hover:text-rose-700 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Center Lock Card */}
      <main className="flex-1 flex items-center justify-center p-4 sm:p-6 lg:p-10">
        <div className="w-full max-w-2xl bg-white rounded-2xl border border-stone-200 shadow-lg overflow-hidden">
          {/* Dark STOQO Header Banner */}
          <div className="bg-stone-950 text-white px-6 py-7 sm:px-8 border-b border-stone-800">
            <div className="flex items-center justify-between gap-4 mb-5">
              <StoqoLogo variant="compact" theme="dark" size="sm" showTagline={false} />
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-rose-500/20 border border-rose-500/40 text-rose-300 text-[11px] font-bold uppercase tracking-wider">
                <Lock className="w-3.5 h-3.5" />
                Access Locked
              </span>
            </div>

            <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">
              {isPreviouslyPaid
                ? 'Your STOQO Professional subscription has expired.'
                : 'Your 14-day free trial has expired.'}
            </h1>
            <p className="text-xs sm:text-sm text-stone-300 mt-2 leading-relaxed">
              Your restaurant inventory, purchase bills, kitchen issue records, and vendor ledgers
              are safely preserved. Subscribe to{' '}
              <strong className="text-white">STOQO Professional</strong> to unlock full access
              immediately.
            </p>
          </div>

          {/* Account & Expiry Summary */}
          <div className="p-6 sm:p-8 space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
              <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200">
                <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 flex items-center gap-1">
                  <Building2 className="w-3 h-3" />
                  Restaurant Account
                </span>
                <p className="text-sm font-bold text-stone-900 mt-1 truncate">
                  {activeRestaurant?.name || 'STOQO Account'}
                </p>
                <p className="text-[11px] text-stone-500 mt-0.5 truncate">
                  Signed in as {userProfile?.name || user?.email || 'User'} ({activeRole || 'STAFF'})
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-rose-50/70 border border-rose-200">
                <span className="text-[10px] font-bold uppercase tracking-wider text-rose-600 flex items-center gap-1">
                  <Calendar className="w-3 h-3" />
                  Expiration Date
                </span>
                <p className="text-sm font-bold text-rose-900 mt-1">
                  {entitlement.formattedExpiryIst}
                </p>
                <p className="text-[11px] text-rose-700 mt-0.5">
                  {entitlement.formattedExpiryDateTimeIst !== 'N/A'
                    ? entitlement.formattedExpiryDateTimeIst
                    : '14-day free trial ended'}
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800 flex items-center gap-1">
                  <CreditCard className="w-3 h-3" />
                  Monthly Plan
                </span>
                <p className="text-lg font-black text-stone-900 mt-0.5 leading-tight">
                  ₹{STOQO_MONTHLY_PRICE_INR}
                  <span className="text-xs font-semibold text-stone-600"> / month</span>
                </p>
                <p className="text-[11px] text-stone-600 mt-0.5">
                  INR • {STOQO_MONTHLY_AMOUNT_PAISE.toLocaleString('en-IN')} paise
                </p>
              </div>
            </div>

            {/* Verified Payment Unlocked Confirmation (brief state while Firestore snapshot unlocks) */}
            {verifiedPayment && (
              <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                <div className="text-xs text-emerald-900 space-y-1">
                  <p className="font-bold">
                    Payment Verified ({verifiedPayment.paymentId}) — Unlocking STOQO...
                  </p>
                  <p>
                    Your ₹{STOQO_MONTHLY_PRICE_INR}/month subscription is active. Restoring your
                    dashboard now.
                  </p>
                </div>
              </div>
            )}

            {/* Payment Error Notice */}
            {errorMessage && (
              <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">Payment Verification Notice: </span>
                  {errorMessage}
                </div>
              </div>
            )}

            {/* Included Capabilities + Primary CTA */}
            <div className="p-5 rounded-xl bg-stone-50 border border-stone-200 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-black text-stone-900 uppercase tracking-wide">
                    STOQO PROFESSIONAL — ₹{STOQO_MONTHLY_PRICE_INR}/month
                  </h2>
                  <p className="text-xs text-stone-600">
                    Unlocks complete store operations, WAC costing, kitchen issue tracking, vendor
                    ledgers, PDF reports, and AI insights.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-stone-700">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>All existing store data preserved</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>Instant unlock upon verified payment</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>Secure Razorpay checkout (₹{STOQO_MONTHLY_PRICE_INR}/mo)</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>Multi-role staff access included</span>
                </div>
              </div>

              {isOwner ? (
                <button
                  id="expired-subscribe-now-btn"
                  type="button"
                  onClick={handleSubscribeNow}
                  disabled={processing}
                  className="w-full py-3.5 px-6 rounded-xl bg-[#FF5A1F] hover:bg-[#e04812] text-white text-sm font-bold tracking-wide transition-colors shadow-sm disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>
                    {processing
                      ? 'Connecting to Secure Razorpay Checkout...'
                      : `Subscribe Now — ₹${STOQO_MONTHLY_PRICE_INR} / month`}
                  </span>
                </button>
              ) : (
                <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950">
                  <p className="font-bold">Restaurant Owner Action Required</p>
                  <p className="mt-1 text-amber-900">
                    Only the restaurant Owner can complete the ₹{STOQO_MONTHLY_PRICE_INR}/month
                    subscription payment. Please notify your restaurant owner to subscribe and
                    restore team access.
                  </p>
                </div>
              )}
            </div>

            {/* Support & Sign Out Footer */}
            <div className="pt-4 border-t border-stone-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-xs">
              <div className="flex items-start gap-2.5 text-stone-600">
                <Headphones className="w-4 h-4 text-stone-500 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-stone-800">Need help with billing or activation?</p>
                  <p className="text-[11px] text-stone-500 mt-0.5">
                    Contact STOQO Support at{' '}
                    <a
                      href={`mailto:support@stoqo.in?subject=${encodeURIComponent(
                        `STOQO Billing Support — ${activeRestaurant?.name || activeRestaurantId || ''}`
                      )}`}
                      className="font-semibold text-[#0D2149] hover:text-[#FF5A1F] underline underline-offset-2 inline-flex items-center gap-1"
                    >
                      <Mail className="w-3 h-3" />
                      support@stoqo.in
                    </a>
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={logout}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 hover:bg-stone-100 text-xs font-semibold text-stone-700 transition-colors shrink-0 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
