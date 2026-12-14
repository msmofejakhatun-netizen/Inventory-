import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ShieldAlert,
  ShieldCheck,
  ArrowLeft,
  RefreshCw,
  Search,
  Users,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Banknote,
  IndianRupee,
  Calendar,
  History,
  X,
  Copy,
  Check,
  Receipt,
  Sparkles,
  LogOut,
  FileText,
  Trash2,
  RotateCcw,
  Ban,
  ShieldOff,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { StoqoLogo } from '../components/brand/StoqoLogo';
import { DeleteRestaurantAccountModal } from '../components/admin/DeleteRestaurantAccountModal';
import {
  activateManualSubscription,
  fetchAdminOverview,
  fetchAdminTenantHistory,
  generateManualActivationIdempotencyKey,
  purgeRestaurantOperationalDataAsAdmin,
  restoreRestaurantAccountAsAdmin,
  type TenantHistoryResponse,
} from '../services/adminService';
import {
  STOQO_MONTHLY_PRICE_INR,
  addCalendarMonths,
  formatDateInIST,
  formatDateTimeInIST,
  parseValidTimestampMs,
} from '../utils/subscriptionEntitlement';
import type {
  AdminDeletionAuditAction,
  AdminOverviewResponse,
  AdminTenantSummary,
  ManualPaymentMethod,
} from '../types';

interface AdminPanelViewProps {
  onBack: () => void;
}

type StatusFilter = 'ALL' | 'ACTIVE' | 'TRIAL' | 'EXPIRED' | 'MANUAL';
type AdminSectionTab = 'customers' | 'deleted' | 'deletionLogs' | 'ledger';

const PAYMENT_METHOD_OPTIONS: Array<{ value: ManualPaymentMethod; label: string }> = [
  { value: 'CASH', label: 'Cash' },
  { value: 'UPI', label: 'UPI' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'OTHER', label: 'Other' },
];

const DURATION_OPTIONS: Array<{ months: 1 | 3 | 6 | 12; label: string }> = [
  { months: 1, label: '1 Month' },
  { months: 3, label: '3 Months' },
  { months: 6, label: '6 Months' },
  { months: 12, label: '12 Months' },
];

function getTodayIstInputValue(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  return new Date().toISOString().slice(0, 10);
}

function formatInr(value: number): string {
  return `₹${Math.round(Number(value || 0)).toLocaleString('en-IN')}`;
}

