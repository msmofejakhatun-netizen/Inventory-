import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  IndianRupee,
  Loader2,
  Lock,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { IssueSession, UserRole } from '../../types';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import {
  computeIssuePriceEditPlan,
  getOriginalBaselineRate,
  MAX_ISSUE_CORRECTION_REASON_LENGTH,
  MIN_ISSUE_CORRECTION_REASON_LENGTH,
  type IssuePriceEditLineInput,
} from '../../utils/issueCorrection';
import {
  formatDateKeyReadable,
  formatQty,
  formatShiftLabel,
} from '../../utils/issueManagement';
import { editDepartmentIssuePriceTransaction } from '../../services/restaurantService';

interface EditIssuePriceModalProps {
  session: IssueSession | null;
  restaurantId: string;
  currencySymbol: string;
  timezone?: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
  hasManageInventoryPermission: boolean;
  onClose: () => void;
  onSaved: (summary: {
    issueNumber: string;
    previousTotal: number;
    updatedTotal: number;
    changedCount: number;
    idempotentReplay: boolean;
  }) => void;
}

interface EditablePriceRowState {
  lineIndex: number;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  originalBaselineRate: number;
  currentRate: number;
  rateStr: string;
}

function generatePriceEditIdempotencyKey(sessionId: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `price_${sessionId.slice(0, 16)}_${rand}`;
}

