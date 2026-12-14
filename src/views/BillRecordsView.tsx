import React, { useEffect, useMemo, useState } from 'react';
import {
  Receipt,
  IndianRupee,
  Building2,
  CalendarDays,
  Search,
  Eye,
  Printer,
  Download,
  FileText,
  FilterX,
  AlertTriangle,
  ExternalLink,
  PackageCheck,
  FileSpreadsheet,
  Lock,
  ShieldAlert,
  History,
  CheckCircle2,
} from 'lucide-react';
import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import { BillCorrectionRecord, Purchase } from '../types';
import { getPurchasePaymentInfo } from '../services/calculations';
import { checkIsPlatformAdmin } from '../services/adminService';
import {
  isBillLockedForEditing,
  subscribeToBillCorrections,
} from '../services/procurementService';
import { BillCorrectionModal } from '../components/bills/BillCorrectionModal';
import {
  exportInwardPurchaseBillPdf,
  exportToCsv,
  exportToPdf,
} from '../services/exportService';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { Modal } from '../components/common/Modal';
import {
  BillDatePreset,
  BillSourceFilter,
  BillTreatmentFilter,
  computeBillFinancialBreakdown,
  computeBillRecordsDashboardSummary,
  deduplicateBills,
  filterBills,
  getBillDateRangeBounds,
  getBillItemStockTreatment,
  normalizeBillDateKey,
  resolveBillSource,
} from '../utils/billRecords';
import {
  formatDateKeyReadable,
  formatDateTimeInTimeZone,
  getLocalDateKey,
  resolveSafeTimeZone,
} from '../utils/issueManagement';

const DATE_PRESETS: { id: BillDatePreset; label: string }[] = [
  { id: 'ALL', label: 'All Bills' },
  { id: 'TODAY', label: 'Today' },
  { id: 'YESTERDAY', label: 'Yesterday' },
  { id: 'LAST_7_DAYS', label: 'Last 7 Days' },
  { id: 'THIS_MONTH', label: 'This Month' },
  { id: 'CUSTOM', label: 'Custom Range' },
];