function computePreviewExpiry(
  tenant: AdminTenantSummary,
  activationDateStr: string,
  durationMonths: number
): {
  effectiveStartIso: string;
  expiryIso: string;
  extendsExistingPaid: boolean;
  existingPaidEndIso: string | null;
} {
  const nowMs = Date.now();
  const todayIst = getTodayIstInputValue();
  const activationMs =
    activationDateStr === todayIst
      ? nowMs
      : Date.parse(`${activationDateStr}T00:00:00+05:30`) || nowMs;

  const existingPaidEndMs =
    tenant.isPaidActive && tenant.currentPeriodEnd
      ? parseValidTimestampMs(tenant.currentPeriodEnd)
      : null;

  const extendsExistingPaid = Boolean(
    existingPaidEndMs !== null && existingPaidEndMs > activationMs
  );
  const effectiveStartMs = extendsExistingPaid && existingPaidEndMs ? existingPaidEndMs : activationMs;
  const expiryMs = addCalendarMonths(effectiveStartMs, durationMonths);

  return {
    effectiveStartIso: new Date(effectiveStartMs).toISOString(),
    expiryIso: new Date(expiryMs).toISOString(),
    extendsExistingPaid,
    existingPaidEndIso: existingPaidEndMs ? new Date(existingPaidEndMs).toISOString() : null,
  };
}

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({ onBack }) => {
  const { user, logout } = useAuth();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbiddenMessage, setForbiddenMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);

  const [sectionTab, setSectionTab] = useState<AdminSectionTab>('customers');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Manual Activation Modal State
  const [activatingTenant, setActivatingTenant] = useState<AdminTenantSummary | null>(null);
  const [amountInput, setAmountInput] = useState<string>(String(STOQO_MONTHLY_PRICE_INR));
  const [amountTouched, setAmountTouched] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<ManualPaymentMethod>('CASH');
  const [durationMonths, setDurationMonths] = useState<1 | 3 | 6 | 12>(1);
  const [activationDate, setActivationDate] = useState<string>(getTodayIstInputValue);
  const [paymentReference, setPaymentReference] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [confirmStep, setConfirmStep] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  // Per-tenant History Modal State
  const [historyTenant, setHistoryTenant] = useState<AdminTenantSummary | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyData, setHistoryData] = useState<TenantHistoryResponse | null>(null);

  // Super Admin Account Deletion, Restore & Retention-Gated Purge State
  const [deletingTenant, setDeletingTenant] = useState<AdminTenantSummary | null>(null);
  const [restoringTenant, setRestoringTenant] = useState<AdminTenantSummary | null>(null);
  const [restoreReason, setRestoreReason] = useState('');
  const [restoringSubmitting, setRestoringSubmitting] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const [purgingTenant, setPurgingTenant] = useState<AdminTenantSummary | null>(null);
  const [purgeConfirmName, setPurgeConfirmName] = useState('');
  const [purgeConfirmChecked, setPurgeConfirmChecked] = useState(false);
  const [purgeReason, setPurgeReason] = useState('');
  const [purgingSubmitting, setPurgingSubmitting] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);

  const loadOverview = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorMessage(null);
    setForbiddenMessage(null);

    try {
      const data = await fetchAdminOverview();
      setOverview(data);
    } catch (err: any) {
      if (err?.status === 403 || err?.code === 'ADMIN_FORBIDDEN') {
        setForbiddenMessage(
          err?.message ||
            'Access restricted strictly to the authorized STOQO Platform Owner account.'
        );
      } else {
        setErrorMessage(err?.message || 'Unable to load STOQO Admin Panel.');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadOverview(false);
  }, [loadOverview]);

  const handleCopyText = (text: string) => {
    if (!text || typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(text);
      setTimeout(() => setCopiedId((prev) => (prev === text ? null : prev)), 1800);
    });
  };

  const openActivationModal = (tenant: AdminTenantSummary) => {
    setActivatingTenant(tenant);
    setDurationMonths(1);
    setAmountInput(String(STOQO_MONTHLY_PRICE_INR));
    setAmountTouched(false);
    setPaymentMethod('CASH');
    setActivationDate(getTodayIstInputValue());
    setPaymentReference('');
    setPaymentNotes('');
    setIdempotencyKey(generateManualActivationIdempotencyKey());
    setConfirmStep(false);
    setModalError(null);
  };

  const closeActivationModal = () => {
    if (submitting) return;
    setActivatingTenant(null);
    setConfirmStep(false);
    setModalError(null);
  };

  const handleDurationChange = (months: 1 | 3 | 6 | 12) => {
    setDurationMonths(months);
    if (!amountTouched) {
      setAmountInput(String(STOQO_MONTHLY_PRICE_INR * months));
    }
    setConfirmStep(false);
  };

  const handleConfirmManualActivation = async () => {
    if (!activatingTenant || submitting) return;

    const parsedAmount = Number(amountInput);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 1 || parsedAmount > 500000) {
      setModalError('Please enter a valid received amount between ₹1 and ₹5,00,000.');
      return;
    }

    if (!confirmStep) {
      setModalError(null);
      setConfirmStep(true);
      return;
    }

    setSubmitting(true);
    setModalError(null);

    try {
      const result = await activateManualSubscription({
        tenantId: activatingTenant.tenantId,
        amount: parsedAmount,
        paymentMethod,
        durationMonths,
        activationDate,
        paymentReference: paymentReference.trim(),
        paymentNotes: paymentNotes.trim(),
        idempotencyKey,
      });

      const expiryFormatted = formatDateInIST(result.paymentRecord?.expiryDate);
      setSuccessBanner(
        result.duplicate
          ? `Already recorded for ${activatingTenant.restaurantName} (Payment ID: ${result.paymentRecord.id}). Valid until ${expiryFormatted}.`
          : `Activated ${activatingTenant.restaurantName} for ${durationMonths} month(s) via ${paymentMethod} (${formatInr(
              parsedAmount
            )}). Subscription valid until ${expiryFormatted}.`
      );
      setActivatingTenant(null);
      setConfirmStep(false);
      await loadOverview(true);
    } catch (err: any) {
      setModalError(err?.message || 'Failed to activate subscription manually.');
    } finally {
      setSubmitting(false);
    }
  };

  const openTenantHistory = async (tenant: AdminTenantSummary) => {
    setHistoryTenant(tenant);
    setHistoryLoading(true);
    setHistoryError(null);
    setHistoryData(null);

    try {
      const data = await fetchAdminTenantHistory(tenant.tenantId);
      setHistoryData(data);
    } catch (err: any) {
      setHistoryError(err?.message || 'Failed to load subscription history.');
    } finally {
      setHistoryLoading(false);
    }
  };

  const filteredTenants = useMemo(() => {
    const list = overview?.tenants || [];
    const q = searchQuery.trim().toLowerCase();

    return list.filter((t) => {
      if (statusFilter === 'ACTIVE' && !t.isPaidActive) return false;
      if (statusFilter === 'TRIAL' && !t.isTrialActive) return false;
      if (statusFilter === 'EXPIRED' && !t.isExpired) return false;
      if (statusFilter === 'MANUAL' && t.paymentSource !== 'MANUAL' && t.manualActivationCount === 0)
        return false;

      if (!q) return true;
      return (
        t.restaurantName.toLowerCase().includes(q) ||
        t.customerName.toLowerCase().includes(q) ||
        t.customerEmail.toLowerCase().includes(q) ||
        t.customerPhone.toLowerCase().includes(q) ||
        t.ownerUid.toLowerCase().includes(q) ||
        t.tenantId.toLowerCase().includes(q)
      );
    });
  }, [overview?.tenants, searchQuery, statusFilter]);

  const filteredLedger = useMemo(() => {
    const list = overview?.manualPayments || [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.restaurantName.toLowerCase().includes(q) ||
        p.customerName.toLowerCase().includes(q) ||
        p.customerEmail.toLowerCase().includes(q) ||
        p.customerPhone.toLowerCase().includes(q) ||
        p.customerUid.toLowerCase().includes(q) ||
        p.tenantId.toLowerCase().includes(q) ||
        p.paymentReference.toLowerCase().includes(q) ||
        p.paymentMethod.toLowerCase().includes(q)
    );
  }, [overview?.manualPayments, searchQuery]);

  const openRestoreModal = (tenant: AdminTenantSummary) => {
    setRestoringTenant(tenant);
    setRestoreReason('');
    setRestoreError(null);
  };

  const handleConfirmRestore = async () => {
    if (!restoringTenant || restoringSubmitting) return;
    setRestoringSubmitting(true);
    setRestoreError(null);
    try {
      const result = await restoreRestaurantAccountAsAdmin(
        restoringTenant.tenantId,
        restoreReason.trim() || undefined
      );
      setSuccessBanner(
        result.message ||
          `Restored ${restoringTenant.restaurantName}. Owner access has been reinstated.`
      );
      setRestoringTenant(null);
      setRestoreReason('');
      await loadOverview(true);
    } catch (err: any) {
      setRestoreError(err?.message || 'Failed to restore restaurant account.');
    } finally {
      setRestoringSubmitting(false);
    }
  };

  const openPurgeModal = (tenant: AdminTenantSummary) => {
    setPurgingTenant(tenant);
    setPurgeConfirmName('');
    setPurgeConfirmChecked(false);
    setPurgeReason('');
    setPurgeError(null);
  };

  const handleConfirmPurge = async () => {
    if (!purgingTenant || purgingSubmitting) return;
    if (purgeConfirmName.trim() !== purgingTenant.restaurantName.trim()) {
      setPurgeError('Typed restaurant name must exactly match the restaurant name.');
      return;
    }
    if (!purgeConfirmChecked) {
      setPurgeError('Please check the confirmation box before permanently purging operational data.');
      return;
    }
    setPurgingSubmitting(true);
    setPurgeError(null);
    try {
      const result = await purgeRestaurantOperationalDataAsAdmin({
        tenantId: purgingTenant.tenantId,
        confirmRestaurantName: purgeConfirmName.trim(),
        confirmPermanentPurge: true,
        reason: purgeReason.trim() || undefined,
      });
      setSuccessBanner(
        result.message ||
          `Operational data permanently purged for ${purgingTenant.restaurantName} (${result.purgedOperationalDocsCount} records removed). Financial, subscription, and audit records remain preserved.`
      );
      setPurgingTenant(null);
      setPurgeConfirmName('');
      setPurgeConfirmChecked(false);
      await loadOverview(true);
    } catch (err: any) {
      setPurgeError(err?.message || 'Failed to purge restaurant operational data.');
    } finally {
      setPurgingSubmitting(false);
    }
  };

  const filteredDeletedTenants = useMemo(() => {
    const list = overview?.deletedTenants || [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (t) =>
        t.restaurantName.toLowerCase().includes(q) ||
        t.customerName.toLowerCase().includes(q) ||
        t.customerEmail.toLowerCase().includes(q) ||
        t.customerPhone.toLowerCase().includes(q) ||
        t.ownerUid.toLowerCase().includes(q) ||
        t.tenantId.toLowerCase().includes(q) ||
        (t.deletionReason || '').toLowerCase().includes(q)
    );
  }, [overview?.deletedTenants, searchQuery]);

  const filteredDeletionAuditLogs = useMemo(() => {
    const list = overview?.deletionAuditLogs || [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (log) =>
        log.restaurantName.toLowerCase().includes(q) ||
        log.tenantId.toLowerCase().includes(q) ||
        log.adminEmail.toLowerCase().includes(q) ||
        log.adminUid.toLowerCase().includes(q) ||
        log.action.toLowerCase().includes(q) ||
        (log.deletionReason || '').toLowerCase().includes(q) ||
        (log.razorpaySubscriptionId || '').toLowerCase().includes(q)
    );
  }, [overview?.deletionAuditLogs, searchQuery]);

  const activationPreview = useMemo(() => {
    if (!activatingTenant) return null;
    return computePreviewExpiry(activatingTenant, activationDate, durationMonths);
  }, [activatingTenant, activationDate, durationMonths]);

  // --------------------------------------------------------------------------
  // LOADING STATE
  // --------------------------------------------------------------------------
  if (loading) {
    return (
      <div className="min-h-screen bg-stone-100 flex items-center justify-center p-6">
        <div className="bg-white rounded-2xl border border-stone-200 px-6 py-5 shadow-xs flex items-center gap-3 text-sm font-semibold text-[#0D2149]">
          <div className="w-5 h-5 rounded-full border-2 border-stone-300 border-t-[#FF5A1F] animate-spin" />
          <span>Verifying STOQO Platform Owner authorization...</span>
        </div>
      </div>
    );
  }

  // --------------------------------------------------------------------------
  // UNAUTHORIZED / FORBIDDEN STATE (REGULAR CUSTOMERS SEE ZERO ADMIN DATA)
  // --------------------------------------------------------------------------
  if (forbiddenMessage) {
    return (
      <div className="min-h-screen bg-stone-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-2xl border border-stone-200 shadow-sm p-6 sm:p-8 text-center">
          <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center mx-auto mb-4">
            <ShieldAlert className="w-7 h-7 text-rose-600" />
          </div>
          <h1 className="text-lg font-extrabold text-[#0D2149]">Platform Owner Access Only</h1>
          <p className="text-sm text-stone-600 mt-2 leading-relaxed">{forbiddenMessage}</p>
          <p className="text-xs text-stone-400 mt-3">
            Signed in as: <span className="font-semibold text-stone-600">{user?.email || user?.uid}</span>
          </p>
          <div className="mt-6 flex flex-col sm:flex-row gap-2.5 justify-center">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0D2149] text-white text-xs font-bold hover:bg-[#163066] transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Return to STOQO App
            </button>
            <button
              type="button"
              onClick={logout}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-stone-200 text-stone-700 text-xs font-semibold hover:bg-stone-50 transition-colors"
            >
              <LogOut className="w-4 h-4" />
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const stats = overview?.stats;

  const renderStatusBadge = (tenant: AdminTenantSummary) => {
    if (tenant.isPaidActive) {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-bold">
          <CheckCircle2 className="w-3 h-3" />
          ACTIVE PAID
        </span>
      );
    }
    if (tenant.isTrialActive) {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-bold">
          <Clock className="w-3 h-3" />
          TRIAL ({tenant.remainingDays}d left)
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-bold">
        <AlertTriangle className="w-3 h-3" />
        {tenant.status || 'EXPIRED'}
      </span>
    );
  };

  const renderSourceBadge = (tenant: AdminTenantSummary) => {
    if (tenant.paymentSource === 'MANUAL') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold uppercase">
          <Banknote className="w-3 h-3" />
          Manual • {tenant.paymentMethod || 'CASH'}
        </span>
      );
    }
    if (tenant.paymentSource === 'RAZORPAY') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 text-sky-700 border border-sky-200 text-[10px] font-bold uppercase">
          Razorpay AutoPay
        </span>
      );
    }
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-stone-100 text-stone-600 text-[10px] font-semibold uppercase">
        {tenant.paymentSource === 'TRIAL' ? '14-Day Free Trial' : 'No Payment'}
      </span>
    );
  };

  return (
    <div className="min-h-screen bg-stone-100 text-stone-900 font-sans">
      {/* Top Owner Admin Header */}
      <header className="sticky top-0 z-30 bg-[#0D2149] text-white border-b border-white/10 shadow-xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <StoqoLogo variant="compact" theme="dark" size="sm" showTagline={false} />
            <div className="h-5 w-[1px] bg-white/20 hidden sm:block" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#FF5A1F] shrink-0" />
                <span className="text-xs sm:text-sm font-extrabold tracking-tight truncate">
                  Platform Owner Admin Panel
                </span>
              </div>
              <p className="text-[10px] text-slate-300 truncate hidden sm:block">
                Authorized Owner: {overview?.admin.email || user?.email}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => loadOverview(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5A1F] hover:bg-[#e54d15] text-xs font-bold text-white transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>STOQO App</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6 pb-16">
        {/* Alerts */}
        {errorMessage && (
          <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-4 py-3 text-xs font-semibold flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => loadOverview(true)}
              className="underline font-bold shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {successBanner && (
          <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3 text-xs font-semibold flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{successBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setSuccessBanner(null)}
              className="text-emerald-700 hover:text-emerald-900 p-1"
              aria-label="Dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* KPI Summary Grid */}
        <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>Total Tenants</span>
              <Users className="w-4 h-4 text-[#0D2149]" />
            </div>
            <p className="text-2xl font-black text-[#0D2149] mt-2">{stats?.totalTenants ?? 0}</p>
            <p className="text-[10px] text-stone-500 mt-0.5">Registered restaurants</p>
          </div>

          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>Active Paid</span>
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            </div>
            <p className="text-2xl font-black text-emerald-700 mt-2">
              {stats?.activePaidCount ?? 0}
            </p>
            <p className="text-[10px] text-stone-500 mt-0.5">
              {stats?.manualActiveCount ?? 0} manual •{' '}
              {Math.max(0, (stats?.activePaidCount ?? 0) - (stats?.manualActiveCount ?? 0))} Razorpay
            </p>
          </div>

          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>Free Trial</span>
              <Clock className="w-4 h-4 text-amber-600" />
            </div>
            <p className="text-2xl font-black text-amber-700 mt-2">{stats?.freeTrialCount ?? 0}</p>
            <p className="text-[10px] text-stone-500 mt-0.5">Within 14-day trial</p>
          </div>

          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>Expired</span>
              <AlertTriangle className="w-4 h-4 text-rose-600" />
            </div>
            <p className="text-2xl font-black text-rose-700 mt-2">{stats?.expiredCount ?? 0}</p>
            <p className="text-[10px] text-stone-500 mt-0.5">Locked pending payment</p>
          </div>

          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>Manual Records</span>
              <Banknote className="w-4 h-4 text-indigo-600" />
            </div>
            <p className="text-2xl font-black text-indigo-700 mt-2">
              {stats?.totalManualActivations ?? 0}
            </p>
            <p className="text-[10px] text-stone-500 mt-0.5">
              Total {formatInr(stats?.totalManualRevenueInr ?? 0)}
            </p>
          </div>

          <div className="bg-white rounded-xl border border-stone-200 p-4">
            <div className="flex items-center justify-between text-stone-500 text-[11px] font-semibold">
              <span>This Month Rev</span>
              <IndianRupee className="w-4 h-4 text-[#FF5A1F]" />
            </div>
            <p className="text-2xl font-black text-[#0D2149] mt-2">
              {formatInr(stats?.currentMonthTotalRevenueInr ?? 0)}
            </p>
            <p className="text-[10px] text-stone-500 mt-0.5">
              Manual: {formatInr(stats?.currentMonthManualRevenueInr ?? 0)}
            </p>
          </div>
        </section>

        {/* Monthly Revenue Breakdown */}
        {overview && overview.monthlyRevenue.length > 0 && (
          <section className="bg-white rounded-xl border border-stone-200 overflow-hidden">
            <div className="px-4 py-3 border-b border-stone-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Receipt className="w-4 h-4 text-[#FF5A1F]" />
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-[#0D2149]">
                  Monthly Subscription Revenue Summary
                </h2>
              </div>
              <span className="text-[11px] text-stone-500">
                Plan Rate: ₹{STOQO_MONTHLY_PRICE_INR}/month
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-stone-50 text-stone-500 border-b border-stone-100">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">Month</th>
                    <th className="px-4 py-2.5 font-semibold">Manual (Cash/UPI/Bank)</th>
                    <th className="px-4 py-2.5 font-semibold">Razorpay Verified</th>
                    <th className="px-4 py-2.5 font-semibold text-right">Total Recorded</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {overview.monthlyRevenue.slice(0, 6).map((row) => (
                    <tr key={row.month} className="hover:bg-stone-50/70">
                      <td className="px-4 py-2.5 font-bold text-stone-800">{row.label}</td>
                      <td className="px-4 py-2.5 text-indigo-700 font-semibold">
                        {formatInr(row.manualRevenueInr)}{' '}
                        <span className="text-stone-400 font-normal">({row.manualCount})</span>
                      </td>
                      <td className="px-4 py-2.5 text-sky-700 font-semibold">
                        {formatInr(row.razorpayRevenueInr)}{' '}
                        <span className="text-stone-400 font-normal">({row.razorpayCount})</span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-extrabold text-[#0D2149]">
                        {formatInr(row.totalRevenueInr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Main Workspace: Section Switcher, Search & Status Filters */}
        <section className="bg-white rounded-xl border border-stone-200 overflow-hidden">
          <div className="p-4 border-b border-stone-200 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              {/* Primary Tabs */}
              <div className="inline-flex flex-wrap rounded-lg bg-stone-100 p-1 self-start gap-1">
                <button
                  type="button"
                  onClick={() => setSectionTab('customers')}
                  className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                    sectionTab === 'customers'
                      ? 'bg-[#0D2149] text-white shadow-xs'
                      : 'text-stone-600 hover:text-stone-900'
                  }`}
                >
                  Customers & Tenants ({overview?.tenants.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setSectionTab('deleted')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                    sectionTab === 'deleted'
                      ? 'bg-rose-700 text-white shadow-xs'
                      : 'text-stone-600 hover:text-rose-700'
                  }`}
                >
                  <ShieldOff className="w-3.5 h-3.5" />
                  Deleted Accounts ({overview?.deletedTenants?.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setSectionTab('deletionLogs')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                    sectionTab === 'deletionLogs'
                      ? 'bg-[#0D2149] text-white shadow-xs'
                      : 'text-stone-600 hover:text-stone-900'
                  }`}
                >
                  <Ban className="w-3.5 h-3.5" />
                  Deletion Audit Logs ({overview?.deletionAuditLogs?.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setSectionTab('ledger')}
                  className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                    sectionTab === 'ledger'
                      ? 'bg-[#0D2149] text-white shadow-xs'
                      : 'text-stone-600 hover:text-stone-900'
                  }`}
                >
                  Manual Payment Ledger ({overview?.manualPayments.length ?? 0})
                </button>
              </div>

              {/* Search Bar */}
              <div className="relative flex-1 max-w-md">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search email, phone, name, UID, or Tenant ID..."
                  className="w-full pl-9 pr-8 py-2 rounded-lg border border-stone-200 bg-stone-50/70 text-xs text-stone-900 placeholder:text-stone-400 focus:bg-white focus:outline-none focus:border-[#0D2149]"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-600"
                    aria-label="Clear search"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Status Filters (Customers tab) */}
            {sectionTab === 'customers' && (
              <div className="flex flex-wrap items-center gap-1.5">
                {(['ALL', 'ACTIVE', 'TRIAL', 'EXPIRED', 'MANUAL'] as StatusFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setStatusFilter(f)}
                    className={`px-3 py-1 rounded-md text-[11px] font-bold border transition-colors ${
                      statusFilter === f
                        ? 'bg-[#FF5A1F] text-white border-[#FF5A1F]'
                        : 'bg-white text-stone-600 border-stone-200 hover:bg-stone-50'
                    }`}
                  >
                    {f === 'ALL'
                      ? 'All Tenants'
                      : f === 'ACTIVE'
                      ? 'Active Paid'
                      : f === 'TRIAL'
                      ? 'Free Trial'
                      : f === 'EXPIRED'
                      ? 'Expired'
                      : 'Manual Cash/UPI'}
                  </button>
                ))}
                <span className="ml-auto text-[11px] text-stone-500">
                  Showing <strong className="text-stone-800">{filteredTenants.length}</strong>{' '}
                  customer(s)
                </span>
              </div>
            )}
          </div>

          {/* CUSTOMERS LIST */}
          {sectionTab === 'customers' ? (
            filteredTenants.length === 0 ? (
              <div className="p-10 text-center text-stone-500 text-xs">
                No customer accounts match your current search or filter.
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Customer & Restaurant</th>
                        <th className="px-4 py-3 font-semibold">Tenant ID / UID</th>
                        <th className="px-4 py-3 font-semibold">Registered & Trial Expiry</th>
                        <th className="px-4 py-3 font-semibold">Subscription Status</th>
                        <th className="px-4 py-3 font-semibold">Current Expiry</th>
                        <th className="px-4 py-3 font-semibold text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {filteredTenants.map((tenant) => (
                        <tr key={tenant.tenantId} className="hover:bg-stone-50/70 align-top">
                          <td className="px-4 py-3.5">
                            <p className="font-bold text-[#0D2149] text-sm leading-tight">
                              {tenant.restaurantName}
                            </p>
                            <p className="text-stone-700 font-medium mt-0.5">
                              {tenant.customerName}
                            </p>
                            {tenant.customerEmail && (
                              <p className="text-[11px] text-stone-500">{tenant.customerEmail}</p>
                            )}
                            {tenant.customerPhone && (
                              <p className="text-[11px] text-stone-500">{tenant.customerPhone}</p>
                            )}
                          </td>

                          <td className="px-4 py-3.5 font-mono text-[11px] text-stone-600 space-y-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[10px] font-sans uppercase text-stone-400">
                                Tenant:
                              </span>
                              <span className="truncate max-w-[140px]" title={tenant.tenantId}>
                                {tenant.tenantId}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleCopyText(tenant.tenantId)}
                                className="text-stone-400 hover:text-[#0D2149]"
                                title="Copy Tenant ID"
                              >
                                {copiedId === tenant.tenantId ? (
                                  <Check className="w-3 h-3 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[10px] font-sans uppercase text-stone-400">
                                UID:
                              </span>
                              <span className="truncate max-w-[140px]" title={tenant.ownerUid}>
                                {tenant.ownerUid || 'N/A'}
                              </span>
                              {tenant.ownerUid && (
                                <button
                                  type="button"
                                  onClick={() => handleCopyText(tenant.ownerUid)}
                                  className="text-stone-400 hover:text-[#0D2149]"
                                  title="Copy Firebase UID"
                                >
                                  {copiedId === tenant.ownerUid ? (
                                    <Check className="w-3 h-3 text-emerald-600" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                </button>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3.5 space-y-1">
                            <p className="text-[11px] text-stone-600">
                              <span className="text-stone-400">Reg:</span>{' '}
                              <span className="font-semibold">
                                {formatDateInIST(tenant.registeredAt)}
                              </span>
                            </p>
                            <p className="text-[11px] text-stone-600">
                              <span className="text-stone-400">Trial Ends:</span>{' '}
                              <span className="font-semibold">
                                {formatDateInIST(tenant.trialEndDate)}
                              </span>
                            </p>
                          </td>

                          <td className="px-4 py-3.5 space-y-1.5">
                            <div>{renderStatusBadge(tenant)}</div>
                            <div>{renderSourceBadge(tenant)}</div>
                          </td>

                          <td className="px-4 py-3.5">
                            <p className="font-bold text-stone-900">
                              {formatDateInIST(tenant.currentPeriodEnd || tenant.effectiveExpiryDate)}
                            </p>
                            {tenant.manualActivationCount > 0 && (
                              <p className="text-[10px] text-indigo-700 font-semibold mt-0.5">
                                {tenant.manualActivationCount} manual payment(s)
                              </p>
                            )}
                          </td>

                          <td className="px-4 py-3.5 text-right space-y-1.5">
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => openActivationModal(tenant)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5A1F] hover:bg-[#e54d15] text-white text-[11px] font-bold transition-colors"
                              >
                                <Sparkles className="w-3.5 h-3.5" />
                                {tenant.isPaidActive ? 'Extend / Renew' : 'Activate Manually'}
                              </button>
                              <button
                                type="button"
                                onClick={() => openTenantHistory(tenant)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-200 hover:bg-stone-100 text-stone-700 text-[11px] font-semibold transition-colors"
                                title="View Subscription & Payment History"
                              >
                                <History className="w-3.5 h-3.5" />
                                History
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeletingTenant(tenant)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold transition-colors"
                                title="Delete Restaurant Account (Super Admin Only)"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                Delete Account
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile & Tablet Cards */}
                <div className="lg:hidden divide-y divide-stone-200">
                  {filteredTenants.map((tenant) => (
                    <div key={tenant.tenantId} className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h3 className="font-extrabold text-[#0D2149] text-sm truncate">
                            {tenant.restaurantName}
                          </h3>
                          <p className="text-xs font-medium text-stone-700">{tenant.customerName}</p>
                          {tenant.customerEmail && (
                            <p className="text-[11px] text-stone-500 break-all">
                              {tenant.customerEmail}
                            </p>
                          )}
                          {tenant.customerPhone && (
                            <p className="text-[11px] text-stone-500">{tenant.customerPhone}</p>
                          )}
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          {renderStatusBadge(tenant)}
                          {renderSourceBadge(tenant)}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 bg-stone-50 rounded-lg p-2.5 text-[11px]">
                        <div>
                          <span className="text-stone-400 block">Registered</span>
                          <span className="font-semibold text-stone-800">
                            {formatDateInIST(tenant.registeredAt)}
                          </span>
                        </div>
                        <div>
                          <span className="text-stone-400 block">Trial Expiry</span>
                          <span className="font-semibold text-stone-800">
                            {formatDateInIST(tenant.trialEndDate)}
                          </span>
                        </div>
                        <div>
                          <span className="text-stone-400 block">Current Expiry</span>
                          <span className="font-bold text-[#0D2149]">
                            {formatDateInIST(tenant.currentPeriodEnd || tenant.effectiveExpiryDate)}
                          </span>
                        </div>
                        <div>
                          <span className="text-stone-400 block">Tenant ID</span>
                          <span className="font-mono text-[10px] text-stone-700 break-all">
                            {tenant.tenantId}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openActivationModal(tenant)}
                          className="flex-1 min-w-[160px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e54d15] text-white text-xs font-bold transition-colors"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          {tenant.isPaidActive ? 'Extend / Renew Manually' : 'Activate Subscription Manually'}
                        </button>
                        <button
                          type="button"
                          onClick={() => openTenantHistory(tenant)}
                          className="inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg border border-stone-200 hover:bg-stone-100 text-stone-700 text-xs font-semibold"
                        >
                          <History className="w-3.5 h-3.5" />
                          History
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeletingTenant(tenant)}
                          className="inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Delete Account
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )
          ) : sectionTab === 'deleted' ? (
            /* DELETED / DEACTIVATED ACCOUNTS (STAGED RETENTION & POST-RETENTION PURGE) */
            <div>
              <div className="px-4 py-2.5 bg-rose-50/70 border-b border-rose-100 text-[11px] text-rose-900 flex items-center gap-2">
                <ShieldOff className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                <span>
                  Deactivated restaurant accounts are locked immediately for all users and held for a
                  30-day retention window before operational data purge is unlocked. Historical
                  billing, payments, subscriptions, and audit records are always retained.
                </span>
              </div>

              {filteredDeletedTenants.length === 0 ? (
                <div className="p-10 text-center text-stone-500 text-xs">
                  No deleted or deactivated restaurant accounts.
                </div>
              ) : (
                <div className="divide-y divide-stone-200">
                  {filteredDeletedTenants.map((tenant) => {
                    const retentionMs = tenant.retentionUntil ? Date.parse(tenant.retentionUntil) : NaN;
                    const isPurgeUnlocked =
                      !tenant.operationalDataPurgedAt &&
                      Number.isFinite(retentionMs) &&
                      Date.now() >= retentionMs;
                    return (
                      <div
                        key={tenant.tenantId}
                        className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-stone-50/60"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="font-extrabold text-[#0D2149] text-sm">
                              {tenant.restaurantName}
                            </h3>
                            {tenant.operationalDataPurgedAt ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-stone-200 text-stone-800 text-[10px] font-bold uppercase">
                                Operational Data Purged
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200 text-[10px] font-bold uppercase">
                                Deactivated (Staged)
                              </span>
                            )}
                            {renderStatusBadge(tenant)}
                          </div>

                          <p className="text-xs text-stone-700">
                            Owner: <strong>{tenant.customerName}</strong>
                            {tenant.customerEmail ? ` • ${tenant.customerEmail}` : ''}
                            {tenant.customerPhone ? ` • ${tenant.customerPhone}` : ''}
                          </p>

                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-stone-600">
                            <span className="font-mono text-[10px] text-stone-500">
                              Tenant: {tenant.tenantId}
                            </span>
                            <span>
                              Deleted: <strong>{formatDateTimeInIST(tenant.deletedAt)}</strong>
                              {tenant.deletedByEmail ? ` by ${tenant.deletedByEmail}` : ''}
                            </span>
                            {tenant.operationalDataPurgedAt ? (
                              <span>
                                Purged:{' '}
                                <strong>{formatDateTimeInIST(tenant.operationalDataPurgedAt)}</strong>
                              </span>
                            ) : (
                              <span>
                                Retention Ends:{' '}
                                <strong className="text-[#0D2149]">
                                  {formatDateInIST(tenant.retentionUntil)}
                                </strong>
                              </span>
                            )}
                          </div>

                          {tenant.deletionReason && (
                            <p className="text-[11px] text-stone-600 bg-stone-100 rounded-lg px-2.5 py-1.5 inline-block">
                              <span className="font-semibold text-stone-500">Reason:</span>{' '}
                              {tenant.deletionReason}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => openTenantHistory(tenant)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 hover:bg-stone-100 text-stone-700 text-xs font-semibold"
                          >
                            <History className="w-3.5 h-3.5" />
                            Billing History
                          </button>

                          {!tenant.operationalDataPurgedAt && (
                            <button
                              type="button"
                              onClick={() => openRestoreModal(tenant)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold transition-colors"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              Restore Account
                            </button>
                          )}

                          {!tenant.operationalDataPurgedAt && (
                            <button
                              type="button"
                              disabled={!isPurgeUnlocked}
                              onClick={() => openPurgeModal(tenant)}
                              title={
                                isPurgeUnlocked
                                  ? 'Permanently purge operational data (billing & audit records are preserved)'
                                  : `Locked until retention window ends on ${formatDateInIST(
                                      tenant.retentionUntil
                                    )}`
                              }
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                                isPurgeUnlocked
                                  ? 'bg-rose-700 hover:bg-rose-800 text-white'
                                  : 'bg-stone-100 text-stone-400 border border-stone-200 cursor-not-allowed'
                              }`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              {isPurgeUnlocked
                                ? 'Purge Operational Data'
                                : `Purge Locked (${formatDateInIST(tenant.retentionUntil)})`}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : sectionTab === 'deletionLogs' ? (
            /* IMMUTABLE ACCOUNT DELETION & SUBSCRIPTION CANCELLATION AUDIT LOGS */
            <div>
              <div className="px-4 py-2.5 bg-amber-50/70 border-b border-amber-100 text-[11px] text-amber-950 flex items-center gap-2">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-amber-700" />
                <span>
                  Append-only immutable audit log of every Super Admin subscription cancellation,
                  account deactivation, restoration, and operational data purge. Records cannot be
                  edited or deleted.
                </span>
              </div>

              {filteredDeletionAuditLogs.length === 0 ? (
                <div className="p-10 text-center text-stone-500 text-xs">
                  No account deletion or subscription cancellation audit records yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Timestamp (IST)</th>
                        <th className="px-4 py-3 font-semibold">Action</th>
                        <th className="px-4 py-3 font-semibold">Restaurant</th>
                        <th className="px-4 py-3 font-semibold">Admin</th>
                        <th className="px-4 py-3 font-semibold">Subscription & Cancellation</th>
                        <th className="px-4 py-3 font-semibold">Lifecycle Status</th>
                        <th className="px-4 py-3 font-semibold">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {filteredDeletionAuditLogs.map((log) => {
                        const actionBadgeStyle: Record<AdminDeletionAuditAction, string> = {
                          SUBSCRIPTION_CANCELLED:
                            'bg-amber-50 text-amber-800 border-amber-200',
                          SUBSCRIPTION_CANCEL_FAILED:
                            'bg-rose-50 text-rose-800 border-rose-300',
                          RESTAURANT_ACCOUNT_DELETED:
                            'bg-rose-100 text-rose-900 border-rose-300',
                          RESTAURANT_ACCOUNT_RESTORED:
                            'bg-emerald-50 text-emerald-800 border-emerald-200',
                          RESTAURANT_OPERATIONAL_DATA_PURGED:
                            'bg-stone-200 text-stone-900 border-stone-300',
                        };
                        return (
                          <tr key={log.id} className="hover:bg-stone-50/70 align-top">
                            <td className="px-4 py-3 whitespace-nowrap">
                              <p className="font-semibold text-stone-800">
                                {formatDateTimeInIST(log.timestamp)}
                              </p>
                              <p className="font-mono text-[10px] text-stone-400 mt-0.5">
                                {log.id}
                              </p>
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <span
                                className={`inline-block px-2 py-0.5 rounded border text-[10px] font-bold uppercase ${
                                  actionBadgeStyle[log.action] ||
                                  'bg-stone-100 text-stone-700 border-stone-200'
                                }`}
                              >
                                {log.action.replace(/_/g, ' ')}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              <p className="font-bold text-[#0D2149]">{log.restaurantName}</p>
                              <p className="font-mono text-[10px] text-stone-400">
                                {log.tenantId}
                              </p>
                            </td>
                            <td className="px-4 py-3 text-[11px]">
                              <p className="font-semibold text-stone-800">{log.adminEmail}</p>
                              <p className="font-mono text-[10px] text-stone-400 truncate max-w-[130px]">
                                {log.adminUid}
                              </p>
                            </td>
                            <td className="px-4 py-3 text-[11px] space-y-0.5">
                              <p>
                                <span className="text-stone-400">Prev:</span>{' '}
                                <span className="font-semibold text-stone-800">
                                  {log.previousSubscriptionStatus}
                                </span>
                                {log.hadActiveSubscription ? ' (Active)' : ''}
                              </p>
                              <p>
                                <span className="text-stone-400">Cancel:</span>{' '}
                                <span className="font-semibold text-stone-800">
                                  {log.cancellationRequested
                                    ? `${log.cancellationResult}${
                                        log.cancellationMode ? ` (${log.cancellationMode})` : ''
                                      }`
                                    : 'Not Requested'}
                                </span>
                              </p>
                              {log.razorpaySubscriptionId && (
                                <p className="font-mono text-[10px] text-stone-500">
                                  {log.razorpaySubscriptionId}
                                </p>
                              )}
                              {log.cancellationError && (
                                <p className="text-[10px] text-rose-700 font-semibold break-words max-w-[220px]">
                                  Error: {log.cancellationError}
                                </p>
                              )}
                            </td>
                            <td className="px-4 py-3 text-[11px] space-y-0.5 whitespace-nowrap">
                              <p className="font-semibold text-stone-800">
                                {log.deactivationStatus}
                              </p>
                              <p className="text-[10px] text-stone-500">
                                {log.permanentDeletionStatus}
                              </p>
                              {log.revokedUsersCount > 0 && (
                                <p className="text-[10px] text-stone-500">
                                  Revoked {log.revokedUsersCount} user(s)
                                </p>
                              )}
                              {log.purgedOperationalDocsCount > 0 && (
                                <p className="text-[10px] text-stone-500">
                                  Purged {log.purgedOperationalDocsCount} operational doc(s)
                                </p>
                              )}
                            </td>
                            <td className="px-4 py-3 max-w-[220px] text-[11px] text-stone-700 break-words">
                              {log.deletionReason || '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            /* MANUAL PAYMENT AUDIT LEDGER (IMMUTABLE) */
            <div>
              <div className="px-4 py-2.5 bg-indigo-50/60 border-b border-indigo-100 text-[11px] text-indigo-900 flex items-center gap-2">
                <FileText className="w-3.5 h-3.5 shrink-0 text-indigo-600" />
                <span>
                  Append-only immutable audit ledger of all Cash, UPI, and Bank Transfer
                  activations. Records cannot be modified or deleted.
                </span>
              </div>

              {filteredLedger.length === 0 ? (
                <div className="p-10 text-center text-stone-500 text-xs">
                  No manual payment activation records yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Timestamp (IST)</th>
                        <th className="px-4 py-3 font-semibold">Customer & Tenant</th>
                        <th className="px-4 py-3 font-semibold">Amount & Method</th>
                        <th className="px-4 py-3 font-semibold">Validity Window</th>
                        <th className="px-4 py-3 font-semibold">Reference / Notes</th>
                        <th className="px-4 py-3 font-semibold">Activated By</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {filteredLedger.map((rec) => (
                        <tr key={rec.id} className="hover:bg-stone-50/70 align-top">
                          <td className="px-4 py-3 whitespace-nowrap">
                            <p className="font-semibold text-stone-800">
                              {formatDateTimeInIST(rec.timestamp)}
                            </p>
                            <p className="font-mono text-[10px] text-stone-400 mt-0.5">{rec.id}</p>
                          </td>
                          <td className="px-4 py-3">
                            <p className="font-bold text-[#0D2149]">{rec.restaurantName}</p>
                            <p className="text-[11px] text-stone-600">
                              {rec.customerName} {rec.customerEmail ? `• ${rec.customerEmail}` : ''}
                            </p>
                            <p className="font-mono text-[10px] text-stone-400">
                              Tenant: {rec.tenantId}
                            </p>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <p className="font-extrabold text-emerald-700">
                              {formatInr(rec.amount)}
                            </p>
                            <span className="inline-block mt-0.5 px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold">
                              {rec.paymentMethod} • {rec.durationMonths} mo
                            </span>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap text-[11px]">
                            <p>
                              <span className="text-stone-400">Start:</span>{' '}
                              <span className="font-semibold">
                                {formatDateInIST(rec.effectiveStartDate)}
                              </span>
                            </p>
                            <p>
                              <span className="text-stone-400">Expires:</span>{' '}
                              <span className="font-bold text-[#0D2149]">
                                {formatDateInIST(rec.expiryDate)}
                              </span>
                            </p>
                          </td>
                          <td className="px-4 py-3 max-w-[220px]">
                            <p className="font-semibold text-stone-800 break-words">
                              {rec.paymentReference || '—'}
                            </p>
                            {rec.paymentNotes && (
                              <p className="text-[11px] text-stone-500 mt-0.5 break-words">
                                {rec.paymentNotes}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-[11px]">
                            <p className="font-semibold text-stone-700">{rec.adminEmail}</p>
                            <p className="text-[10px] text-stone-400 font-mono">{rec.activationSource}</p>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </section>
      </main>

      {/* =================================================================== */}
      {/* MANUAL SUBSCRIPTION ACTIVATION MODAL                                */}
      {/* =================================================================== */}
      {activatingTenant && activationPreview && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-lg overflow-hidden my-auto">
            <div className="bg-[#0D2149] text-white px-5 py-4 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-extrabold">Activate Subscription Manually</h2>
                <p className="text-[11px] text-slate-300 mt-0.5">
                  Record offline Cash / UPI / Bank Transfer payment
                </p>
              </div>
              <button
                type="button"
                onClick={closeActivationModal}
                disabled={submitting}
                className="p-1 rounded-lg hover:bg-white/10 text-slate-300 hover:text-white"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
              {/* Target Customer Summary */}
              <div className="rounded-xl bg-stone-50 border border-stone-200 p-3.5 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-extrabold text-[#0D2149] text-sm">
                    {activatingTenant.restaurantName}
                  </span>
                  {renderStatusBadge(activatingTenant)}
                </div>
                <p className="text-stone-700">
                  {activatingTenant.customerName}
                  {activatingTenant.customerEmail ? ` • ${activatingTenant.customerEmail}` : ''}
                </p>
                <p className="font-mono text-[10px] text-stone-500">
                  Tenant ID: {activatingTenant.tenantId}
                </p>
              </div>

              {modalError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-semibold text-rose-700">
                  {modalError}
                </div>
              )}

              {/* Duration Selector */}
              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1.5">
                  Subscription Duration
                </label>
                <div className="grid grid-cols-4 gap-2">
                  {DURATION_OPTIONS.map((opt) => (
                    <button
                      key={opt.months}
                      type="button"
                      disabled={submitting}
                      onClick={() => handleDurationChange(opt.months)}
                      className={`py-2 px-2 rounded-lg text-xs font-bold border transition-colors ${
                        durationMonths === opt.months
                          ? 'bg-[#0D2149] text-white border-[#0D2149]'
                          : 'bg-white text-stone-700 border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Amount & Payment Method */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Amount Received (₹ INR)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={500000}
                    step="1"
                    disabled={submitting}
                    value={amountInput}
                    onChange={(e) => {
                      setAmountInput(e.target.value);
                      setAmountTouched(true);
                      setConfirmStep(false);
                    }}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 text-sm font-bold text-[#0D2149] focus:outline-none focus:border-[#0D2149]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Payment Method
                  </label>
                  <select
                    disabled={submitting}
                    value={paymentMethod}
                    onChange={(e) => {
                      setPaymentMethod(e.target.value as ManualPaymentMethod);
                      setConfirmStep(false);
                    }}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 text-sm font-semibold text-stone-800 bg-white focus:outline-none focus:border-[#0D2149]"
                  >
                    {PAYMENT_METHOD_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Activation Date */}
              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Activation Date
                </label>
                <div className="relative">
                  <Calendar className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="date"
                    disabled={submitting}
                    value={activationDate}
                    onChange={(e) => {
                      setActivationDate(e.target.value);
                      setConfirmStep(false);
                    }}
                    className="w-full pl-9 pr-3 py-2 rounded-lg border border-stone-300 text-sm font-semibold text-stone-800 focus:outline-none focus:border-[#0D2149]"
                  />
                </div>
              </div>

              {/* Auto-Calculated Expiry Date Preview */}
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-emerald-800">Calculated Expiry Date:</span>
                  <span className="font-extrabold text-emerald-900 text-sm">
                    {formatDateInIST(activationPreview.expiryIso)}
                  </span>
                </div>
                <p className="text-[11px] text-emerald-800">
                  {activationPreview.extendsExistingPaid
                    ? `Existing active paid access preserved: extending ${durationMonths} calendar month(s) from ${formatDateInIST(
                        activationPreview.existingPaidEndIso
                      )} (never shortens current entitlement).`
                    : `Activates for exactly ${durationMonths} calendar month(s) starting ${formatDateInIST(
                        activationPreview.effectiveStartIso
                      )}. Marked as MANUAL_ADMIN (not Razorpay).`}
                </p>
              </div>

              {/* Reference & Notes */}
              <div className="grid grid-cols-1 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Payment Reference (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    disabled={submitting}
                    value={paymentReference}
                    onChange={(e) => setPaymentReference(e.target.value)}
                    placeholder="e.g. UPI UTR, Cash Receipt #, Bank Txn Ref"
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs text-stone-800 focus:outline-none focus:border-[#0D2149]"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Admin Notes (Optional)
                  </label>
                  <textarea
                    rows={2}
                    maxLength={500}
                    disabled={submitting}
                    value={paymentNotes}
                    onChange={(e) => setPaymentNotes(e.target.value)}
                    placeholder="e.g. Collected ₹699 cash directly from restaurant owner"
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs text-stone-800 focus:outline-none focus:border-[#0D2149]"
                  />
                </div>
              </div>

              {/* Confirmation Banner */}
              {confirmStep && (
                <div className="rounded-xl bg-amber-50 border border-amber-300 p-3 text-xs text-amber-950 font-semibold">
                  Confirm manual activation of{' '}
                  <strong>{activatingTenant.restaurantName}</strong> for{' '}
                  <strong>{durationMonths} month(s)</strong> ({formatInr(Number(amountInput))} via{' '}
                  <strong>{paymentMethod}</strong>), expiring{' '}
                  <strong>{formatDateInIST(activationPreview.expiryIso)}</strong>? This creates an
                  immutable audit record.
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-100">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={closeActivationModal}
                  className="px-4 py-2 rounded-lg border border-stone-200 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleConfirmManualActivation}
                  className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-extrabold text-white transition-colors disabled:opacity-60 ${
                    confirmStep
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-[#FF5A1F] hover:bg-[#e54d15]'
                  }`}
                >
                  {submitting ? (
                    <>
                      <div className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                      Activating...
                    </>
                  ) : confirmStep ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Confirm & Activate Now
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5" />
                      Review & Activate
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* PER-TENANT SUBSCRIPTION HISTORY MODAL                               */}
      {/* =================================================================== */}
      {historyTenant && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-2xl overflow-hidden my-auto">
            <div className="bg-[#0D2149] text-white px-5 py-4 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-extrabold">
                  Subscription History — {historyTenant.restaurantName}
                </h2>
                <p className="text-[11px] text-slate-300 font-mono mt-0.5">
                  Tenant: {historyTenant.tenantId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryTenant(null)}
                className="p-1 rounded-lg hover:bg-white/10 text-slate-300 hover:text-white"
                aria-label="Close history"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[78vh] overflow-y-auto">
              {historyLoading ? (
                <div className="py-8 flex items-center justify-center gap-2 text-xs text-stone-500">
                  <div className="w-4 h-4 rounded-full border-2 border-stone-300 border-t-[#FF5A1F] animate-spin" />
                  Loading tenant subscription history...
                </div>
              ) : historyError ? (
                <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700 font-semibold">
                  {historyError}
                </div>
              ) : historyData ? (
                <>
                  {/* Current Subscription Snapshot */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 bg-stone-50 rounded-xl border border-stone-200 p-3.5 text-xs">
                    <div>
                      <span className="text-[10px] text-stone-400 uppercase block">Status</span>
                      <span className="font-extrabold text-[#0D2149]">
                        {historyData.entitlement?.status || 'N/A'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-stone-400 uppercase block">Source</span>
                      <span className="font-bold text-stone-800">
                        {historyData.subscription?.paymentSource ||
                          historyData.entitlement?.paymentSource ||
                          'TRIAL'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-stone-400 uppercase block">Trial Expiry</span>
                      <span className="font-semibold text-stone-800">
                        {formatDateInIST(historyData.entitlement?.trialEndDate)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-stone-400 uppercase block">
                        Current Expiry
                      </span>
                      <span className="font-extrabold text-emerald-700">
                        {formatDateInIST(historyData.entitlement?.effectiveExpiryDate)}
                      </span>
                    </div>
                  </div>

                  {/* Manual Payment Audit History */}
                  <div>
                    <h3 className="text-xs font-extrabold uppercase tracking-wider text-stone-600 mb-2">
                      Manual Payment Records ({historyData.manualPayments.length})
                    </h3>
                    {historyData.manualPayments.length === 0 ? (
                      <p className="text-xs text-stone-500 bg-stone-50 rounded-lg p-4 text-center">
                        No manual Cash / UPI / Bank Transfer activations recorded for this tenant.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {historyData.manualPayments.map((mp) => (
                          <div
                            key={mp.id}
                            className="rounded-xl border border-stone-200 p-3.5 text-xs space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-extrabold text-emerald-700 text-sm">
                                {formatInr(mp.amount)} • {mp.paymentMethod} ({mp.durationMonths}{' '}
                                month{mp.durationMonths > 1 ? 's' : ''})
                              </span>
                              <span className="text-[11px] text-stone-500">
                                {formatDateTimeInIST(mp.timestamp)}
                              </span>
                            </div>
                            <p className="text-stone-700">
                              Valid: <strong>{formatDateInIST(mp.effectiveStartDate)}</strong> →{' '}
                              <strong className="text-[#0D2149]">
                                {formatDateInIST(mp.expiryDate)}
                              </strong>
                            </p>
                            {(mp.paymentReference || mp.paymentNotes) && (
                              <p className="text-stone-600">
                                {mp.paymentReference ? `Ref: ${mp.paymentReference}` : ''}
                                {mp.paymentReference && mp.paymentNotes ? ' • ' : ''}
                                {mp.paymentNotes}
                              </p>
                            )}
                            <p className="text-[10px] text-stone-400 font-mono">
                              Admin: {mp.adminEmail} • Record: {mp.id}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-100">
                {!historyTenant.isDeleted && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = historyTenant;
                      setHistoryTenant(null);
                      openActivationModal(target);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e54d15] text-white text-xs font-bold"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Activate / Renew Manually
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setHistoryTenant(null)}
                  className="px-3.5 py-2 rounded-lg border border-stone-200 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* SUPER ADMIN DELETE RESTAURANT ACCOUNT MODAL (2-STEP + SUB CHECK)    */}
      {/* =================================================================== */}
      {deletingTenant && (
        <DeleteRestaurantAccountModal
          tenant={deletingTenant}
          onClose={() => setDeletingTenant(null)}
          onSubscriptionChanged={() => {
            loadOverview(true);
          }}
          onDeleted={async (result) => {
            setSuccessBanner(
              result.message ||
                `Deactivated ${result.restaurantName}. All restaurant access revoked immediately; operational data retained until ${formatDateInIST(
                  result.retentionUntil
                )}.`
            );
            setDeletingTenant(null);
            await loadOverview(true);
          }}
        />
      )}

      {/* =================================================================== */}
      {/* RESTORE STAGED DELETED ACCOUNT MODAL                                */}
      {/* =================================================================== */}
      {restoringTenant && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-md overflow-hidden my-auto">
            <div className="bg-emerald-800 text-white px-5 py-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <RotateCcw className="w-4 h-4" />
                <h2 className="text-sm font-extrabold">Restore Restaurant Account</h2>
              </div>
              <button
                type="button"
                disabled={restoringSubmitting}
                onClick={() => setRestoringTenant(null)}
                className="p-1 rounded-lg hover:bg-white/10 text-emerald-100"
                aria-label="Close restore modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <p className="text-stone-700 leading-relaxed">
                Restore <strong className="text-[#0D2149]">{restoringTenant.restaurantName}</strong>{' '}
                back to active status? The registered owner&apos;s access will be reinstated. Team
                members previously revoked during deactivation will need to be re-authorized if
                still required.
              </p>

              {restoreError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-rose-700 font-semibold">
                  {restoreError}
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Restoration Note (Optional)
                </label>
                <textarea
                  rows={2}
                  maxLength={400}
                  disabled={restoringSubmitting}
                  value={restoreReason}
                  onChange={(e) => setRestoreReason(e.target.value)}
                  placeholder="e.g. Owner requested reactivation within 30-day retention window"
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs text-stone-800 focus:outline-none focus:border-emerald-700"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-100">
                <button
                  type="button"
                  disabled={restoringSubmitting}
                  onClick={() => setRestoringTenant(null)}
                  className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold hover:bg-stone-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={restoringSubmitting}
                  onClick={handleConfirmRestore}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-bold disabled:opacity-60"
                >
                  {restoringSubmitting ? (
                    <>
                      <div className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                      Restoring...
                    </>
                  ) : (
                    <>
                      <RotateCcw className="w-3.5 h-3.5" />
                      Confirm Restore
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* POST-RETENTION OPERATIONAL DATA PURGE MODAL                         */}
      {/* =================================================================== */}
      {purgingTenant && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border border-rose-200 shadow-xl w-full max-w-lg overflow-hidden my-auto">
            <div className="bg-rose-800 text-white px-5 py-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="w-4 h-4" />
                <div>
                  <h2 className="text-sm font-extrabold">
                    Permanently Purge Operational Data
                  </h2>
                  <p className="text-[11px] text-rose-100">
                    Retention window expired on {formatDateInIST(purgingTenant.retentionUntil)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={purgingSubmitting}
                onClick={() => setPurgingTenant(null)}
                className="p-1 rounded-lg hover:bg-white/10 text-rose-100"
                aria-label="Close purge modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="rounded-xl bg-rose-50 border border-rose-200 p-3.5 text-rose-950 space-y-1.5">
                <p className="font-extrabold">This action cannot be undone.</p>
                <p>
                  All operational store records (items, departments, stock issues, wastage, counts,
                  purchase orders, notifications, recipes, and WhatsApp logs) for{' '}
                  <strong>{purgingTenant.restaurantName}</strong> will be permanently removed.
                </p>
                <p className="text-rose-800 font-semibold">
                  Legally required financial records (subscriptions, purchase bills, vendor
                  payments, manual payment ledger, and audit logs) will remain preserved.
                </p>
              </div>

              {purgeError && (
                <div className="rounded-lg bg-rose-50 border border-rose-300 px-3 py-2 text-rose-800 font-semibold">
                  {purgeError}
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Type exact restaurant name to confirm:{' '}
                  <span className="font-mono text-rose-700 normal-case">
                    {purgingTenant.restaurantName}
                  </span>
                </label>
                <input
                  type="text"
                  disabled={purgingSubmitting}
                  value={purgeConfirmName}
                  onChange={(e) => setPurgeConfirmName(e.target.value)}
                  placeholder={purgingTenant.restaurantName}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs font-semibold text-stone-900 focus:outline-none focus:border-rose-700"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Purge Note (Optional)
                </label>
                <input
                  type="text"
                  maxLength={300}
                  disabled={purgingSubmitting}
                  value={purgeReason}
                  onChange={(e) => setPurgeReason(e.target.value)}
                  placeholder="e.g. Post-30-day retention operational cleanup"
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 text-xs text-stone-800 focus:outline-none focus:border-rose-700"
                />
              </div>

              <label className="flex items-start gap-2.5 p-3 rounded-xl bg-stone-50 border border-stone-200 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={purgingSubmitting}
                  checked={purgeConfirmChecked}
                  onChange={(e) => setPurgeConfirmChecked(e.target.checked)}
                  className="mt-0.5 rounded border-stone-300 text-rose-700 focus:ring-rose-700"
                />
                <span className="text-stone-700 leading-relaxed">
                  I understand this permanently deletes operational data for{' '}
                  <strong>{purgingTenant.restaurantName}</strong> while retaining required
                  financial, subscription, and audit records.
                </span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-100">
                <button
                  type="button"
                  disabled={purgingSubmitting}
                  onClick={() => setPurgingTenant(null)}
                  className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold hover:bg-stone-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={
                    purgingSubmitting ||
                    !purgeConfirmChecked ||
                    purgeConfirmName.trim() !== purgingTenant.restaurantName.trim()
                  }
                  onClick={handleConfirmPurge}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-extrabold disabled:opacity-50"
                >
                  {purgingSubmitting ? (
                    <>
                      <div className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                      Purging...
                    </>
                  ) : (
                    <>
                      <Trash2 className="w-3.5 h-3.5" />
                      Permanently Purge Operational Data
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
