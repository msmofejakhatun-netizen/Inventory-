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
  PackageCheck,
  FileSpreadsheet,
  Lock,
  ShieldAlert,
  History,
  CheckCircle2,
  Trash2,
  Sparkles,
  Image as ImageIcon,
  Pencil,
} from 'lucide-react';
import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import { BillCorrectionRecord, Item, Purchase, Vendor } from '../types';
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
import { ErrorBoundary } from '../components/common/ErrorBoundary';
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
import { resolveLegacySafeLineTaxDiscount } from '../utils/purchaseTaxDiscount';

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
  const [vendorsList, setVendorsList] = useState<Vendor[]>([]);
  const [itemsListMaster, setItemsListMaster] = useState<Item[]>([]);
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
  const [viewingAttachment, setViewingAttachment] = useState<{
    url: string;
    fileName: string;
    isPdf: boolean;
    billNumber?: string;
    vendorName?: string;
    aiScanUsed?: boolean;
  } | null>(null);

  const openOriginalBillPreview = (bill: Purchase) => {
    const url = bill.invoiceImageUrl || bill.billPhotoUrl;
    if (!url) return;
    const fileName =
      bill.invoiceFileName ||
      `bill_${(bill.billNumber || bill.id || 'attachment').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const lowerUrl = url.toLowerCase();
    const lowerName = fileName.toLowerCase();
    const isPdf =
      bill.invoiceMimeType === 'application/pdf' ||
      lowerName.endsWith('.pdf') ||
      lowerUrl.startsWith('data:application/pdf') ||
      lowerUrl.includes('.pdf?') ||
      lowerUrl.endsWith('.pdf');
    setViewingAttachment({
      url,
      fileName: isPdf && !lowerName.endsWith('.pdf') ? `${fileName}.pdf` : fileName,
      isPdf,
      billNumber: bill.billNumber,
      vendorName: bill.vendorName,
      aiScanUsed: Boolean(bill.aiScanUsed),
    });
  };

  const canApplyBillCorrection =
    activeRole === 'OWNER' || activeRole === 'MANAGER' || isPlatformAdmin;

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

    const unsubscribeVendors = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'vendors'),
      (snap) => {
        setVendorsList(
          snap.docs.map((d) => ({ ...(d.data() as Vendor), id: d.id }))
        );
      },
      () => {
        // Non-blocking fallback: modal still works with bill's current vendor
      }
    );

    const unsubscribeItems = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'items'),
      (snap) => {
        setItemsListMaster(
          snap.docs.map((d) => ({ ...(d.data() as Item), id: d.id }))
        );
      },
      () => {
        // Non-blocking fallback: server always reads live item stock/WAC
      }
    );

    return () => {
      unsubscribe();
      unsubscribeCorrections();
      unsubscribeVendors();
      unsubscribeItems();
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
      'Supply Type',
      'Items Count',
      'Gross Subtotal',
      'Total Discount',
      'Taxable Value',
      'CGST',
      'SGST',
      'IGST',
      'Total GST',
      'Round Off',
      'Stock Subtotal',
      'Non-Stock Subtotal',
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
        breakdown.supplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)',
        Array.isArray(bill.items) ? bill.items.length : 0,
        breakdown.grossSubtotal.toFixed(2),
        breakdown.totalDiscount.toFixed(2),
        breakdown.taxableValue.toFixed(2),
        breakdown.cgstTotal.toFixed(2),
        breakdown.sgstTotal.toFixed(2),
        breakdown.igstTotal.toFixed(2),
        breakdown.totalGst.toFixed(2),
        breakdown.roundOff.toFixed(2),
        breakdown.stockSubtotal.toFixed(2),
        breakdown.nonStockSubtotal.toFixed(2),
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
            summary.totalGstRecorded > 0 || summary.totalDiscountRecorded > 0
              ? `${summary.totalGstRecorded > 0 ? `GST: ${formatMoney(summary.totalGstRecorded)}` : ''}${
                  summary.totalGstRecorded > 0 && summary.totalDiscountRecorded > 0 ? ' · ' : ''
                }${summary.totalDiscountRecorded > 0 ? `Disc: -${formatMoney(summary.totalDiscountRecorded)}` : ''}`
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
                            {(bill.invoiceImageUrl || bill.billPhotoUrl) && (
                              <button
                                type="button"
                                onClick={() => openOriginalBillPreview(bill)}
                                title="View uploaded original supplier bill"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 hover:bg-amber-100 border border-amber-200 text-[10px] font-bold transition-colors"
                              >
                                <FileText className="w-3 h-3" />
                                <span>Bill</span>
                              </button>
                            )}
                            {bill.aiScanUsed && (
                              <span
                                title="Extracted with AI Invoice Scanner"
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold"
                              >
                                <Sparkles className="w-2.5 h-2.5" />
                                AI
                              </span>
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
                          {(breakdown.totalDiscount > 0 || breakdown.totalGst > 0) && (
                            <span className="block text-[10px] font-normal text-stone-500">
                              {breakdown.totalDiscount > 0 && (
                                <span className="text-emerald-700">
                                  Disc -{formatMoney(breakdown.totalDiscount)}
                                </span>
                              )}
                              {breakdown.totalDiscount > 0 && breakdown.totalGst > 0 && ' · '}
                              {breakdown.totalGst > 0 && (
                                <span className="text-sky-700">
                                  GST {formatMoney(breakdown.totalGst)}
                                </span>
                              )}
                            </span>
                          )}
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
                            {canApplyBillCorrection && Array.isArray(bill.items) && bill.items.length > 0 && (
                              <button
                                type="button"
                                id={`btn-edit-bill-row-${bill.id}`}
                                onClick={() => setCorrectingBill(bill)}
                                title="Edit Bill"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 font-semibold transition-colors whitespace-nowrap"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                                <span>Edit</span>
                              </button>
                            )}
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
                      {(breakdown.totalDiscount > 0 || breakdown.totalGst > 0) && (
                        <span className="block text-[10px] font-mono text-stone-500">
                          {breakdown.totalDiscount > 0 && `Disc -${formatMoney(breakdown.totalDiscount)}`}
                          {breakdown.totalDiscount > 0 && breakdown.totalGst > 0 && ' · '}
                          {breakdown.totalGst > 0 && `GST ${formatMoney(breakdown.totalGst)}`}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap justify-end">
                      {canApplyBillCorrection && Array.isArray(bill.items) && bill.items.length > 0 && (
                        <button
                          type="button"
                          id={`btn-edit-bill-card-${bill.id}`}
                          onClick={() => setCorrectingBill(bill)}
                          className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold whitespace-nowrap"
                        >
                          <Pencil className="w-4 h-4" />
                          <span>Edit</span>
                        </button>
                      )}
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
          maxWidth="4xl"
        >
          {(() => {
            const itemsList = Array.isArray(viewingBill.items) ? viewingBill.items : [];
            const breakdown = computeBillFinancialBreakdown(viewingBill);
            const source = resolveBillSource(viewingBill);
            const payInfo = getPurchasePaymentInfo(viewingBill);
            const resolvedRows = itemsList.map((item) => ({
              raw: item,
              calc: resolveLegacySafeLineTaxDiscount(item, breakdown.supplyType),
            }));
            const showDiscount =
              breakdown.totalDiscount > 0 ||
              resolvedRows.some((r) => r.calc.discountAmount > 0 || r.calc.discountEnabled);
            const showTax =
              breakdown.totalGst > 0 ||
              breakdown.taxAmount > 0 ||
              resolvedRows.some((r) => r.calc.gstPercent > 0 || r.calc.gstEnabled);
            const showHsn = resolvedRows.some((r) => Boolean(r.calc.hsnSac));
            const showTaxBreakdownCols = showDiscount || showTax;
            const entryTimestamp = viewingBill.receivedAt || viewingBill.createdAt;
            const locked = isBillLockedForEditing(viewingBill);
            const billCorrectionList = correctionsByBillId.get(viewingBill.id) || [];
            const hasCorrections = billCorrectionList.length > 0;
            const effectiveTotal =
              viewingBill.correctedTotalAmount !== undefined && viewingBill.correctedTotalAmount !== null
                ? Number(viewingBill.correctedTotalAmount)
                : breakdown.grandTotal;
            const tableColCount =
              6 + (showHsn ? 1 : 0) + (showDiscount ? 1 : 0) + (showTaxBreakdownCols ? 1 : 0) + (showTax ? 1 : 0);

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
                          Original received items, quantities, rates, discount, GST, vendor, and invoice details are permanently locked against direct edits or deletion.
                          {viewingBill.lockedAt &&
                            ` Locked on ${formatDateTimeInTimeZone(viewingBill.lockedAt, timeZone)}.`}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* PO vs Actual Supplier Invoice Reconciliation Banner */}
                {breakdown.poEstimatedTotal !== undefined && (
                  <div
                    className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
                      Math.abs(breakdown.poVsActualDifference || 0) > 0.009
                        ? 'bg-amber-50 border-amber-200 text-amber-950'
                        : 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
                    }`}
                  >
                    <div>
                      <p className="text-[11px] font-bold uppercase tracking-wide">
                        Purchase Order vs Actual Supplier Invoice
                      </p>
                      <p className="text-[11px] opacity-85 mt-0.5">
                        {viewingBill.receivePricingMode === 'ACTUAL_SUPPLIER_INVOICE'
                          ? 'Received using Actual Supplier Invoice Values'
                          : 'Received using Purchase Order Estimated Values'}
                      </p>
                    </div>
                    <div className="flex items-center gap-4 font-mono text-xs">
                      <div>
                        <span className="block text-[10px] uppercase opacity-70">Est. PO Total</span>
                        <span className="font-bold">{formatMoney(breakdown.poEstimatedTotal)}</span>
                      </div>
                      <div>
                        <span className="block text-[10px] uppercase opacity-70">Actual Bill</span>
                        <span className="font-bold">{formatMoney(breakdown.grandTotal)}</span>
                      </div>
                      <div>
                        <span className="block text-[10px] uppercase opacity-70">Difference</span>
                        <span
                          className={`font-bold ${
                            (breakdown.poVsActualDifference || 0) > 0.009
                              ? 'text-amber-800'
                              : (breakdown.poVsActualDifference || 0) < -0.009
                              ? 'text-emerald-700'
                              : ''
                          }`}
                        >
                          {(breakdown.poVsActualDifference || 0) >= 0 ? '+' : ''}
                          {formatMoney(breakdown.poVsActualDifference || 0)}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Bill Metadata Summary */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 p-3.5 bg-stone-50 rounded-xl border border-stone-200">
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
                      Tax Regime
                    </span>
                    <span className="font-semibold text-stone-900">
                      {breakdown.supplyType === 'INTER_STATE'
                        ? 'Inter-State (IGST)'
                        : 'Intra-State (CGST + SGST)'}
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
                  <div className="col-span-2">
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
                      {viewingBill.paymentMode && (
                        <span className="text-[11px] text-stone-600 font-medium">
                          · {viewingBill.paymentMode}
                        </span>
                      )}
                      {viewingBill.paymentReference && (
                        <span className="text-[11px] text-stone-500 font-mono">
                          (Ref: {viewingBill.paymentReference})
                        </span>
                      )}
                    </div>
                  </div>
                  {(Number(viewingBill.overallDiscountAmount) > 0 || viewingBill.originalTotalAmount !== undefined) && (
                    <div className="col-span-2 flex flex-wrap gap-4">
                      {Number(viewingBill.overallDiscountAmount) > 0 && (
                        <div>
                          <span className="text-[10px] font-bold uppercase text-stone-500 block">
                            Overall Bill Discount
                          </span>
                          <span className="font-mono font-semibold text-emerald-700">
                            -{formatMoney(Number(viewingBill.overallDiscountAmount))}
                          </span>
                        </div>
                      )}
                      {viewingBill.originalTotalAmount !== undefined &&
                        Math.abs(effectiveTotal - Number(viewingBill.originalTotalAmount)) > 0.009 && (
                          <div>
                            <span className="text-[10px] font-bold uppercase text-stone-500 block">
                              Original Bill Total (Pre-Edit)
                            </span>
                            <span className="font-mono font-semibold text-stone-500 line-through">
                              {formatMoney(Number(viewingBill.originalTotalAmount))}
                            </span>
                          </div>
                        )}
                    </div>
                  )}
                  {viewingBill.notes && (
                    <div className="col-span-2 sm:col-span-3 lg:col-span-4 pt-2 border-t border-stone-200">
                      <span className="text-[10px] font-bold uppercase text-stone-500 block">
                        Notes
                      </span>
                      <p className="text-stone-800 whitespace-pre-wrap mt-0.5">{viewingBill.notes}</p>
                    </div>
                  )}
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
                          {showHsn && <th className="py-2.5 px-2.5">HSN/SAC</th>}
                          <th className="py-2.5 px-2.5">Treatment</th>
                          <th className="py-2.5 px-2.5 text-right">Qty</th>
                          <th className="py-2.5 px-2 text-center">UOM</th>
                          <th className="py-2.5 px-2.5 text-right">Rate</th>
                          {showDiscount && <th className="py-2.5 px-2.5 text-right">Discount</th>}
                          {showTaxBreakdownCols && <th className="py-2.5 px-2.5 text-right">Taxable</th>}
                          {showTax && (
                            <th className="py-2.5 px-2.5 text-right">
                              {breakdown.supplyType === 'INTER_STATE' ? 'IGST' : 'GST (CGST+SGST)'}
                            </th>
                          )}
                          <th className="py-2.5 px-3 text-right">Final Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {resolvedRows.length === 0 ? (
                          <tr>
                            <td colSpan={tableColCount} className="py-6 text-center text-stone-400">
                              No itemized lines recorded on this historical bill.
                            </td>
                          </tr>
                        ) : (
                          resolvedRows.map(({ raw: item, calc }, idx) => {
                            const treatment = getBillItemStockTreatment(item);
                            return (
                              <tr key={`${item.itemId || idx}-${idx}`} className="hover:bg-stone-50/60">
                                <td className="py-2.5 px-3 font-medium text-stone-900">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span>{item.itemName || 'Item'}</span>
                                    {item.addedDuringBillVerification && (
                                      <span
                                        title={item.addedReason || 'Added during supplier bill verification'}
                                        className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200"
                                      >
                                        Added During Bill Verification
                                      </span>
                                    )}
                                    {item.isCustomItem && (
                                      <span className="text-[10px] text-amber-700 font-semibold">
                                        (Custom)
                                      </span>
                                    )}
                                  </div>
                                  {item.addedDuringBillVerification && item.addedReason && (
                                    <span className="block text-[10px] text-indigo-700 mt-0.5">
                                      {item.addedReason}
                                    </span>
                                  )}
                                </td>
                                {showHsn && (
                                  <td className="py-2.5 px-2.5 font-mono text-[11px] text-stone-600">
                                    {calc.hsnSac || '—'}
                                  </td>
                                )}
                                <td className="py-2.5 px-2.5 text-[11px] whitespace-nowrap">
                                  <span
                                    className={
                                      treatment === 'BILL_RECORD_ONLY'
                                        ? 'text-stone-600 font-medium'
                                        : 'text-emerald-700 font-semibold'
                                    }
                                  >
                                    {treatment === 'BILL_RECORD_ONLY'
                                      ? 'Bill Only'
                                      : 'Inventory'}
                                  </span>
                                </td>
                                <td className="py-2.5 px-2.5 text-right font-bold text-stone-900 tabular-nums">
                                  {calc.quantity}
                                </td>
                                <td className="py-2.5 px-2 text-center text-stone-500">
                                  {item.unit || '—'}
                                </td>
                                <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-stone-700">
                                  {formatMoney(calc.rate)}
                                </td>
                                {showDiscount && (
                                  <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-emerald-700 whitespace-nowrap">
                                    {calc.discountAmount > 0 ? (
                                      <div>
                                        <span>-{formatMoney(calc.discountAmount)}</span>
                                        {calc.discountType === 'PERCENT' && calc.discountValue > 0 && (
                                          <span className="block text-[10px] text-emerald-600">
                                            ({calc.discountValue}%)
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-stone-400">—</span>
                                    )}
                                  </td>
                                )}
                                {showTaxBreakdownCols && (
                                  <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-stone-800 whitespace-nowrap">
                                    {formatMoney(calc.taxableAmount)}
                                  </td>
                                )}
                                {showTax && (
                                  <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-sky-800 whitespace-nowrap">
                                    {calc.gstEnabled && calc.gstPercent > 0 ? (
                                      <div>
                                        <span className="font-semibold">{formatMoney(calc.gstAmount)}</span>
                                        <span className="block text-[10px] text-stone-500">
                                          {breakdown.supplyType === 'INTER_STATE'
                                            ? `IGST ${calc.gstPercent}%`
                                            : `${calc.cgstPercent}% + ${calc.sgstPercent}%`}
                                        </span>
                                      </div>
                                    ) : (
                                      <span className="text-stone-400">0%</span>
                                    )}
                                  </td>
                                )}
                                <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums text-stone-900 whitespace-nowrap">
                                  {formatMoney(calc.finalAmount)}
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
                        <div className="flex justify-between w-72 text-emerald-800">
                          <span>Stock Purchases:</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.stockSubtotal)}
                          </span>
                        </div>
                        <div className="flex justify-between w-72 text-stone-600">
                          <span>Non-Stock (Bill Only):</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.nonStockSubtotal)}
                          </span>
                        </div>
                      </>
                    )}
                    {showTaxBreakdownCols && (
                      <div className="flex justify-between w-72 text-stone-600">
                        <span>Gross Subtotal:</span>
                        <span className="font-mono tabular-nums">
                          {formatMoney(breakdown.grossSubtotal)}
                        </span>
                      </div>
                    )}
                    {breakdown.totalDiscount > 0 && (
                      <div className="flex justify-between w-72 text-emerald-700 font-medium">
                        <span>Total Discount:</span>
                        <span className="font-mono tabular-nums">
                          -{formatMoney(breakdown.totalDiscount)}
                        </span>
                      </div>
                    )}
                    {showTaxBreakdownCols && (
                      <div className="flex justify-between w-72 text-stone-800 font-semibold">
                        <span>Taxable Value:</span>
                        <span className="font-mono tabular-nums">
                          {formatMoney(breakdown.taxableValue)}
                        </span>
                      </div>
                    )}
                    {showTax && breakdown.supplyType === 'INTRA_STATE' && (
                      <>
                        <div className="flex justify-between w-72 text-sky-800">
                          <span>Total CGST:</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.cgstTotal)}
                          </span>
                        </div>
                        <div className="flex justify-between w-72 text-sky-800">
                          <span>Total SGST:</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(breakdown.sgstTotal)}
                          </span>
                        </div>
                      </>
                    )}
                    {showTax && breakdown.supplyType === 'INTER_STATE' && (
                      <div className="flex justify-between w-72 text-sky-800">
                        <span>Total IGST:</span>
                        <span className="font-mono tabular-nums">
                          {formatMoney(breakdown.igstTotal)}
                        </span>
                      </div>
                    )}
                    {Math.abs(breakdown.roundOff) > 0.001 && (
                      <div className="flex justify-between w-72 text-stone-600">
                        <span>Round Off:</span>
                        <span className="font-mono tabular-nums">
                          {breakdown.roundOff >= 0 ? '+' : ''}
                          {formatMoney(breakdown.roundOff)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between w-72 text-stone-700 font-semibold pt-1 border-t border-stone-200">
                      <span>Original Final Invoice Total:</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(breakdown.grandTotal)}
                      </span>
                    </div>
                    {hasCorrections && (
                      <>
                        <div className="flex justify-between w-72 text-amber-800 font-semibold">
                          <span>Correction Adjustment:</span>
                          <span className="font-mono tabular-nums">
                            {(viewingBill.correctionAdjustmentTotal || 0) >= 0 ? '+' : ''}
                            {formatMoney(viewingBill.correctionAdjustmentTotal || 0)}
                          </span>
                        </div>
                        <div className="flex justify-between w-72 text-stone-900 font-bold text-sm pt-1.5 border-t border-stone-200">
                          <span>Adjusted Net Total:</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(effectiveTotal)}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Removed During Supplier Bill Verification Section */}
                {Array.isArray(viewingBill.removedVerificationItems) &&
                  viewingBill.removedVerificationItems.length > 0 && (
                    <div className="border border-rose-200 rounded-xl overflow-hidden bg-rose-50/40">
                      <div className="px-3.5 py-2.5 bg-rose-100/70 border-b border-rose-200 flex items-center justify-between text-[11px] font-bold text-rose-950">
                        <span className="inline-flex items-center gap-1.5">
                          <Trash2 className="w-3.5 h-3.5 text-rose-700" />
                          Removed from Bill Verification ({viewingBill.removedVerificationItems.length})
                        </span>
                        <span className="text-[10px] font-semibold text-rose-800">
                          Original PO estimate preserved • Zero stock posted
                        </span>
                      </div>
                      <div className="divide-y divide-rose-200/70">
                        {viewingBill.removedVerificationItems.map((rem, rIdx) => (
                          <div
                            key={`${rem.itemId}_${rIdx}`}
                            className="px-3.5 py-2.5 bg-white/85 flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-stone-800 line-through">
                                  {rem.itemName}
                                </span>
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-200">
                                  Removed from Bill Verification
                                </span>
                              </div>
                              <p className="text-[11px] text-stone-600 font-mono">
                                PO Ordered: {rem.orderedQty} {rem.unit} · Billed: 0 {rem.unit}
                                {rem.removalReason ? ` · Reason: ${rem.removalReason}` : ''}
                              </p>
                            </div>
                            <span className="text-[10px] text-stone-500">
                              By {rem.removedByName || 'Staff'} ·{' '}
                              {formatDateTimeInTimeZone(rem.removedAt, timeZone)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {/* Bill Verification Audit Trail */}
                {Array.isArray(viewingBill.billVerificationAuditHistory) &&
                  viewingBill.billVerificationAuditHistory.length > 0 && (
                    <div className="border border-stone-200 rounded-xl overflow-hidden bg-stone-50/70">
                      <div className="px-3.5 py-2 bg-stone-100 border-b border-stone-200 flex items-center justify-between text-[11px] font-bold text-stone-700">
                        <span className="inline-flex items-center gap-1.5">
                          <History className="w-3.5 h-3.5 text-stone-600" />
                          Bill Verification Audit Trail ({viewingBill.billVerificationAuditHistory.length})
                        </span>
                        <span className="text-[10px] text-stone-500">Immutable Record</span>
                      </div>
                      <div className="divide-y divide-stone-200/70 max-h-48 overflow-y-auto text-[11px]">
                        {viewingBill.billVerificationAuditHistory.map((entry) => (
                          <div
                            key={entry.id}
                            className="px-3.5 py-2 bg-white flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold mr-1.5 ${
                                  entry.action === 'ITEM_ADDED'
                                    ? 'bg-indigo-100 text-indigo-800'
                                    : entry.action === 'ITEM_REMOVED'
                                    ? 'bg-rose-100 text-rose-800'
                                    : entry.action === 'ITEM_RESTORED'
                                    ? 'bg-teal-100 text-teal-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {entry.action.replace('_', ' ')}
                              </span>
                              <strong className="text-stone-900">{entry.itemName}</strong>
                              <span className="text-stone-500 ml-1.5 font-mono">
                                ({entry.originalQty} → {entry.updatedQty} {entry.unit})
                              </span>
                              {entry.reason && (
                                <span className="text-stone-600 block mt-0.5">
                                  Reason: {entry.reason}
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-stone-500 text-right shrink-0">
                              <span className="block font-semibold text-stone-700">
                                {entry.actorName}
                              </span>
                              <span>{formatDateTimeInTimeZone(entry.timestamp, timeZone)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {/* Full Correction History (Immutable Audit Records) */}
                {hasCorrections && (
                  <div className="border border-amber-200 rounded-xl overflow-hidden bg-amber-50/40">
                    <div className="px-3.5 py-2.5 bg-amber-100/70 border-b border-amber-200 flex items-center justify-between">
                      <span className="font-bold text-amber-950 inline-flex items-center gap-1.5">
                        <History className="w-3.5 h-3.5 text-amber-700" />
                        Bill Edit &amp; Correction History ({billCorrectionList.length})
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
                                {corr.actorRole === 'SUPER_ADMIN'
                                  ? 'STOQO SUPER ADMIN'
                                  : corr.actorRole === 'MANAGER'
                                  ? 'MANAGER'
                                  : 'OWNER'}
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

                          {Array.isArray(corr.headerChanges) && corr.headerChanges.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {corr.headerChanges.map((hc, hIdx) => (
                                <span
                                  key={`${corr.id}_hc_${hc.field}_${hIdx}`}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-sky-50 border border-sky-200 text-[11px] text-sky-950"
                                >
                                  <strong className="font-semibold">{hc.label}:</strong>
                                  <span className="line-through opacity-65">{hc.oldValue}</span>
                                  <span>→</span>
                                  <strong className="font-mono">{hc.newValue}</strong>
                                </span>
                              ))}
                            </div>
                          )}

                          <div className="space-y-1">
                            {(corr.itemDeltas || [])
                              .filter(
                                (d) =>
                                  (d.previousItemName && d.correctedItemName && d.previousItemName !== d.correctedItemName) ||
                                  (d.previousUnit && d.correctedUnit && d.previousUnit !== d.correctedUnit) ||
                                  d.quantityDelta !== 0 ||
                                  d.rateDelta !== 0 ||
                                  d.amountDelta !== 0 ||
                                  (d.previousGstPercent ?? 0) !== (d.correctedGstPercent ?? 0) ||
                                  (d.previousDiscountAmount ?? 0) !== (d.correctedDiscountAmount ?? 0) ||
                                  (d.previousHsnSac || '') !== (d.correctedHsnSac || '')
                              )
                              .map((delta, dIdx) => (
                                <div
                                  key={`${corr.id}_${delta.itemId}_${dIdx}`}
                                  className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-700 px-2 py-1 rounded bg-stone-50"
                                >
                                  <span className="font-semibold text-stone-900">
                                    {delta.previousItemName &&
                                    delta.correctedItemName &&
                                    delta.previousItemName !== delta.correctedItemName
                                      ? `${delta.previousItemName} → ${delta.correctedItemName}`
                                      : delta.itemName}
                                  </span>
                                  <span className="font-mono">
                                    Qty: {delta.previousQuantity} {delta.previousUnit || delta.unit} →{' '}
                                    <strong>
                                      {delta.correctedQuantity} {delta.correctedUnit || delta.unit}
                                    </strong>
                                    {' · '}
                                    Rate: {formatMoney(delta.previousRate)} →{' '}
                                    <strong>{formatMoney(delta.correctedRate)}</strong>
                                    {(delta.previousDiscountAmount ?? 0) !== (delta.correctedDiscountAmount ?? 0) && (
                                      <>
                                        {' · '}
                                        Disc: {formatMoney(delta.previousDiscountAmount ?? 0)} →{' '}
                                        <strong>{formatMoney(delta.correctedDiscountAmount ?? 0)}</strong>
                                      </>
                                    )}
                                    {(delta.previousGstPercent ?? 0) !== (delta.correctedGstPercent ?? 0) && (
                                      <>
                                        {' · '}
                                        GST: {delta.previousGstPercent ?? 0}% →{' '}
                                        <strong>{delta.correctedGstPercent ?? 0}%</strong>
                                      </>
                                    )}
                                    {(delta.previousHsnSac || '') !== (delta.correctedHsnSac || '') && (
                                      <>
                                        {' · '}
                                        HSN: {delta.previousHsnSac || '—'} →{' '}
                                        <strong>{delta.correctedHsnSac || '—'}</strong>
                                      </>
                                    )}
                                    {delta.stockAdjusted && (
                                      <span className="ml-1.5 text-indigo-700 font-sans font-semibold">
                                        {delta.quantityDelta === 0
                                          ? '[WAC/Cost Updated]'
                                          : '[Stock Adjusted]'}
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

                {/* Original Supplier Bill PDF / Photo Attachment */}
                {(viewingBill.invoiceImageUrl || viewingBill.billPhotoUrl) && (
                  <div className="p-3 bg-stone-50 border border-stone-200 rounded-xl flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileText className="w-4 h-4 text-amber-600 shrink-0" />
                      <div className="min-w-0">
                        <span className="text-xs font-semibold text-stone-800 block truncate">
                          Original Supplier Bill
                          {viewingBill.invoiceFileName ? ` (${viewingBill.invoiceFileName})` : ''}
                        </span>
                        {viewingBill.aiScanUsed && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-700">
                            <Sparkles className="w-3 h-3" />
                            Extracted via AI Invoice Scanner
                            {viewingBill.aiScanConfidence ? ` (${viewingBill.aiScanConfidence} confidence)` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => openOriginalBillPreview(viewingBill)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition-colors"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>View Original</span>
                      </button>
                      <a
                        href={viewingBill.invoiceImageUrl || viewingBill.billPhotoUrl}
                        download={
                          viewingBill.invoiceFileName ||
                          `bill_${viewingBill.billNumber || viewingBill.id}`
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-xs font-semibold transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </a>
                    </div>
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
                        <Pencil className="w-3.5 h-3.5 text-amber-700" />
                        <span>Edit Bill</span>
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

      {/* Authorized OWNER / MANAGER / STOQO SUPER ADMIN Complete Edit Bill Modal */}
      {activeRestaurantId && correctingBill && canApplyBillCorrection && (
        <ErrorBoundary
          resetKey={correctingBill.id}
          variant="modal"
          fallbackTitle="Could not open Edit Bill"
          fallbackDescription="An unexpected error occurred while loading this bill for editing. Your bill data has not been modified."
          onDismiss={() => setCorrectingBill(null)}
        >
          <BillCorrectionModal
            key={correctingBill.id}
            restaurantId={activeRestaurantId}
            bill={correctingBill}
            priorCorrections={correctionsByBillId.get(correctingBill.id) || []}
            vendors={vendorsList}
            purchases={allBills}
            items={itemsListMaster}
            timeZone={timeZone}
            currencySymbol={currencySymbol}
            actorRoleLabel={
              activeRole === 'OWNER'
                ? 'OWNER'
                : activeRole === 'MANAGER'
                ? 'MANAGER'
                : 'SUPER_ADMIN'
            }
            onClose={() => setCorrectingBill(null)}
            onSuccess={(record) => {
              setCorrectingBill(null);
              setViewingBillId(record.originalBillId);
              setCorrectionSuccessMsg(
                `Bill #${record.billNumber} updated (${record.id}). Net total change: ${
                  record.differenceAmount >= 0 ? '+' : ''
                }${formatMoney(record.differenceAmount)}. Original bill snapshot & attachments preserved.`
              );
            }}
          />
        </ErrorBoundary>
      )}

      {/* Original Supplier Bill PDF / Photo Preview Modal */}
      {viewingAttachment && (
        <Modal
          isOpen={!!viewingAttachment}
          onClose={() => setViewingAttachment(null)}
          title={`Original Supplier Bill${viewingAttachment.billNumber ? ` — ${viewingAttachment.billNumber}` : ''}`}
          subtitle={
            viewingAttachment.vendorName
              ? `Supplier: ${viewingAttachment.vendorName}${viewingAttachment.aiScanUsed ? ' · Extracted with AI Invoice Scanner' : ''}`
              : viewingAttachment.fileName
          }
          maxWidth="3xl"
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-stone-50 rounded-xl border border-stone-200 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                {viewingAttachment.isPdf ? (
                  <FileText className="w-4 h-4 text-rose-600 shrink-0" />
                ) : (
                  <ImageIcon className="w-4 h-4 text-amber-600 shrink-0" />
                )}
                <span className="font-mono text-stone-700 truncate">{viewingAttachment.fileName}</span>
              </div>
              <a
                href={viewingAttachment.url}
                download={viewingAttachment.fileName}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D2149] hover:bg-[#16336e] text-white font-semibold text-xs shrink-0 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                Download Original
              </a>
            </div>

            {viewingAttachment.isPdf ? (
              <iframe
                src={viewingAttachment.url}
                title="Original Supplier Invoice PDF"
                className="w-full h-[70vh] rounded-xl border border-stone-200 bg-white"
              />
            ) : (
              <div className="bg-stone-900/5 rounded-xl border border-stone-200 p-2 flex items-center justify-center max-h-[72vh] overflow-auto">
                <img
                  src={viewingAttachment.url}
                  alt={viewingAttachment.fileName}
                  className="max-h-[68vh] w-auto rounded-lg object-contain"
                />
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
};