export const BillRecordsView: React.FC = () => {
  const { activeRestaurant, activeRestaurantId, activeRole, user } = useAuth();
  const currencySymbol = activeRestaurant?.currencySymbol || '₹';
  const timeZone = resolveSafeTimeZone(activeRestaurant?.timezone);

  const [rawPurchases, setRawPurchases] = useState<Purchase[]>([]);
  const [billCorrections, setBillCorrections] = useState<BillCorrectionRecord[]>([]);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filters
  const [datePreset, setDatePreset] = useState<BillDatePreset>('ALL');
  const [customFromDate, setCustomFromDate] = useState<string>(() =>
    getLocalDateKey(new Date(), timeZone)
  );
  const [customToDate, setCustomToDate] = useState<string>(() =>
    getLocalDateKey(new Date(), timeZone)
  );
  const [sourceFilter, setSourceFilter] = useState<BillSourceFilter>('ALL');
  const [treatmentFilter, setTreatmentFilter] = useState<BillTreatmentFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Bill Details Modal & Authorized Post-Receiving Correction Modal
  const [viewingBillId, setViewingBillId] = useState<string | null>(null);
  const [correctingBill, setCorrectingBill] = useState<Purchase | null>(null);
  const [correctionSuccessMsg, setCorrectionSuccessMsg] = useState<string | null>(null);

  const canApplyBillCorrection = activeRole === 'OWNER' || isPlatformAdmin;

  useEffect(() => {
    let active = true;
    if (!user?.uid) {
      setIsPlatformAdmin(false);
      return;
    }
    checkIsPlatformAdmin()
      .then((res) => {
        if (active) setIsPlatformAdmin(Boolean(res?.isAdmin));
      })
      .catch(() => {
        if (active) setIsPlatformAdmin(false);
      });
    return () => {
      active = false;
    };
  }, [user?.uid]);

  useEffect(() => {
    if (!activeRestaurantId) return;
    setLoading(true);
    setLoadError(null);

    const billsQuery = query(
      collection(db, 'restaurants', activeRestaurantId, 'purchases'),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(
      billsQuery,
      (snap) => {
        const list = snap.docs.map((d) => {
          const data = d.data() as Purchase;
          return { ...data, id: d.id };
        });
        setRawPurchases(list);
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load bill records:', err);
        setLoadError('Unable to load bill records right now. Please check your connection or permissions.');
        setLoading(false);
      }
    );

    const unsubscribeCorrections = subscribeToBillCorrections(activeRestaurantId, (records) => {
      setBillCorrections(records);
    });

    return () => {
      unsubscribe();
      unsubscribeCorrections();
    };
  }, [activeRestaurantId]);

  const allBills = useMemo(
    () => deduplicateBills(rawPurchases, timeZone),
    [rawPurchases, timeZone]
  );

  const correctionsByBillId = useMemo(() => {
    const map = new Map<string, BillCorrectionRecord[]>();
    billCorrections.forEach((rec) => {
      const list = map.get(rec.originalBillId) || [];
      list.push(rec);
      map.set(rec.originalBillId, list);
    });
    return map;
  }, [billCorrections]);

  const viewingBill = useMemo(
    () => (viewingBillId ? allBills.find((b) => b.id === viewingBillId) || null : null),
    [allBills, viewingBillId]
  );

  const activeDateRange = useMemo(
    () =>
      getBillDateRangeBounds(
        datePreset,
        timeZone,
        customFromDate,
        customToDate
      ),
    [datePreset, timeZone, customFromDate, customToDate]
  );

  const filteredBills = useMemo(
    () =>
      filterBills({
        bills: allBills,
        searchQuery,
        sourceFilter,
        treatmentFilter,
        dateRange: activeDateRange,
        timeZone,
      }),
    [allBills, searchQuery, sourceFilter, treatmentFilter, activeDateRange, timeZone]
  );

  const summary = useMemo(
    () =>
      computeBillRecordsDashboardSummary({
        allBills,
        filteredBills,
        timeZone,
      }),
    [allBills, filteredBills, timeZone]
  );

  const hasActiveFilters =
    datePreset !== 'ALL' ||
    sourceFilter !== 'ALL' ||
    treatmentFilter !== 'ALL' ||
    searchQuery.trim().length > 0;

  const handleResetFilters = () => {
    setDatePreset('ALL');
    setSourceFilter('ALL');
    setTreatmentFilter('ALL');
    setSearchQuery('');
  };

  const formatMoney = (amount: number): string =>
    `${currencySymbol}${Number(amount || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const handleExportCsv = () => {
    const headers = [
      'Bill Number',
      'Vendor Name',
      'Invoice Date',
      'Entry Date',
      'Source',
      'PO Number',
      'Items Count',
      'Stock Subtotal',
      'Non-Stock Subtotal',
      'Tax / GST',
      'Grand Total',
      'Payment Status',
    ];

    const rows = filteredBills.map((bill) => {
      const breakdown = computeBillFinancialBreakdown(bill);
      const source = resolveBillSource(bill);
      const payInfo = getPurchasePaymentInfo(bill);
      return [
        bill.billNumber || '',
        bill.vendorName || '',
        normalizeBillDateKey(bill, timeZone),
        formatDateTimeInTimeZone(bill.receivedAt || bill.createdAt, timeZone),
        source === 'PURCHASE_ORDER' ? 'Purchase Order' : 'Purchase Inward',
        bill.poNumber || '',
        Array.isArray(bill.items) ? bill.items.length : 0,
        breakdown.stockSubtotal.toFixed(2),
        breakdown.nonStockSubtotal.toFixed(2),
        breakdown.taxAmount.toFixed(2),
        breakdown.grandTotal.toFixed(2),
        payInfo.displayStatus,
      ];
    });

    exportToCsv(
      `stoqo_bill_records_${getLocalDateKey(new Date(), timeZone)}`,
      headers,
      rows
    );
  };

  const handleExportSummaryPdf = () => {
    const headers = [
      'Bill #',
      'Vendor',
      'Bill Date',
      'Source',
      'Items',
      'Amount',
      'Status',
    ];

    const rows = filteredBills.map((bill) => {
      const breakdown = computeBillFinancialBreakdown(bill);
      const source = resolveBillSource(bill);
      const payInfo = getPurchasePaymentInfo(bill);
      return [
        bill.billNumber || '—',
        bill.vendorName || 'Vendor',
        formatDateKeyReadable(normalizeBillDateKey(bill, timeZone)),
        source === 'PURCHASE_ORDER'
          ? `PO (${bill.poNumber || 'Receipt'})`
          : 'Inward',
        Array.isArray(bill.items) ? bill.items.length : 0,
        `${currencySymbol}${breakdown.grandTotal.toFixed(2)}`,
        payInfo.displayStatus,
      ];
    });

    exportToPdf(
      'Bill Records Register',
      activeRestaurant?.name || 'Restaurant',
      headers,
      rows,
      {
        restaurantAddress: activeRestaurant?.address,
        dateRangeLabel: activeDateRange.label,
        timezone: timeZone,
        rightMetaLabel: `Total Bills: ${summary.totalBills}`,
        summaryCards: [
          {
            label: 'Total Bills',
            value: String(summary.totalBills),
            accent: 'navy',
          },
          {
            label: 'Stock Purchases',
            value: formatMoney(summary.stockPurchasesTotal),
            accent: 'green',
          },
          {
            label: 'Non-Stock (Bill Only)',
            value: formatMoney(summary.nonStockPurchasesTotal),
            accent: 'orange',
          },
          {
            label: 'Overall Total',
            value: formatMoney(summary.overallPurchaseTotal),
            accent: 'navy',
          },
        ],
        totalsRow: [
          'TOTAL',
          `${summary.totalVendors} Vendors`,
          '',
          `${summary.poBillsCount} PO / ${summary.inwardBillsCount} Inward`,
          '',
          `${currencySymbol}${summary.totalPurchaseAmount.toFixed(2)}`,
          '',
        ],
      }
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-stone-900 tracking-tight flex items-center gap-2">
            <Receipt className="w-5 h-5 text-amber-600 shrink-0" />
            <span>Bill Records</span>
          </h1>
          <p className="text-xs text-stone-500 mt-1">
            Unified supplier invoice ledger across received Purchase Orders, Purchase Inward bills, and historical records.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            id="export-bill-records-csv-btn"
            type="button"
            onClick={handleExportCsv}
            disabled={filteredBills.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 sm:py-2 bg-white border border-stone-200 hover:bg-stone-50 text-stone-700 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            id="export-bill-records-pdf-btn"
            type="button"
            onClick={handleExportSummaryPdf}
            disabled={filteredBills.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 sm:py-2 bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-semibold rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Export PDF</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Top 4 KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          id="kpi-total-bills"
          title="Total Bills"
          value={summary.totalBills}
          subtitle={`${summary.poBillsCount} from PO · ${summary.inwardBillsCount} Purchase Inward`}
          icon={Receipt}
          colorClass="bg-amber-500/10 text-amber-600 border-amber-200/60"
        />
        <StatCard
          id="kpi-total-purchase-amount"
          title="Total Purchase Amount"
          value={formatMoney(summary.totalPurchaseAmount)}
          subtitle={
            summary.taxRecordedTotal > 0
              ? `Includes ${formatMoney(summary.taxRecordedTotal)} historical GST`
              : 'Stock + Non-Stock combined'
          }
          icon={IndianRupee}
          colorClass="bg-emerald-500/10 text-emerald-600 border-emerald-200/60"
        />
        <StatCard
          id="kpi-total-vendors"
          title="Total Vendors"
          value={summary.totalVendors}
          subtitle="Distinct suppliers in current view"
          icon={Building2}
          colorClass="bg-sky-500/10 text-sky-600 border-sky-200/60"
        />
        <StatCard
          id="kpi-this-month-bills"
          title="Total Bills This Month"
          value={summary.thisMonthBillsCount}
          subtitle={`Month value: ${formatMoney(summary.thisMonthTotalAmount)}`}
          icon={CalendarDays}
          colorClass="bg-stone-900/5 text-stone-700 border-stone-200"
        />
      </div>

      {/* Purchase Type Summary Strip (Zero Double-Counting) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="bg-white rounded-xl border border-stone-200 px-4 py-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
              Stock Purchases
            </p>
            <p className="text-[11px] text-stone-500 truncate">Added to live inventory stock</p>
          </div>
          <span className="text-base font-bold text-stone-900 font-mono tabular-nums shrink-0">
            {formatMoney(summary.stockPurchasesTotal)}
          </span>
        </div>

        <div className="bg-white rounded-xl border border-stone-200 px-4 py-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-600">
              Non-Stock Purchases
            </p>
            <p className="text-[11px] text-stone-500 truncate">Bill record only (no stock impact)</p>
          </div>
          <span className="text-base font-bold text-stone-900 font-mono tabular-nums shrink-0">
            {formatMoney(summary.nonStockPurchasesTotal)}
          </span>
        </div>

        <div className="bg-stone-900 rounded-xl border border-stone-800 px-4 py-3.5 flex items-center justify-between gap-3 text-white">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-400">
              Overall Purchase Total
            </p>
            <p className="text-[11px] text-stone-400 truncate">Stock + Non-Stock (deduplicated)</p>
          </div>
          <span className="text-base font-bold text-white font-mono tabular-nums shrink-0">
            {formatMoney(summary.overallPurchaseTotal)}
          </span>
        </div>
      </div>

      {/* Filters & Search Card */}
      <div className="bg-white rounded-xl border border-stone-200 p-4 space-y-3.5 shadow-xs">
        {/* Date Preset Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {DATE_PRESETS.map((preset) => {
              const active = datePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  id={`bill-date-preset-${preset.id.toLowerCase()}`}
                  type="button"
                  onClick={() => setDatePreset(preset.id)}
                  className={`px-3 py-2 sm:py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap min-h-[40px] sm:min-h-[34px] ${
                    active
                      ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                      : 'bg-stone-50 border-stone-200 text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-stone-500">
            <span>Showing:</span>
            <span className="font-semibold text-stone-800">{activeDateRange.label}</span>
          </div>
        </div>

        {/* Custom Date Range Pickers */}
        {datePreset === 'CUSTOM' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-stone-50 rounded-lg border border-stone-200">
            <div>
              <label
                htmlFor="bill-custom-from-date"
                className="block text-[11px] font-semibold uppercase tracking-wide text-stone-600 mb-1"
              >
                From Invoice Date
              </label>
              <input
                id="bill-custom-from-date"
                type="date"
                value={customFromDate}
                onChange={(e) => setCustomFromDate(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg text-stone-900 focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label
                htmlFor="bill-custom-to-date"
                className="block text-[11px] font-semibold uppercase tracking-wide text-stone-600 mb-1"
              >
                To Invoice Date
              </label>
              <input
                id="bill-custom-to-date"
                type="date"
                value={customToDate}
                onChange={(e) => setCustomToDate(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg text-stone-900 focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>
        )}

        {/* Search + Source + Treatment Controls */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
          <div className="md:col-span-6 relative">
            <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              id="bill-records-search-input"
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by bill #, PO #, vendor name, or item name..."
              className="w-full min-h-[44px] sm:min-h-[38px] pl-9 pr-3 py-2 text-xs bg-stone-50 border border-stone-200 rounded-lg text-stone-900 placeholder:text-stone-400 focus:bg-white focus:outline-none focus:border-amber-500"
            />
          </div>

          <div className="md:col-span-3">
            <select
              id="bill-source-filter"
              aria-label="Filter by bill source"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as BillSourceFilter)}
              className="w-full min-h-[44px] sm:min-h-[38px] px-3 py-2 text-xs bg-stone-50 border border-stone-200 rounded-lg text-stone-800 focus:bg-white focus:outline-none focus:border-amber-500"
            >
              <option value="ALL">All Sources</option>
              <option value="PURCHASE_ORDER">Purchase Order</option>
              <option value="PURCHASE_INWARD">Purchase Inward</option>
            </select>
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <select
              id="bill-treatment-filter"
              aria-label="Filter by stock treatment"
              value={treatmentFilter}
              onChange={(e) => setTreatmentFilter(e.target.value as BillTreatmentFilter)}
              className="w-full min-h-[44px] sm:min-h-[38px] px-3 py-2 text-xs bg-stone-50 border border-stone-200 rounded-lg text-stone-800 focus:bg-white focus:outline-none focus:border-amber-500"
            >
              <option value="ALL">All Item Types</option>
              <option value="STOCK_ONLY">Stock Purchases Only</option>
              <option value="NON_STOCK_ONLY">Non-Stock (Bill Only)</option>
              <option value="MIXED">Mixed (Stock + Bill Only)</option>
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                title="Clear all filters"
                className="shrink-0 min-h-[44px] sm:min-h-[38px] px-3 py-2 bg-stone-100 hover:bg-stone-200 text-stone-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
              >
                <FilterX className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Reset</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Bill List */}
      {loading ? (
        <div className="bg-white rounded-xl border border-stone-200 p-10 flex flex-col items-center justify-center gap-2 text-xs text-stone-500">
          <div className="w-5 h-5 rounded-full border-2 border-stone-300 border-t-amber-600 animate-spin" />
          <span>Loading bill records...</span>
        </div>
      ) : filteredBills.length === 0 ? (
        <div className="bg-white rounded-xl border border-stone-200 p-10 text-center space-y-2">
          <Receipt className="w-8 h-8 text-stone-300 mx-auto" />
          <p className="text-sm font-semibold text-stone-800">
            {allBills.length === 0 ? 'No purchase bills recorded yet' : 'No bills match your filters'}
          </p>
          <p className="text-xs text-stone-500 max-w-md mx-auto">
            {allBills.length === 0
              ? 'Bills from Purchase Orders received via Receive Order and entries saved via Purchase Inward appear here automatically.'
              : 'Try clearing the search text or changing the invoice date range.'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg"
            >
              <FilterX className="w-3.5 h-3.5" />
              Reset Filters
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden md:block bg-white rounded-xl border border-stone-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-stone-700">
                <thead className="bg-stone-50 border-b border-stone-200 text-[11px] uppercase font-semibold text-stone-500">
                  <tr>
                    <th className="py-3 px-4">Bill / Invoice #</th>
                    <th className="py-3 px-4">Vendor Name</th>
                    <th className="py-3 px-4">Bill Date</th>
                    <th className="py-3 px-4">Entry Date</th>
                    <th className="py-3 px-4">Source</th>
                    <th className="py-3 px-4 text-center">Items</th>
                    <th className="py-3 px-4 text-right">Total Amount</th>
                    <th className="py-3 px-4 text-center">Payment Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {filteredBills.map((bill) => {
                    const breakdown = computeBillFinancialBreakdown(bill);
                    const source = resolveBillSource(bill);
                    const payInfo = getPurchasePaymentInfo(bill);
                    const billDateKey = normalizeBillDateKey(bill, timeZone);
                    const itemsCount = Array.isArray(bill.items) ? bill.items.length : 0;
                    const locked = isBillLockedForEditing(bill);
                    const billCorrectionList = correctionsByBillId.get(bill.id) || [];
                    const hasCorrections =
                      billCorrectionList.length > 0 || (Number(bill.correctionCount) || 0) > 0;
                    const effectiveTotal =
                      bill.correctedTotalAmount !== undefined && bill.correctedTotalAmount !== null
                        ? Number(bill.correctedTotalAmount)
                        : breakdown.grandTotal;

                    return (
                      <tr
                        key={bill.id}
                        className="hover:bg-stone-50/70 transition-colors"
                      >
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono font-bold text-stone-900">
                              {bill.billNumber || '—'}
                            </span>
                            {bill.billPhotoUrl && (
                              <a
                                href={bill.billPhotoUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Open uploaded bill photo"
                                className="text-amber-600 hover:text-amber-700"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            )}
                          </div>
                          {locked && (
                            <span className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-800 border border-teal-200">
                              <Lock className="w-2.5 h-2.5" />
                              {bill.billStatus === 'PARTIALLY_RECEIVED'
                                ? 'PARTIALLY RECEIVED'
                                : 'RECEIVED – BILL LOCKED'}
                            </span>
                          )}
                          {hasCorrections && (
                            <span className="mt-1 ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                              <History className="w-2.5 h-2.5" />
                              Corrected ({billCorrectionList.length || bill.correctionCount})
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 font-medium text-stone-900">
                          {bill.vendorName || 'Vendor'}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-stone-800">
                          {formatDateKeyReadable(billDateKey)}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-stone-500">
                          {formatDateTimeInTimeZone(bill.receivedAt || bill.createdAt, timeZone)}
                        </td>
                        <td className="py-3 px-4">
                          <div className="inline-flex items-center gap-1.5 font-medium text-stone-800">
                            {source === 'PURCHASE_ORDER' ? (
                              <>
                                <FileSpreadsheet className="w-3.5 h-3.5 text-sky-600 shrink-0" />
                                <span>Purchase Order</span>
                              </>
                            ) : (
                              <>
                                <PackageCheck className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                                <span>Purchase Inward</span>
                              </>
                            )}
                          </div>
                          {source === 'PURCHASE_ORDER' && bill.poNumber && (
                            <span className="block text-[11px] font-mono text-stone-500">
                              {bill.poNumber}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className="font-semibold text-stone-900 tabular-nums">
                            {itemsCount}
                          </span>
                          {breakdown.treatmentKind === 'NON_STOCK_ONLY' && (
                            <span className="block text-[10px] text-stone-500">Bill Only</span>
                          )}
                          {breakdown.treatmentKind === 'MIXED' && (
                            <span className="block text-[10px] text-amber-700">Stock + Bill</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-stone-900 tabular-nums whitespace-nowrap">
                          <span>{formatMoney(effectiveTotal)}</span>
                          {hasCorrections && Math.abs(effectiveTotal - breakdown.grandTotal) > 0.009 && (
                            <span className="block text-[10px] font-normal text-stone-400 line-through">
                              Orig: {formatMoney(breakdown.grandTotal)}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <Badge variant={payInfo.badgeVariant}>{payInfo.displayStatus}</Badge>
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setViewingBillId(bill.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-700 font-semibold transition-colors whitespace-nowrap"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>View Details</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                exportInwardPurchaseBillPdf(
                                  bill,
                                  activeRestaurant?.name || 'Restaurant',
                                  currencySymbol,
                                  activeRestaurant?.address,
                                  timeZone
                                )
                              }
                              title="Download Bill PDF"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#0D2149] hover:bg-[#16336e] text-white font-semibold transition-colors whitespace-nowrap"
                            >
                              <Printer className="w-3.5 h-3.5" />
                              <span>PDF</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Card Layout */}
          <div className="md:hidden space-y-3">
            {filteredBills.map((bill) => {
              const breakdown = computeBillFinancialBreakdown(bill);
              const source = resolveBillSource(bill);
              const payInfo = getPurchasePaymentInfo(bill);
              const billDateKey = normalizeBillDateKey(bill, timeZone);
              const itemsCount = Array.isArray(bill.items) ? bill.items.length : 0;
              const locked = isBillLockedForEditing(bill);
              const billCorrectionList = correctionsByBillId.get(bill.id) || [];
              const hasCorrections =
                billCorrectionList.length > 0 || (Number(bill.correctionCount) || 0) > 0;
              const effectiveTotal =
                bill.correctedTotalAmount !== undefined && bill.correctedTotalAmount !== null
                  ? Number(bill.correctedTotalAmount)
                  : breakdown.grandTotal;

              return (
                <div
                  key={bill.id}
                  className="bg-white rounded-xl border border-stone-200 p-4 space-y-3 shadow-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono font-bold text-sm text-stone-900 truncate">
                          {bill.billNumber || '—'}
                        </span>
                        {locked && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-800 border border-teal-200">
                            <Lock className="w-2.5 h-2.5" />
                            {bill.billStatus === 'PARTIALLY_RECEIVED'
                              ? 'PARTIAL'
                              : 'RECEIVED – BILL LOCKED'}
                          </span>
                        )}
                        {hasCorrections && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                            Corrected ({billCorrectionList.length || bill.correctionCount})
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-semibold text-stone-700 mt-0.5 truncate">
                        {bill.vendorName || 'Vendor'}
                      </p>
                    </div>
                    <Badge variant={payInfo.badgeVariant}>{payInfo.displayStatus}</Badge>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-[11px] bg-stone-50 rounded-lg p-2.5 border border-stone-100">
                    <div>
                      <span className="text-stone-500 block">Bill Date</span>
                      <span className="font-semibold text-stone-800">
                        {formatDateKeyReadable(billDateKey)}
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-500 block">Entry Date</span>
                      <span className="font-medium text-stone-700">
                        {formatDateTimeInTimeZone(bill.receivedAt || bill.createdAt, timeZone)}
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-500 block">Source</span>
                      <span className="font-semibold text-stone-800">
                        {source === 'PURCHASE_ORDER'
                          ? `PO${bill.poNumber ? ` (${bill.poNumber})` : ''}`
                          : 'Purchase Inward'}
                      </span>
                    </div>
                    <div>
                      <span className="text-stone-500 block">Items</span>
                      <span className="font-semibold text-stone-800 tabular-nums">
                        {itemsCount} {itemsCount === 1 ? 'item' : 'items'}
                        {breakdown.treatmentKind === 'NON_STOCK_ONLY'
                          ? ' · Bill Only'
                          : breakdown.treatmentKind === 'MIXED'
                          ? ' · Mixed'
                          : ''}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-stone-100">
                    <div>
                      <span className="text-[10px] uppercase font-semibold text-stone-500 block">
                        {hasCorrections ? 'Adjusted Total' : 'Total Amount'}
                      </span>
                      <span className="text-base font-bold font-mono text-stone-900 tabular-nums">
                        {formatMoney(effectiveTotal)}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setViewingBillId(bill.id)}
                        className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold whitespace-nowrap"
                      >
                        <Eye className="w-4 h-4" />
                        <span>View Details</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          exportInwardPurchaseBillPdf(
                            bill,
                            activeRestaurant?.name || 'Restaurant',
                            currencySymbol,
                            activeRestaurant?.address,
                            timeZone
                          )
                        }
                        className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-semibold whitespace-nowrap"
                      >
                        <Printer className="w-4 h-4" />
                        <span>PDF</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Complete Bill Details Modal */}
      {viewingBill && (
        <Modal
          id="bill-record-details-modal"
          isOpen={!!viewingBill}
          onClose={() => {
            setViewingBillId(null);
            setCorrectionSuccessMsg(null);
          }}
          title={`Bill Details — #${viewingBill.billNumber || 'Invoice'}`}
          subtitle={`Vendor: ${viewingBill.vendorName || 'Supplier'} · Invoice Date: ${formatDateKeyReadable(
            normalizeBillDateKey(viewingBill, timeZone)
          )}`}
          maxWidth="2xl"
        >
          {(() => {
            const itemsList = Array.isArray(viewingBill.items) ? viewingBill.items : [];
            const breakdown = computeBillFinancialBreakdown(viewingBill);
            const source = resolveBillSource(viewingBill);
            const payInfo = getPurchasePaymentInfo(viewingBill);
            const showTax =
              breakdown.taxAmount > 0 ||
              itemsList.some((it) => (Number(it.taxPercent) || 0) > 0);
            const entryTimestamp = viewingBill.receivedAt || viewingBill.createdAt;
            const locked = isBillLockedForEditing(viewingBill);
            const billCorrectionList = correctionsByBillId.get(viewingBill.id) || [];
            const hasCorrections = billCorrectionList.length > 0;
            const effectiveTotal =
              viewingBill.correctedTotalAmount !== undefined && viewingBill.correctedTotalAmount !== null
                ? Number(viewingBill.correctedTotalAmount)
                : breakdown.grandTotal;

            return (
              <div className="space-y-4 text-xs">
                {correctionSuccessMsg && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span className="font-semibold">{correctionSuccessMsg}</span>
                  </div>
                )}

                {/* Bill Lock Status Banner */}
                {locked && (
                  <div className="p-3.5 rounded-xl bg-teal-50 border border-teal-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex items-start gap-2.5 text-teal-950">
                      <Lock className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-bold text-xs">
                          {viewingBill.billStatus === 'PARTIALLY_RECEIVED'
                            ? 'PARTIALLY RECEIVED — CONFIRMED ENTRY LOCKED'
                            : 'RECEIVED – BILL LOCKED'}
                        </p>
                        <p className="text-[11px] text-teal-800 mt-0.5">
                          Original received items, quantities, rates, vendor, and invoice details are permanently locked against direct edits or deletion.
                          {viewingBill.lockedAt &&
                            ` Locked on ${formatDateTimeInTimeZone(viewingBill.lockedAt, timeZone)}.`}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* Bill Metadata Summary */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-3.5 bg-stone-50 rounded-xl border border-stone-200">
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Vendor
                    </span>
                    <span className="font-semibold text-stone-900">
                      {viewingBill.vendorName || 'Vendor'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Bill / Invoice #
                    </span>
                    <span className="font-mono font-bold text-stone-900">
                      {viewingBill.billNumber || '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Source
                    </span>
                    <span className="font-semibold text-stone-900">
                      {source === 'PURCHASE_ORDER'
                        ? `Purchase Order${viewingBill.poNumber ? ` (${viewingBill.poNumber})` : ''}`
                        : 'Purchase Inward'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Bill Date
                    </span>
                    <span className="font-medium text-stone-800">
                      {formatDateKeyReadable(normalizeBillDateKey(viewingBill, timeZone))}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Receiving / Entry Date
                    </span>
                    <span className="font-medium text-stone-800">
                      {formatDateTimeInTimeZone(entryTimestamp, timeZone)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">
                      Payment Status
                    </span>
                    <div className="mt-0.5 flex items-center gap-1.5 flex-wrap">
                      <Badge variant={payInfo.badgeVariant}>{payInfo.displayStatus}</Badge>
                      {payInfo.status !== 'PAID' && payInfo.remainingAmount > 0 && (
                        <span className="text-[11px] text-rose-700 font-mono">
                          Due: {formatMoney(payInfo.remainingAmount)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Original Received Line Items Table */}
                <div className="border border-stone-200 rounded-xl overflow-hidden">
                  <div className="px-3 py-2 bg-stone-50 border-b border-stone-200 flex items-center justify-between text-[11px] font-bold text-stone-700">
                    <span>Original Recorded Bill Items</span>
                    {locked && (
                      <span className="text-[10px] text-teal-700 inline-flex items-center gap-1">
                        <Lock className="w-3 h-3" /> Read-Only Original Record
                      </span>
                    )}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs text-stone-700">
                      <thead className="bg-stone-50 border-b border-stone-200 text-[10px] uppercase font-bold text-stone-500">
                        <tr>
                          <th className="py-2.5 px-3">Item</th>
                          <th className="py-2.5 px-3">Treatment</th>
                          <th className="py-2.5 px-3 text-right">Qty</th>
                          <th className="py-2.5 px-3 text-center">UOM</th>
                          <th className="py-2.5 px-3 text-right">Rate</th>
                          {showTax && <th className="py-2.5 px-3 text-right">GST %</th>}
                          <th className="py-2.5 px-3 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {itemsList.length === 0 ? (
                          <tr>
                            <td colSpan={showTax ? 7 : 6} className="py-6 text-center text-stone-400">
                              No itemized lines recorded on this historical bill.
                            </td>
                          </tr>
                        ) : (
                          itemsList.map((item, idx) => {
                            const qty = Number(item.quantity) || 0;
                            const rate = Number(item.purchaseRate ?? item.rate ?? 0) || 0;
                            const lineAmount =
                              item.total !== undefined &&
                              item.total !== null &&
                              Number.isFinite(Number(item.total))
                                ? Number(item.total)
                                : item.amount !== undefined &&
                                  item.amount !== null &&
                                  Number.isFinite(Number(item.amount))
                                ? Number(item.amount)
                                : Number((qty * rate).toFixed(2));
                            const treatment = getBillItemStockTreatment(item);

                            return (
                              <tr key={`${item.itemId || idx}-${idx}`} className="hover:bg-stone-50/60">
                                <td className="py-2.5 px-3 font-medium text-stone-900">
                                  <span>{item.itemName || 'Item'}</span>
                                  {item.isCustomItem && (
                                    <span className="ml-1.5 text-[10px] text-amber-700 font-semibold">
                                      (Custom)
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-[11px] whitespace-nowrap">
                                  <span
                                    className={
                                      treatment === 'BILL_RECORD_ONLY'
                                        ? 'text-stone-600 font-medium'
                                        : 'text-emerald-700 font-semibold'
                                    }
                                  >
                                    {treatment === 'BILL_RECORD_ONLY'
                                      ? 'Bill Record Only'
                                      : 'Add to Inventory'}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-bold text-stone-900 tabular-nums">
                                  {qty}
                                </td>
                                <td className="py-2.5 px-3 text-center text-stone-500">
                                  {item.unit || '—'}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums text-stone-700">
                                  {formatMoney(rate)}
                                </td>
                                {showTax && (
                                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-stone-500">
                                    {Number(item.taxPercent) || 0}%
                                  </td>
                                )}
                                <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums text-stone-900">
                                  {formatMoney(lineAmount)}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Breakdown Totals */}
                  <div className="p-3.5 bg-stone-50 border-t border-stone-200 flex flex-col items-end gap-1">
                    {breakdown.nonStockSubtotal > 0 && (
                      <>
                        <div className="flex justify-between w-64 text-emerald-800">
                          <span>Stock Purchases:</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.stockSubtotal)}
                          </span>
                        </div>
                        <div className="flex justify-between w-64 text-stone-600">
                          <span>Non-Stock (Bill Only):</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.nonStockSubtotal)}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex justify-between w-64 text-stone-600">
                      <span>Original Bill Total:</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(breakdown.grandTotal)}
                      </span>
                    </div>
                    {showTax && (
                      <div className="flex justify-between w-64 text-stone-600">
                        <span>GST / Tax (Historical):</span>
                        <span className="font-mono tabular-nums">
                          {formatMoney(breakdown.taxAmount)}
                        </span>
                      </div>
                    )}
                    {hasCorrections && (
                      <div className="flex justify-between w-64 text-amber-800 font-semibold">
                        <span>Correction Adjustment:</span>
                        <span className="font-mono tabular-nums">
                          {(viewingBill.correctionAdjustmentTotal || 0) >= 0 ? '+' : ''}
                          {formatMoney(viewingBill.correctionAdjustmentTotal || 0)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between w-64 text-stone-900 font-bold text-sm pt-1.5 border-t border-stone-200">
                      <span>{hasCorrections ? 'Adjusted Net Total:' : 'Grand Total:'}</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(effectiveTotal)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Full Correction History (Immutable Audit Records) */}
                {hasCorrections && (
                  <div className="border border-amber-200 rounded-xl overflow-hidden bg-amber-50/40">
                    <div className="px-3.5 py-2.5 bg-amber-100/70 border-b border-amber-200 flex items-center justify-between">
                      <span className="font-bold text-amber-950 inline-flex items-center gap-1.5">
                        <History className="w-3.5 h-3.5 text-amber-700" />
                        Post-Receiving Correction History ({billCorrectionList.length})
                      </span>
                      <span className="text-[10px] font-semibold text-amber-800">
                        Immutable Audit Trail
                      </span>
                    </div>
                    <div className="divide-y divide-amber-200/70">
                      {billCorrectionList.map((corr) => (
                        <div key={corr.id} className="p-3.5 space-y-2 bg-white/80">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                                {corr.actorRole === 'SUPER_ADMIN' ? 'STOQO SUPER ADMIN' : 'OWNER'}
                              </span>
                              <span className="font-bold text-stone-900">{corr.actorName}</span>
                              <span className="text-[11px] text-stone-500">
                                {formatDateTimeInTimeZone(corr.createdAt, timeZone)}
                              </span>
                            </div>
                            <div className="font-mono font-bold text-xs">
                              <span className="text-stone-500">{formatMoney(corr.previousAmount)}</span>
                              <span className="mx-1 text-stone-400">→</span>
                              <span className="text-stone-900">{formatMoney(corr.correctedAmount)}</span>
                              <span
                                className={`ml-1.5 ${
                                  corr.differenceAmount > 0
                                    ? 'text-amber-700'
                                    : corr.differenceAmount < 0
                                    ? 'text-emerald-700'
                                    : 'text-stone-500'
                                }`}
                              >
                                ({corr.differenceAmount >= 0 ? '+' : ''}
                                {formatMoney(corr.differenceAmount)})
                              </span>
                            </div>
                          </div>

                          <p className="text-xs text-stone-800 bg-amber-50/70 px-2.5 py-1.5 rounded-lg border border-amber-100">
                            <strong className="text-amber-900">Reason:</strong> {corr.correctionReason}
                          </p>

                          <div className="space-y-1">
                            {(corr.itemDeltas || [])
                              .filter((d) => d.quantityDelta !== 0 || d.rateDelta !== 0)
                              .map((delta, dIdx) => (
                                <div
                                  key={`${corr.id}_${delta.itemId}_${dIdx}`}
                                  className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-700 px-2 py-1 rounded bg-stone-50"
                                >
                                  <span className="font-semibold text-stone-900">
                                    {delta.itemName}
                                  </span>
                                  <span className="font-mono">
                                    Qty: {delta.previousQuantity} → <strong>{delta.correctedQuantity}</strong> {delta.unit}
                                    {' · '}
                                    Rate: {formatMoney(delta.previousRate)} → <strong>{formatMoney(delta.correctedRate)}</strong>
                                    {delta.stockAdjusted && (
                                      <span className="ml-1.5 text-indigo-700 font-sans font-semibold">
                                        [Stock Adjusted]
                                      </span>
                                    )}
                                  </span>
                                </div>
                              ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Bill Photo / Attachment if uploaded */}
                {viewingBill.billPhotoUrl && (
                  <div className="p-3 bg-stone-50 border border-stone-200 rounded-xl flex items-center justify-between gap-3">
                    <span className="text-xs font-semibold text-stone-700">
                      Uploaded Bill Attachment
                    </span>
                    <a
                      href={viewingBill.billPhotoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 hover:text-amber-800 underline underline-offset-2"
                    >
                      <span>View Bill Photo</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                )}

                {viewingBill.recordedByName && (
                  <p className="text-[11px] text-stone-500">
                    Recorded by: <strong className="text-stone-700">{viewingBill.recordedByName}</strong>
                  </p>
                )}

                <div className="pt-2 flex flex-wrap items-center justify-between gap-2 border-t border-stone-100">
                  <div>
                    {canApplyBillCorrection && itemsList.length > 0 && (
                      <button
                        type="button"
                        id={`btn-apply-bill-correction-${viewingBill.id}`}
                        onClick={() => setCorrectingBill(viewingBill)}
                        className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 text-xs font-bold rounded-lg transition-colors"
                      >
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-700" />
                        <span>Apply Post-Receiving Correction</span>
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap justify-end gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        exportInwardPurchaseBillPdf(
                          viewingBill,
                          activeRestaurant?.name || 'Restaurant',
                          currencySymbol,
                          activeRestaurant?.address,
                          timeZone
                        )
                      }
                      className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-4 py-2 bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-semibold rounded-lg transition-colors"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Download PDF</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setViewingBillId(null);
                        setCorrectionSuccessMsg(null);
                      }}
                      className="min-h-[44px] sm:min-h-[36px] px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}
        </Modal>
      )}

      {/* Authorized OWNER / STOQO SUPER ADMIN Post-Receiving Bill Correction Modal */}
      {activeRestaurantId && correctingBill && canApplyBillCorrection && (
        <BillCorrectionModal
          restaurantId={activeRestaurantId}
          bill={correctingBill}
          priorCorrections={correctionsByBillId.get(correctingBill.id) || []}
          currencySymbol={currencySymbol}
          actorRoleLabel={isPlatformAdmin && activeRole !== 'OWNER' ? 'SUPER_ADMIN' : 'OWNER'}
          onClose={() => setCorrectingBill(null)}
          onSuccess={(record) => {
            setCorrectingBill(null);
            setCorrectionSuccessMsg(
              `Correction recorded (${record.id}). Net adjustment: ${
                record.differenceAmount >= 0 ? '+' : ''
              }${formatMoney(record.differenceAmount)}. Original bill preserved intact.`
            );
          }}
        />
      )}
    </div>
  );
};