export const EditIssuePriceModal: React.FC<EditIssuePriceModalProps> = ({
  session,
  restaurantId,
  currencySymbol,
  timezone,
  actorUid,
  actorName,
  actorRole,
  hasManageInventoryPermission,
  onClose,
  onSaved,
}) => {
  const [step, setStep] = useState<'EDIT' | 'CONFIRM'>('EDIT');
  const [rows, setRows] = useState<EditablePriceRowState[]>([]);
  const [correctionReason, setCorrectionReason] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState('');

  useEffect(() => {
    if (!session) return;
    setStep('EDIT');
    setRows(
      (session.items || []).map((it, idx) => {
        const currentRate = Number(it.rate) || 0;
        const baselineRate = getOriginalBaselineRate(session, it, idx);
        return {
          lineIndex: idx,
          itemId: it.itemId,
          itemName: it.itemName,
          unit: it.unit,
          quantity: Number(it.quantity) || 0,
          originalBaselineRate: baselineRate,
          currentRate,
          rateStr: String(currentRate),
        };
      })
    );
    setCorrectionReason('');
    setConfirmChecked(false);
    setSaving(false);
    setErrorMsg(null);
    setIdempotencyKey(generatePriceEditIdempotencyKey(session.id));
  }, [session]);

  const editedPrices: IssuePriceEditLineInput[] = useMemo(
    () =>
      rows.map((r) => ({
        lineIndex: r.lineIndex,
        rate: r.rateStr.trim() === '' ? NaN : Number(r.rateStr),
      })),
    [rows]
  );

  const previewPlan = useMemo(() => {
    if (!session) return null;
    return computeIssuePriceEditPlan({
      session,
      editedPrices,
      correctionReason,
      actorRole,
      hasManageInventoryPermission,
    });
  }, [session, editedPrices, correctionReason, actorRole, hasManageInventoryPermission]);

  if (!session || !previewPlan) return null;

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

  const handleRateChange = (lineIndex: number, nextValue: string) => {
    setErrorMsg(null);
    setRows((prev) =>
      prev.map((row) => (row.lineIndex === lineIndex ? { ...row, rateStr: nextValue } : row))
    );
  };

  const handleResetLineToCurrent = (lineIndex: number) => {
    setErrorMsg(null);
    setRows((prev) =>
      prev.map((row) =>
        row.lineIndex === lineIndex ? { ...row, rateStr: String(row.currentRate) } : row
      )
    );
  };

  const handleReviewBeforeSave = () => {
    if (!previewPlan.valid) {
      setErrorMsg(previewPlan.errors[0] || 'Please fix the validation errors before continuing.');
      return;
    }
    setErrorMsg(null);
    setConfirmChecked(false);
    setStep('CONFIRM');
  };

  const handleConfirmAndSave = async () => {
    if (saving) return;
    if (!confirmChecked) {
      setErrorMsg('Please tick the confirmation box to proceed.');
      return;
    }
    if (!actorRole || !actorUid) {
      setErrorMsg('Authentication session is missing. Please sign in again.');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const result = await editDepartmentIssuePriceTransaction(restaurantId, {
        sessionId: session.id,
        isLegacy: Boolean(session.isLegacy),
        legacyIssueId: session.isLegacy ? session.items?.[0]?.issueRecordId : undefined,
        editedPrices,
        correctionReason,
        actorUid,
        actorName: actorName || 'Authorized User',
        actorRole,
        hasManageInventoryPermission,
        timezone,
        idempotencyKey,
        confirmedPriceChange: true,
      });

      onSaved({
        issueNumber: session.issueNumber,
        previousTotal: result.correction.originalTotalValue,
        updatedTotal: result.correction.updatedTotalValue,
        changedCount: previewPlan.changedLineCount,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to save price correction. Please try again.'
      );
      setSaving(false);
    }
  };

  const changedRows = previewPlan.priceChangeRows.filter((r) => r.changed);
  const hasPreviousPriceEdit = rows.some(
    (r) => Math.abs(r.currentRate - r.originalBaselineRate) > 0.0001
  );

  return (
    <Modal
      id="edit-issue-price-modal"
      isOpen={Boolean(session)}
      onClose={saving ? () => {} : onClose}
      title={
        step === 'EDIT'
          ? `Edit Prices — Issue #${session.issueNumber}`
          : `Confirm Price Correction — Issue #${session.issueNumber}`
      }
      subtitle={`${session.departmentName} • ${formatDateKeyReadable(session.issueDate)} • ${formatShiftLabel(session.shift)}`}
      maxWidth="2xl"
    >
      <div className="space-y-4 text-xs">
        {/* Step Indicator & Zero-Stock-Impact Banner */}
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 flex items-start gap-2.5 text-emerald-950">
          <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-bold text-[11px] uppercase tracking-wider text-emerald-800">
              Price-Only Correction • Zero Stock Impact
            </p>
            <p className="text-[11px] leading-relaxed text-emerald-900">
              Updating rates here recalculates issue totals and consumption reports only. Issued
              quantities, store stock balance, and stock ledger transactions are never changed, and
              no duplicate issue entry is created.
            </p>
          </div>
        </div>

        {/* Record Warnings (Signed / Zero Rate) */}
        {previewPlan.warnings.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 space-y-1 text-[11px] text-amber-950">
            {previewPlan.warnings.map((w, idx) => (
              <div key={idx} className="flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}

        {/* Validation / Server Error Alert */}
        {errorMsg && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 flex items-start gap-2 text-rose-800 text-[11px] font-medium"
          >
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {step === 'EDIT' ? (
          <>
            {/* Desktop Table */}
            <div className="hidden sm:block rounded-xl border border-stone-200 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="bg-[#0D2149] text-white text-[10px] font-bold uppercase tracking-wider">
                    <tr>
                      <th className="py-2.5 px-3">Item</th>
                      <th className="py-2.5 px-2.5 text-right">Qty (Locked)</th>
                      <th className="py-2.5 px-2.5 text-right">
                        {hasPreviousPriceEdit ? 'Original / Current' : 'Original Rate'}
                      </th>
                      <th className="py-2.5 px-2.5 text-right">Updated Rate ({currencySymbol})</th>
                      <th className="py-2.5 px-2.5 text-right">Revised Total</th>
                      <th className="py-2.5 px-3 text-right">Diff</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {rows.map((row, idx) => {
                      const calc = previewPlan.priceChangeRows[idx];
                      const prevDifferentFromBase =
                        Math.abs(row.currentRate - row.originalBaselineRate) > 0.0001;
                      return (
                        <tr
                          key={`${row.itemId}-${row.lineIndex}`}
                          className={calc?.changed ? 'bg-[#FF5A1F]/[0.04]' : 'bg-white'}
                        >
                          <td className="py-2.5 px-3">
                            <p className="font-bold text-stone-900">{row.itemName}</p>
                            <p className="text-[10px] text-stone-500">Unit: {row.unit}</p>
                          </td>
                          <td className="py-2.5 px-2.5 text-right font-mono font-semibold text-stone-700 whitespace-nowrap">
                            <span className="inline-flex items-center gap-1">
                              <Lock className="w-3 h-3 text-stone-400" />
                              {formatQty(row.quantity)} {row.unit}
                            </span>
                          </td>
                          <td className="py-2.5 px-2.5 text-right font-mono whitespace-nowrap">
                            <div className="font-semibold text-stone-700">
                              {formatMoney(row.originalBaselineRate)}
                            </div>
                            {prevDifferentFromBase && (
                              <div className="text-[10px] text-[#0D2149]">
                                Now: {formatMoney(row.currentRate)}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <div className="relative">
                                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-stone-400 font-bold text-[11px]">
                                  {currencySymbol}
                                </span>
                                <input
                                  id={`edit-price-input-${row.lineIndex}`}
                                  type="number"
                                  inputMode="decimal"
                                  min="0"
                                  step="any"
                                  value={row.rateStr}
                                  onChange={(e) => handleRateChange(row.lineIndex, e.target.value)}
                                  className="w-28 pl-5 pr-2 py-1.5 text-right font-mono font-bold text-stone-900 rounded-lg border border-stone-300 focus:border-[#FF5A1F] focus:ring-2 focus:ring-[#FF5A1F]/20 outline-none bg-white"
                                />
                              </div>
                              {calc?.changed && (
                                <button
                                  type="button"
                                  onClick={() => handleResetLineToCurrent(row.lineIndex)}
                                  className="p-1.5 rounded-lg text-stone-400 hover:text-[#0D2149] hover:bg-stone-100"
                                  title="Reset to current rate"
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-2.5 text-right font-mono font-bold text-[#0D2149] whitespace-nowrap">
                            {formatMoney(calc?.updatedValue ?? 0)}
                            {calc?.changed && (
                              <div className="text-[10px] font-normal text-stone-400 line-through">
                                {formatMoney(calc.previousValue)}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                            {calc?.changed ? (
                              <span
                                className={
                                  calc.valueDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                                }
                              >
                                {formatSignedMoney(calc.valueDelta)}
                              </span>
                            ) : (
                              <span className="text-stone-300">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile Cards */}
            <div className="sm:hidden space-y-2.5">
              {rows.map((row, idx) => {
                const calc = previewPlan.priceChangeRows[idx];
                const prevDifferentFromBase =
                  Math.abs(row.currentRate - row.originalBaselineRate) > 0.0001;
                return (
                  <div
                    key={`${row.itemId}-${row.lineIndex}`}
                    className={`rounded-xl border p-3 space-y-2.5 ${
                      calc?.changed
                        ? 'border-[#FF5A1F]/40 bg-[#FF5A1F]/[0.03]'
                        : 'border-stone-200 bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-bold text-stone-900 text-xs">{row.itemName}</p>
                        <p className="text-[10px] text-stone-500 flex items-center gap-1 mt-0.5">
                          <Lock className="w-3 h-3 text-stone-400" />
                          <span>
                            Qty (Locked): {formatQty(row.quantity)} {row.unit}
                          </span>
                        </p>
                      </div>
                      {calc?.changed && (
                        <Badge variant="warning" size="sm">
                          {formatSignedMoney(calc.valueDelta)}
                        </Badge>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px]">
                      <div className="rounded-lg bg-stone-50 border border-stone-200/70 px-2.5 py-1.5">
                        <span className="text-[10px] text-stone-500 block">Original Rate</span>
                        <span className="font-mono font-bold text-stone-800">
                          {formatMoney(row.originalBaselineRate)}
                        </span>
                        {prevDifferentFromBase && (
                          <span className="text-[10px] text-[#0D2149] block font-mono">
                            Current: {formatMoney(row.currentRate)}
                          </span>
                        )}
                      </div>
                      <div>
                        <label className="text-[10px] font-bold text-stone-600 block mb-0.5">
                          Updated Rate ({currencySymbol})
                        </label>
                        <input
                          type="number"
                          inputMode="decimal"
                          min="0"
                          step="any"
                          value={row.rateStr}
                          onChange={(e) => handleRateChange(row.lineIndex, e.target.value)}
                          className="w-full px-2.5 py-1.5 text-right font-mono font-bold text-stone-900 rounded-lg border border-stone-300 focus:border-[#FF5A1F] outline-none bg-white"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-1 border-t border-stone-100 text-[11px]">
                      <span className="text-stone-500">Revised Total</span>
                      <span className="font-mono font-extrabold text-[#0D2149]">
                        {calc?.changed && (
                          <span className="text-stone-400 font-normal line-through mr-1.5">
                            {formatMoney(calc.previousValue)}
                          </span>
                        )}
                        {formatMoney(calc?.updatedValue ?? 0)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Session Total Comparison Bar */}
            <div className="rounded-xl bg-[#0D2149] text-white p-3.5 grid grid-cols-3 gap-2 text-center">
              <div>
                <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                  Current Total
                </span>
                <span className="font-mono font-bold text-sm mt-0.5 block">
                  {formatMoney(previewPlan.previousTotalValue)}
                </span>
              </div>
              <div>
                <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                  Revised Total
                </span>
                <span className="font-mono font-extrabold text-sm text-[#FF7A29] mt-0.5 block">
                  {formatMoney(previewPlan.updatedTotalValue)}
                </span>
              </div>
              <div>
                <span className="text-[10px] uppercase tracking-wider text-slate-300 block">
                  Net Change
                </span>
                <span
                  className={`font-mono font-extrabold text-sm mt-0.5 block ${
                    previewPlan.totalValueDelta > 0.0001
                      ? 'text-amber-300'
                      : previewPlan.totalValueDelta < -0.0001
                      ? 'text-emerald-300'
                      : 'text-slate-300'
                  }`}
                >
                  {formatSignedMoney(previewPlan.totalValueDelta)}
                </span>
              </div>
            </div>

            {/* Reason for Price Change */}
            <div className="space-y-1.5">
              <label
                htmlFor="price-correction-reason"
                className="block font-bold text-stone-800 text-[11px] uppercase tracking-wider"
              >
                Reason for Price Change <span className="text-rose-600">*</span>
              </label>
              <textarea
                id="price-correction-reason"
                rows={2}
                maxLength={MAX_ISSUE_CORRECTION_REASON_LENGTH}
                value={correctionReason}
                onChange={(e) => {
                  setErrorMsg(null);
                  setCorrectionReason(e.target.value);
                }}
                placeholder="e.g. Updated to actual invoice rate / corrected Greenpeas PKT valuation"
                className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs text-stone-900 focus:border-[#FF5A1F] focus:ring-2 focus:ring-[#FF5A1F]/20 outline-none resize-none"
              />
              <div className="flex items-center justify-between text-[10px] text-stone-400">
                <span>Minimum {MIN_ISSUE_CORRECTION_REASON_LENGTH} characters (recorded permanently)</span>
                <span className="font-mono">
                  {correctionReason.trim().length}/{MAX_ISSUE_CORRECTION_REASON_LENGTH}
                </span>
              </div>
            </div>

            {/* Step 1 Footer */}
            <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold text-xs"
              >
                Cancel
              </button>
              <button
                id="review-price-change-btn"
                type="button"
                onClick={handleReviewBeforeSave}
                disabled={!previewPlan.valid}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e24c16] disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs transition-colors"
              >
                <IndianRupee className="w-3.5 h-3.5" />
                <span>
                  Review Price Change{changedRows.length > 0 ? ` (${changedRows.length})` : ''}
                </span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </>
        ) : (
          /* STEP 2: EXPLICIT CONFIRMATION POPUP */
          <div className="space-y-4">
            <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-extrabold uppercase tracking-wider text-[#0D2149]">
                  Confirm Price Changes ({changedRows.length}{' '}
                  {changedRows.length === 1 ? 'Item' : 'Items'})
                </span>
                <Badge variant="neutral" size="sm">
                  Stock Unchanged
                </Badge>
              </div>

              <div className="rounded-lg border border-stone-200 bg-white overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-stone-100 border-b border-stone-200 text-[10px] font-bold uppercase text-stone-600">
                      <tr>
                        <th className="py-2 px-3">Item</th>
                        <th className="py-2 px-2.5 text-right">Qty</th>
                        <th className="py-2 px-2.5 text-right">Old Rate</th>
                        <th className="py-2 px-2.5 text-right">New Rate</th>
                        <th className="py-2 px-2.5 text-right">Revised Total</th>
                        <th className="py-2 px-3 text-right">Diff</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {changedRows.map((row) => (
                        <tr key={`${row.itemId}-${row.lineIndex}`}>
                          <td className="py-2 px-3 font-bold text-stone-900">{row.itemName}</td>
                          <td className="py-2 px-2.5 text-right font-mono text-stone-700 whitespace-nowrap">
                            {formatQty(row.quantity)} {row.unit}
                          </td>
                          <td className="py-2 px-2.5 text-right font-mono text-stone-500 line-through whitespace-nowrap">
                            {formatMoney(row.previousRate)}
                          </td>
                          <td className="py-2 px-2.5 text-right font-mono font-bold text-[#0D2149] whitespace-nowrap">
                            {formatMoney(row.updatedRate)}
                          </td>
                          <td className="py-2 px-2.5 text-right font-mono font-extrabold text-[#0D2149] whitespace-nowrap">
                            {formatMoney(row.updatedValue)}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono font-bold whitespace-nowrap ${
                              row.valueDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                            }`}
                          >
                            {formatSignedMoney(row.valueDelta)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-[11px]">
                <span className="text-stone-600">
                  Issue Total:{' '}
                  <span className="font-mono line-through text-stone-400">
                    {formatMoney(previewPlan.previousTotalValue)}
                  </span>{' '}
                  <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                  <span className="font-mono font-extrabold text-[#0D2149]">
                    {formatMoney(previewPlan.updatedTotalValue)}
                  </span>
                </span>
                <span
                  className={`font-mono font-extrabold ${
                    previewPlan.totalValueDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                  }`}
                >
                  {formatSignedMoney(previewPlan.totalValueDelta)}
                </span>
              </div>
            </div>

            <div className="rounded-xl border border-stone-200 bg-white px-3.5 py-2.5 text-[11px]">
              <span className="font-bold uppercase tracking-wider text-[10px] text-stone-500 block mb-0.5">
                Audit Reason
              </span>
              <p className="text-stone-900 font-medium">{previewPlan.correctionReason}</p>
            </div>

            <label className="flex items-start gap-2.5 rounded-xl border border-[#0D2149]/20 bg-[#0D2149]/[0.03] px-3.5 py-3 cursor-pointer">
              <input
                id="confirm-price-change-checkbox"
                type="checkbox"
                checked={confirmChecked}
                onChange={(e) => {
                  setErrorMsg(null);
                  setConfirmChecked(e.target.checked);
                }}
                className="mt-0.5 w-4 h-4 rounded border-stone-300 text-[#FF5A1F] focus:ring-[#FF5A1F]"
              />
              <span className="text-[11px] text-stone-800 leading-relaxed font-medium">
                I confirm these updated item prices are correct. I understand that issued quantities,
                store stock balances, and stock ledger transactions will remain unchanged, and all
                original/updated prices will be permanently logged in Edit History and Audit Logs.
              </span>
            </label>

            {/* Step 2 Footer */}
            <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setStep('EDIT')}
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold text-xs disabled:opacity-50"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Edit</span>
              </button>
              <button
                id="confirm-save-price-change-btn"
                type="button"
                onClick={handleConfirmAndSave}
                disabled={saving || !confirmChecked}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0D2149] hover:bg-[#153168] disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs transition-colors"
              >
                {saving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Saving Price Changes...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Confirm &amp; Save Price Changes</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
