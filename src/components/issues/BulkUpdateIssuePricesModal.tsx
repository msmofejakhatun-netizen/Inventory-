import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Download,
  History,
  Loader2,
  RefreshCw,
  ShieldCheck,
  User,
} from 'lucide-react';
import type { Issue, IssueCorrectionRecord, IssueSession, Item, UserRole } from '../../types';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { exportToCsv } from '../../services/exportService';
import {
  executeAllIssuedPricesSync,
  previewAllIssuedPricesSync,
  type ExecuteBulkIssuePriceSyncResult,
} from '../../services/bulkIssuePriceService';
import {
  buildBulkIssuePriceSyncPlan,
  groupBulkPriceCorrectionRuns,
  type BulkIssuePriceSyncPlan,
  type BulkPriceRateMode,
  type BulkSyncSkippedItemSummary,
} from '../../utils/bulkIssuePriceSync';
import {
  formatDateKeyReadable,
  formatDateTimeInTimeZone,
  formatQty,
} from '../../utils/issueManagement';

interface BulkUpdateIssuePricesModalProps {
  isOpen: boolean;
  restaurantId: string;
  restaurantName?: string;
  currencySymbol: string;
  timezone?: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
  hasManageInventoryPermission: boolean;
  allCorrections: IssueCorrectionRecord[];
  onClose: () => void;
  onCompleted: (summary: ExecuteBulkIssuePriceSyncResult) => void;
}

export const BulkUpdateIssuePricesModal: React.FC<BulkUpdateIssuePricesModalProps> = ({
  isOpen,
  restaurantId,
  restaurantName,
  currencySymbol,
  timezone,
  actorUid,
  actorName,
  actorRole,
  hasManageInventoryPermission,
  allCorrections,
  onClose,
  onCompleted,
}) => {
  const [activeTab, setActiveTab] = useState<'UPDATE' | 'HISTORY'>('UPDATE');
  const [rateMode, setRateMode] = useState<BulkPriceRateMode>('CURRENT_RATE');
  const [stage, setStage] = useState<'LOADING' | 'READY' | 'SAVING' | 'DONE' | 'ERROR'>('LOADING');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);

  // Cached raw Firestore snapshot for instant switching between Current Rate and WAC without extra reads
  const [loadedData, setLoadedData] = useState<{
    items: Item[];
    sessions: IssueSession[];
    issues: Issue[];
    loadedAt: string;
  } | null>(null);

  const [progress, setProgress] = useState<{ completed: number; total: number }>({
    completed: 0,
    total: 0,
  });
  const [lastResult, setLastResult] = useState<ExecuteBulkIssuePriceSyncResult | null>(null);
  const [lastSkippedSnapshot, setLastSkippedSnapshot] = useState<BulkSyncSkippedItemSummary[]>([]);

  const loadPreview = useCallback(
    async (mode: BulkPriceRateMode = 'CURRENT_RATE') => {
      if (!restaurantId) return;
      setStage('LOADING');
      setErrorMsg(null);
      setConfirmChecked(false);
      setLastResult(null);
      try {
        const res = await previewAllIssuedPricesSync(restaurantId, mode);
        setLoadedData({
          items: res.items,
          sessions: res.sessions,
          issues: res.issues,
          loadedAt: res.loadedAt,
        });
        setStage('READY');
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Failed to scan issued records. Please try again.'
        );
        setStage('ERROR');
      }
    },
    [restaurantId]
  );

  useEffect(() => {
    if (isOpen) {
      setActiveTab('UPDATE');
      setRateMode('CURRENT_RATE');
      void loadPreview('CURRENT_RATE');
    } else {
      setLoadedData(null);
      setErrorMsg(null);
      setConfirmChecked(false);
      setLastResult(null);
      setLastSkippedSnapshot([]);
      setProgress({ completed: 0, total: 0 });
    }
  }, [isOpen, loadPreview]);

  const plan: BulkIssuePriceSyncPlan | null = useMemo(() => {
    if (!loadedData) return null;
    return buildBulkIssuePriceSyncPlan({
      items: loadedData.items,
      sessions: loadedData.sessions,
      issues: loadedData.issues,
      rateMode,
    });
  }, [loadedData, rateMode]);

  const bulkRunHistory = useMemo(
    () => groupBulkPriceCorrectionRuns(allCorrections),
    [allCorrections]
  );

  const formatMoney = (val: number) =>
    `${currencySymbol}${(Number(val) || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const formatSignedMoney = (val: number) => {
    const abs = Math.abs(Number(val) || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    if (val > 0.0001) return `+${currencySymbol}${abs}`;
    if (val < -0.0001) return `-${currencySymbol}${abs}`;
    return `${currencySymbol}0.00`;
  };

  const handleExportSkippedCsv = (skippedList: BulkSyncSkippedItemSummary[]) => {
    if (skippedList.length === 0) return;
    const headers = [
      'Item Name',
      'Unit',
      'Reason',
      'Affected Issue Lines',
      'Total Issued Qty',
      'Departments',
      'Sample Issue IDs',
    ];
    const rows = skippedList.map((it) => [
      it.itemName,
      it.unit,
      it.reasonLabel,
      it.affectedLinesCount,
      it.totalIssuedQty,
      it.departments.join('; '),
      it.issueNumbers.join('; '),
    ]);
    exportToCsv(`skipped_issued_items_for_manual_rate_${restaurantName || 'stoqo'}`, headers, rows);
  };

  const handleRunUpdate = async () => {
    if (!plan || stage === 'SAVING') return;
    if (!actorUid || !actorRole) {
      setErrorMsg('Authentication session is missing. Please sign in again.');
      return;
    }
    if (!confirmChecked) {
      setErrorMsg('Please confirm before applying the bulk price update.');
      return;
    }

    setStage('SAVING');
    setErrorMsg(null);
    setProgress({ completed: 0, total: plan.summary.totalAffectedRecords });
    setLastSkippedSnapshot(plan.skippedItems);

    try {
      const result = await executeAllIssuedPricesSync(restaurantId, {
        plan,
        actorUid,
        actorName: actorName || 'Authorized User',
        actorRole,
        hasManageInventoryPermission,
        onProgress: (completed, total) => setProgress({ completed, total }),
      });
      setLastResult(result);
      setStage('DONE');
      onCompleted(result);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Bulk price update failed. Please try again.'
      );
      setStage('READY');
    }
  };

  const renderSkippedSection = (skippedList: BulkSyncSkippedItemSummary[]) => {
    if (skippedList.length === 0) return null;
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-amber-950 font-extrabold text-[11px] uppercase tracking-wider">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Skipped Items — Manual Correction Needed ({skippedList.length}{' '}
              {skippedList.length === 1 ? 'Item' : 'Items'})
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleExportSkippedCsv(skippedList)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 text-[10px] font-bold"
          >
            <Download className="w-3 h-3" />
            <span>Export CSV</span>
          </button>
        </div>
        <p className="text-[11px] text-amber-900 leading-relaxed">
          These items were skipped because they have no matching inventory item or no Current Rate
          configured. Their existing issued prices were kept unchanged—update their rates in Current
          Stock or use <strong>Edit Price</strong> manually.
        </p>
        <div className="rounded-lg border border-amber-200 bg-white max-h-44 overflow-auto">
          <table className="w-full text-left border-collapse text-[11px]">
            <thead className="bg-amber-100/70 text-amber-950 text-[10px] font-bold uppercase sticky top-0">
              <tr>
                <th className="py-1.5 px-2.5">Item</th>
                <th className="py-1.5 px-2.5">Reason</th>
                <th className="py-1.5 px-2.5 text-right">Lines / Qty</th>
                <th className="py-1.5 px-2.5">Departments</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-amber-100">
              {skippedList.map((item) => (
                <tr key={item.key}>
                  <td className="py-1.5 px-2.5 font-bold text-stone-900">{item.itemName}</td>
                  <td className="py-1.5 px-2.5 text-amber-900">
                    {item.reason === 'NOT_FOUND_IN_INVENTORY'
                      ? 'Not in Current Stock'
                      : 'Missing / Zero Rate'}
                  </td>
                  <td className="py-1.5 px-2.5 text-right font-mono text-stone-700 whitespace-nowrap">
                    {item.affectedLinesCount} ({formatQty(item.totalIssuedQty)} {item.unit})
                  </td>
                  <td className="py-1.5 px-2.5 text-stone-600 truncate max-w-[160px]">
                    {item.departments.join(', ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <Modal
      id="bulk-update-issue-prices-modal"
      isOpen={isOpen}
      onClose={stage === 'SAVING' ? () => {} : onClose}
      title="Update All Issued Prices to Current Rate"
      subtitle="One-click bulk price sync across all departments & all existing issue records"
      maxWidth="3xl"
    >
      <div className="space-y-4 text-xs">
        {/* Tabs: Run Update / Update History */}
        <div className="flex border-b border-stone-200 gap-1">
          <button
            type="button"
            disabled={stage === 'SAVING'}
            onClick={() => setActiveTab('UPDATE')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold border-b-2 transition-colors ${
              activeTab === 'UPDATE'
                ? 'border-[#FF5A1F] text-[#0D2149]'
                : 'border-transparent text-stone-500 hover:text-stone-700'
            }`}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Run Bulk Update</span>
          </button>
          <button
            type="button"
            disabled={stage === 'SAVING'}
            onClick={() => setActiveTab('HISTORY')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold border-b-2 transition-colors ${
              activeTab === 'HISTORY'
                ? 'border-[#FF5A1F] text-[#0D2149]'
                : 'border-transparent text-stone-500 hover:text-stone-700'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Update History ({bulkRunHistory.length})</span>
          </button>
        </div>

        {activeTab === 'HISTORY' ? (
          bulkRunHistory.length === 0 ? (
            <div className="rounded-xl border border-stone-200 bg-stone-50 p-8 text-center space-y-2">
              <History className="w-7 h-7 text-stone-400 mx-auto" />
              <p className="font-bold text-stone-700">No bulk price updates run yet</p>
              <p className="text-[11px] text-stone-500 max-w-sm mx-auto">
                Each time you run &ldquo;Update All Prices to Current Rate&rdquo;, a summary entry
                is logged here and per-item history is saved in every record&rsquo;s Edit History.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 max-h-[60vh] overflow-y-auto pr-1">
              {bulkRunHistory.map((run) => (
                <div
                  key={run.runId}
                  className="rounded-xl border border-stone-200 bg-white p-3.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge variant="warning" size="sm">
                        {run.rateModeLabel}
                      </Badge>
                      <span className="inline-flex items-center gap-1 font-bold text-stone-900">
                        <User className="w-3.5 h-3.5 text-[#FF5A1F]" />
                        {run.editedByName}
                      </span>
                      <span className="text-[10px] text-stone-500">
                        ({run.editedByRole.replace('_', ' ')})
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] text-stone-500">
                      <Clock className="w-3 h-3" />
                      {formatDateTimeInTimeZone(run.createdAt, timezone)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] bg-stone-50 border border-stone-100 rounded-lg p-2.5">
                    <div>
                      <span className="text-[10px] text-stone-500 block">Records Updated</span>
                      <span className="font-mono font-bold text-[#0D2149]">
                        {run.recordsUpdated}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-stone-500 block">Item Lines Updated</span>
                      <span className="font-mono font-bold text-[#0D2149]">
                        {run.itemLinesUpdated}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-stone-500 block">Value Change</span>
                      <span className="font-mono font-semibold text-stone-700">
                        {formatMoney(run.previousTotalValue)} → {formatMoney(run.updatedTotalValue)}
                      </span>
                    </div>
                    <div className="sm:text-right">
                      <span className="text-[10px] text-stone-500 block">Net Difference</span>
                      <span
                        className={`font-mono font-extrabold ${
                          run.totalValueDelta > 0.0001
                            ? 'text-amber-700'
                            : run.totalValueDelta < -0.0001
                            ? 'text-emerald-700'
                            : 'text-stone-500'
                        }`}
                      >
                        {formatSignedMoney(run.totalValueDelta)}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : stage === 'LOADING' ? (
          <div className="py-12 text-center space-y-3">
            <Loader2 className="w-8 h-8 animate-spin text-[#FF5A1F] mx-auto" />
            <div>
              <p className="font-bold text-[#0D2149] text-sm">
                Scanning all issue records &amp; inventory rates...
              </p>
              <p className="text-[11px] text-stone-500 mt-1">
                Matching every issued item across all departments with its latest Current Rate / WAC.
              </p>
            </div>
          </div>
        ) : stage === 'ERROR' ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 flex items-start gap-2.5 text-rose-800">
              <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Could not scan issue records</p>
                <p className="text-[11px] mt-0.5">{errorMsg}</p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-bold"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => void loadPreview(rateMode)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0D2149] text-white font-bold"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
            </div>
          </div>
        ) : stage === 'SAVING' ? (
          <div className="py-10 text-center space-y-4">
            <Loader2 className="w-9 h-9 animate-spin text-[#FF5A1F] mx-auto" />
            <div className="space-y-1">
              <p className="font-extrabold text-[#0D2149] text-sm">
                Updating issued item prices across all departments...
              </p>
              <p className="text-[11px] text-stone-500 font-mono">
                {progress.completed} of {progress.total} issue records updated
              </p>
            </div>
            <progress
              value={progress.total > 0 ? progress.completed : 0}
              max={Math.max(1, progress.total)}
              className="block w-full max-w-sm mx-auto h-2.5 rounded-full overflow-hidden accent-[#FF5A1F]"
            />
            <p className="text-[10px] text-stone-400">
              Please keep this window open until finished. Stock balances and quantities are NOT
              being modified.
            </p>
          </div>
        ) : stage === 'DONE' && lastResult ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex items-start gap-3 text-emerald-950">
              <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-extrabold text-sm text-emerald-900">
                  Successfully updated {lastResult.itemLinesUpdated} issued{' '}
                  {lastResult.itemLinesUpdated === 1 ? 'item' : 'items'} across{' '}
                  {lastResult.recordsUpdated}{' '}
                  {lastResult.recordsUpdated === 1 ? 'record' : 'records'}!
                </p>
                <p className="text-[11px] text-emerald-800 leading-relaxed">
                  Total value recalculated from{' '}
                  <span className="font-mono font-bold">
                    {formatMoney(lastResult.previousTotalValue)}
                  </span>{' '}
                  to{' '}
                  <span className="font-mono font-bold">
                    {formatMoney(lastResult.updatedTotalValue)}
                  </span>{' '}
                  ({formatSignedMoney(lastResult.totalValueDelta)}). All issued quantities, stock
                  balances, and stock transaction history remain unchanged. Reports have been
                  refreshed automatically.
                </p>
              </div>
            </div>

            {renderSkippedSection(lastSkippedSnapshot)}

            <div className="pt-2 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void loadPreview(rateMode)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Re-scan Rates</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-5 py-2 rounded-lg bg-[#0D2149] hover:bg-[#153168] text-white font-bold"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          /* READY / CONFIRMATION POPUP */
          plan && (
            <div className="space-y-4">
              {/* Zero-Stock-Impact Banner */}
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 flex items-start gap-2.5 text-emerald-950">
                <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-bold text-[11px] uppercase tracking-wider text-emerald-800">
                    Price-Only Bulk Sync • Zero Stock Impact
                  </p>
                  <p className="text-[11px] text-emerald-900">
                    Updates prices and calculated totals across ALL departments and ALL existing
                    issue records ({plan.summary.totalRecordsScanned} records scanned). Issued
                    quantities, stock balances, and stock transaction history stay completely
                    unchanged.
                  </p>
                </div>
              </div>

              {/* Rate Source Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5">
                <div>
                  <span className="font-bold text-[#0D2149] text-[11px] block">
                    Rate Source for Recalculation
                  </span>
                  <span className="text-[10px] text-stone-500">
                    Matches each issued item with Current Stock and fetches its latest saved rate
                  </span>
                </div>
                <div className="inline-flex rounded-lg border border-stone-300 bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setRateMode('CURRENT_RATE');
                      setConfirmChecked(false);
                    }}
                    className={`px-3 py-1 rounded-md text-[11px] font-bold transition-colors ${
                      rateMode === 'CURRENT_RATE'
                        ? 'bg-[#0D2149] text-white'
                        : 'text-stone-600 hover:bg-stone-100'
                    }`}
                  >
                    Current Rate (Default)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRateMode('WAC');
                      setConfirmChecked(false);
                    }}
                    className={`px-3 py-1 rounded-md text-[11px] font-bold transition-colors ${
                      rateMode === 'WAC'
                        ? 'bg-[#0D2149] text-white'
                        : 'text-stone-600 hover:bg-stone-100'
                    }`}
                  >
                    WAC (Avg Cost)
                  </button>
                </div>
              </div>

              {errorMsg && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 flex items-start gap-2 text-rose-800 text-[11px] font-medium"
                >
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* KPI Impact Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="rounded-xl border border-stone-200 bg-white p-3">
                  <span className="text-[10px] uppercase font-bold text-stone-500 block">
                    Records to Update
                  </span>
                  <span className="text-lg font-mono font-black text-[#0D2149] mt-0.5 block">
                    {plan.summary.totalAffectedRecords}
                  </span>
                  <span className="text-[10px] text-stone-500">
                    of {plan.summary.totalRecordsScanned} total
                  </span>
                </div>

                <div className="rounded-xl border border-stone-200 bg-white p-3">
                  <span className="text-[10px] uppercase font-bold text-stone-500 block">
                    Item Lines to Update
                  </span>
                  <span className="text-lg font-mono font-black text-[#FF5A1F] mt-0.5 block">
                    {plan.summary.totalUpdatedItemLines}
                  </span>
                  <span className="text-[10px] text-stone-500">
                    across {plan.summary.affectedDepartmentsCount} dept(s)
                  </span>
                </div>

                <div className="rounded-xl border border-stone-200 bg-white p-3">
                  <span className="text-[10px] uppercase font-bold text-stone-500 block">
                    Already Up to Date
                  </span>
                  <span className="text-lg font-mono font-black text-emerald-700 mt-0.5 block">
                    {plan.summary.alreadyUpToDateLinesCount}
                  </span>
                  <span className="text-[10px] text-stone-500">no change needed</span>
                </div>

                <div
                  className={`rounded-xl border p-3 ${
                    plan.summary.uniqueSkippedItemsCount > 0
                      ? 'border-amber-300 bg-amber-50/70'
                      : 'border-stone-200 bg-white'
                  }`}
                >
                  <span className="text-[10px] uppercase font-bold text-stone-500 block">
                    Skipped (No Rate)
                  </span>
                  <span
                    className={`text-lg font-mono font-black mt-0.5 block ${
                      plan.summary.uniqueSkippedItemsCount > 0
                        ? 'text-amber-800'
                        : 'text-stone-400'
                    }`}
                  >
                    {plan.summary.uniqueSkippedItemsCount}
                  </span>
                  <span className="text-[10px] text-stone-500">
                    {plan.summary.skippedLinesCount} line(s)
                  </span>
                </div>
              </div>

              {/* Overall Value Impact */}
              {plan.summary.totalAffectedRecords > 0 ? (
                <div className="rounded-xl bg-[#0D2149] text-white p-3.5 grid grid-cols-3 gap-2 text-center">
                  <div>
                    <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                      Previous Total (Affected)
                    </span>
                    <span className="font-mono font-bold text-sm mt-0.5 block">
                      {formatMoney(plan.summary.previousTotalValue)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                      Updated Total
                    </span>
                    <span className="font-mono font-extrabold text-sm text-[#FF7A29] mt-0.5 block">
                      {formatMoney(plan.summary.updatedTotalValue)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                      Net Value Impact
                    </span>
                    <span
                      className={`font-mono font-extrabold text-sm mt-0.5 block ${
                        plan.summary.totalValueDelta > 0.0001
                          ? 'text-amber-300'
                          : plan.summary.totalValueDelta < -0.0001
                          ? 'text-emerald-300'
                          : 'text-slate-300'
                      }`}
                    >
                      {formatSignedMoney(plan.summary.totalValueDelta)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-center space-y-1">
                  <CheckCircle2 className="w-6 h-6 text-emerald-600 mx-auto" />
                  <p className="font-bold text-emerald-900">
                    All matched issued items are already synced with the latest{' '}
                    {rateMode === 'WAC' ? 'WAC' : 'Current Rate'}!
                  </p>
                  <p className="text-[11px] text-emerald-800">
                    No price updates are needed right now. You can re-run this anytime Current Rates
                    change.
                  </p>
                </div>
              )}

              {/* Separate Skipped Items List */}
              {renderSkippedSection(plan.skippedItems)}

              {/* Preview of Item Lines to Be Updated */}
              {plan.previewLines.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-bold text-[#0D2149] uppercase tracking-wider">
                      Preview of Price Changes ({plan.previewLines.length} lines)
                    </span>
                    {plan.previewLines.length > 100 && (
                      <span className="text-[10px] text-stone-500">
                        Showing first 100 of {plan.previewLines.length}
                      </span>
                    )}
                  </div>
                  <div className="rounded-xl border border-stone-200 overflow-hidden max-h-56 overflow-y-auto">
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead className="bg-stone-50 border-b border-stone-200 text-[10px] font-bold uppercase text-stone-600 sticky top-0">
                        <tr>
                          <th className="py-2 px-2.5">Issue / Date</th>
                          <th className="py-2 px-2.5">Department</th>
                          <th className="py-2 px-2.5">Item &amp; Qty</th>
                          <th className="py-2 px-2.5 text-right">Old → New Rate</th>
                          <th className="py-2 px-2.5 text-right">Diff</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {plan.previewLines.slice(0, 100).map((line, idx) => (
                          <tr key={`${line.recordId}-${line.itemId}-${idx}`} className="bg-white">
                            <td className="py-1.5 px-2.5 whitespace-nowrap">
                              <span className="font-mono font-bold text-[#0D2149]">
                                #{line.issueNumber}
                              </span>
                              <span className="block text-[10px] text-stone-400 font-mono">
                                {formatDateKeyReadable(line.issueDate)}
                              </span>
                            </td>
                            <td className="py-1.5 px-2.5 text-stone-700 font-medium">
                              {line.departmentName}
                            </td>
                            <td className="py-1.5 px-2.5">
                              <span className="font-bold text-stone-900">{line.itemName}</span>
                              <span className="block text-[10px] text-stone-500 font-mono">
                                Qty: {formatQty(line.quantity)} {line.unit}
                              </span>
                            </td>
                            <td className="py-1.5 px-2.5 text-right font-mono whitespace-nowrap">
                              <span className="text-stone-400 line-through">
                                {formatMoney(line.previousRate)}
                              </span>{' '}
                              <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                              <span className="font-bold text-[#0D2149]">
                                {formatMoney(line.newRate)}
                              </span>
                            </td>
                            <td
                              className={`py-1.5 px-2.5 text-right font-mono font-bold whitespace-nowrap ${
                                line.valueDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                              }`}
                            >
                              {formatSignedMoney(line.valueDelta)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Confirmation Checkbox */}
              {plan.summary.totalAffectedRecords > 0 && (
                <label className="flex items-start gap-2.5 rounded-xl border border-[#0D2149]/20 bg-[#0D2149]/[0.03] px-3.5 py-3 cursor-pointer">
                  <input
                    id="confirm-bulk-price-sync-checkbox"
                    type="checkbox"
                    checked={confirmChecked}
                    onChange={(e) => {
                      setErrorMsg(null);
                      setConfirmChecked(e.target.checked);
                    }}
                    className="mt-0.5 w-4 h-4 rounded border-stone-300 text-[#FF5A1F] focus:ring-[#FF5A1F]"
                  />
                  <span className="text-[11px] text-stone-800 leading-relaxed font-medium">
                    I confirm updating{' '}
                    <strong>{plan.summary.totalUpdatedItemLines} issued item lines</strong> across{' '}
                    <strong>{plan.summary.totalAffectedRecords} issue records</strong> to their
                    latest {rateMode === 'WAC' ? 'WAC' : 'Current Rate'}. Issued quantities, stock
                    balances, and stock transaction history will remain unchanged, and all changes
                    will be logged permanently.
                  </span>
                </label>
              )}

              {/* Footer */}
              <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void loadPreview(rateMode)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Refresh Scan</span>
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold"
                  >
                    Cancel
                  </button>
                  {plan.summary.totalAffectedRecords > 0 && (
                    <button
                      id="confirm-execute-bulk-price-sync-btn"
                      type="button"
                      onClick={handleRunUpdate}
                      disabled={!confirmChecked}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e24c16] disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold transition-colors"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        Update All ({plan.summary.totalUpdatedItemLines}{' '}
                        {plan.summary.totalUpdatedItemLines === 1 ? 'Item' : 'Items'})
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )
        )}
      </div>
    </Modal>
  );
};
