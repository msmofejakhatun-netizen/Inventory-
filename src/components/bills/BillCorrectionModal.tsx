import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Lock,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { BillCorrectionRecord, Purchase, PurchaseItemRow } from '../../types';
import { applyBillCorrectionApi } from '../../services/procurementService';

interface BillCorrectionModalProps {
  restaurantId: string;
  bill: Purchase;
  priorCorrections: BillCorrectionRecord[];
  currencySymbol: string;
  actorRoleLabel: 'OWNER' | 'SUPER_ADMIN';
  onClose: () => void;
  onSuccess: (record: BillCorrectionRecord) => void;
}

interface EditableCorrectionRow {
  itemId: string;
  itemName: string;
  unit: string;
  stockTreatment: 'ADD_TO_INVENTORY' | 'BILL_RECORD_ONLY';
  isCustomItem: boolean;
  previousQty: number;
  previousRate: number;
  correctedQty: number;
  correctedRate: number;
}

export const BillCorrectionModal: React.FC<BillCorrectionModalProps> = ({
  restaurantId,
  bill,
  priorCorrections,
  currencySymbol,
  actorRoleLabel,
  onClose,
  onSuccess,
}) => {
  // Baseline is either the latest prior correction's corrected items or the original bill items
  const baselineItems: PurchaseItemRow[] = useMemo(() => {
    if (priorCorrections.length > 0) {
      const sorted = [...priorCorrections].sort((a, b) =>
        String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      );
      const latest = sorted[sorted.length - 1];
      if (Array.isArray(latest.correctedItems) && latest.correctedItems.length > 0) {
        return latest.correctedItems;
      }
    }
    return Array.isArray(bill.items) ? bill.items : [];
  }, [bill.items, priorCorrections]);

  const [rows, setRows] = useState<EditableCorrectionRow[]>(() =>
    baselineItems.map((it) => {
      const qty = Number(it.quantity) || 0;
      const rate = Number(it.purchaseRate ?? it.rate ?? 0) || 0;
      const isCustom = Boolean(it.isCustomItem);
      const treatment =
        it.stockTreatment === 'BILL_RECORD_ONLY' || isCustom
          ? 'BILL_RECORD_ONLY'
          : 'ADD_TO_INVENTORY';
      return {
        itemId: it.itemId,
        itemName: it.itemName,
        unit: it.unit || 'Unit',
        stockTreatment: treatment,
        isCustomItem: isCustom,
        previousQty: qty,
        previousRate: rate,
        correctedQty: qty,
        correctedRate: rate,
      };
    })
  );

  const [reason, setReason] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Stable idempotency key per modal session prevents duplicate submissions & duplicate stock adjustments
  const idempotencyKeyRef = useRef<string>(
    `bcorr_${bill.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );

  const summary = useMemo(() => {
    let previousTotal = 0;
    let correctedTotal = 0;
    let changedRowsCount = 0;
    const stockImpactItems: Array<{ itemName: string; unit: string; qtyDelta: number; rateDelta: number }> = [];

    for (const r of rows) {
      const prevAmt = Number((r.previousQty * r.previousRate).toFixed(2));
      const nextAmt = Number((r.correctedQty * r.correctedRate).toFixed(2));
      previousTotal += prevAmt;
      correctedTotal += nextAmt;

      const qtyDelta = Number((r.correctedQty - r.previousQty).toFixed(2));
      const rateDelta = Number((r.correctedRate - r.previousRate).toFixed(2));
      if (qtyDelta !== 0 || rateDelta !== 0) {
        changedRowsCount += 1;
        if (r.stockTreatment === 'ADD_TO_INVENTORY' && !r.isCustomItem) {
          stockImpactItems.push({
            itemName: r.itemName,
            unit: r.unit,
            qtyDelta,
            rateDelta,
          });
        }
      }
    }

    previousTotal = Number(previousTotal.toFixed(2));
    correctedTotal = Number(correctedTotal.toFixed(2));
    const differenceAmount = Number((correctedTotal - previousTotal).toFixed(2));

    return {
      previousTotal,
      correctedTotal,
      differenceAmount,
      changedRowsCount,
      stockImpactItems,
    };
  }, [rows]);

  const updateRowField = (index: number, field: 'correctedQty' | 'correctedRate', rawVal: string) => {
    const num = parseFloat(rawVal);
    setErrorMsg(null);
    setRows((prev) =>
      prev.map((row, idx) =>
        idx === index
          ? {
              ...row,
              [field]: Number.isFinite(num) && num >= 0 ? num : 0,
            }
          : row
      )
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (summary.changedRowsCount === 0) {
      setErrorMsg('Modify at least one item quantity or rate to create a bill correction.');
      return;
    }

    const trimmedReason = reason.trim();
    if (trimmedReason.length < 5) {
      setErrorMsg('Please enter a clear correction reason (minimum 5 characters).');
      return;
    }

    if (!confirmChecked) {
      setErrorMsg('Please check the explicit confirmation box before applying this correction.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await applyBillCorrectionApi({
        restaurantId,
        billId: bill.id,
        correctionReason: trimmedReason,
        confirmCorrection: true,
        idempotencyKey: idempotencyKeyRef.current,
        correctedItems: rows.map((r) => ({
          itemId: r.itemId,
          itemName: r.itemName,
          unit: r.unit,
          quantity: r.correctedQty,
          rate: r.correctedRate,
          stockTreatment: r.stockTreatment,
          isCustomItem: r.isCustomItem,
        })),
      });
      onSuccess(res.correction);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to apply bill correction.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/65 backdrop-blur-xs p-0 sm:p-4">
      <div className="bg-white w-full sm:max-w-4xl max-h-[94vh] sm:max-h-[90vh] rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-200 bg-amber-50/70 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300">
                <ShieldAlert className="w-3.5 h-3.5" />
                Authorized Bill Correction ({actorRoleLabel === 'SUPER_ADMIN' ? 'STOQO Super Admin' : 'Restaurant Owner'})
              </span>
              <span className="text-xs font-mono font-bold text-slate-700">
                Bill #{bill.billNumber}
              </span>
              {bill.poNumber && (
                <span className="text-xs font-mono text-slate-500">• PO {bill.poNumber}</span>
              )}
            </div>
            <h3 className="text-base sm:text-lg font-bold text-slate-900 mt-1">
              Record Audited Post-Receiving Adjustment
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Vendor: <strong>{bill.vendorName}</strong> • Original bill data remains permanently locked &amp; preserved.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-2 rounded-lg text-slate-500 hover:bg-amber-100 hover:text-slate-900"
            aria-label="Close correction modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto flex flex-col">
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            {/* Immutability Notice */}
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-2.5 text-xs text-slate-700">
              <Lock className="w-4 h-4 text-slate-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-slate-900">
                  Audit-Safe Correction — Original Received Bill Is Never Overwritten
                </p>
                <p className="mt-0.5">
                  Submitting this form creates a separate immutable correction record, records separate{' '}
                  <span className="font-mono font-semibold">BILL_CORRECTION_ADJUSTMENT</span> stock transactions if stock quantities/rates changed, and updates vendor due balances automatically.
                </p>
              </div>
            </div>

            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* Side-by-side Original vs Proposed Corrected Values Table */}
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-700">
                <span>Original Values vs Proposed Corrected Values</span>
                <span className="text-[11px] font-semibold text-slate-500">
                  {summary.changedRowsCount} item{summary.changedRowsCount === 1 ? '' : 's'} modified
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50/70 border-b border-slate-200 text-[10px] uppercase font-bold text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3">Item</th>
                      <th className="py-2.5 px-3 text-right">Current Qty</th>
                      <th className="py-2.5 px-3 text-right">Corrected Qty</th>
                      <th className="py-2.5 px-3 text-right">Current Rate</th>
                      <th className="py-2.5 px-3 text-right">Corrected Rate ({currencySymbol})</th>
                      <th className="py-2.5 px-3 text-right">Amount Delta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((row, idx) => {
                      const prevAmt = Number((row.previousQty * row.previousRate).toFixed(2));
                      const nextAmt = Number((row.correctedQty * row.correctedRate).toFixed(2));
                      const amtDelta = Number((nextAmt - prevAmt).toFixed(2));
                      const qtyDelta = Number((row.correctedQty - row.previousQty).toFixed(2));
                      const isModified = qtyDelta !== 0 || row.correctedRate !== row.previousRate;

                      return (
                        <tr
                          key={`${row.itemId}_${idx}`}
                          className={isModified ? 'bg-amber-50/50' : 'hover:bg-slate-50/50'}
                        >
                          <td className="py-2.5 px-3">
                            <div className="font-bold text-slate-900">{row.itemName}</div>
                            <div className="text-[10px] text-slate-500">
                              Unit: {row.unit} •{' '}
                              {row.stockTreatment === 'BILL_RECORD_ONLY' ? 'Bill Only' : 'Stock Tracked'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-slate-600">
                            {row.previousQty} {row.unit}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={row.correctedQty}
                              onChange={(e) => updateRowField(idx, 'correctedQty', e.target.value)}
                              className="w-24 px-2 py-1.5 text-right font-mono font-bold border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-amber-500 focus:border-amber-500"
                            />
                            {qtyDelta !== 0 && (
                              <span
                                className={`block text-[10px] font-bold mt-0.5 ${
                                  qtyDelta > 0 ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {qtyDelta > 0 ? `+${qtyDelta}` : qtyDelta} {row.unit}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-slate-600">
                            {currencySymbol}
                            {row.previousRate.toFixed(2)}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={row.correctedRate}
                              onChange={(e) => updateRowField(idx, 'correctedRate', e.target.value)}
                              className="w-24 px-2 py-1.5 text-right font-mono font-bold border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-amber-500 focus:border-amber-500"
                            />
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                            <span className="block text-slate-900">
                              {currencySymbol}
                              {nextAmt.toFixed(2)}
                            </span>
                            {amtDelta !== 0 && (
                              <span
                                className={`text-[10px] ${
                                  amtDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                                }`}
                              >
                                {amtDelta > 0 ? '+' : ''}
                                {currencySymbol}
                                {amtDelta.toFixed(2)}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Financial & Stock Impact Preview */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-xs">
                <p className="font-bold text-slate-800 uppercase text-[10px] tracking-wider">
                  Financial &amp; Vendor Balance Impact
                </p>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Previous Effective Total:</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {currencySymbol}
                    {summary.previousTotal.toFixed(2)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Proposed Corrected Total:</span>
                  <span className="font-mono font-bold text-slate-900">
                    {currencySymbol}
                    {summary.correctedTotal.toFixed(2)}
                  </span>
                </div>
                <div className="flex items-center justify-between pt-1 border-t border-slate-200 font-bold">
                  <span className="text-slate-800">Net Adjustment (Vendor Due):</span>
                  <span
                    className={`font-mono ${
                      summary.differenceAmount > 0
                        ? 'text-amber-700'
                        : summary.differenceAmount < 0
                        ? 'text-emerald-700'
                        : 'text-slate-600'
                    }`}
                  >
                    {summary.differenceAmount >= 0 ? '+' : ''}
                    {currencySymbol}
                    {summary.differenceAmount.toFixed(2)}
                  </span>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-200 space-y-1.5 text-xs">
                <p className="font-bold text-indigo-900 uppercase text-[10px] tracking-wider">
                  Inventory Stock Adjustment Preview
                </p>
                {summary.stockImpactItems.length === 0 ? (
                  <p className="text-slate-600">
                    No inventory stock adjustments triggered yet. Modify a stock-tracked item quantity or rate to preview impact.
                  </p>
                ) : (
                  <ul className="space-y-1 text-indigo-950">
                    {summary.stockImpactItems.map((imp, i) => (
                      <li key={i} className="flex items-center justify-between gap-2">
                        <span className="font-semibold truncate">{imp.itemName}</span>
                        <span className="font-mono font-bold shrink-0">
                          {imp.qtyDelta !== 0
                            ? `${imp.qtyDelta > 0 ? '+' : ''}${imp.qtyDelta} ${imp.unit}`
                            : 'Valuation update'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Mandatory Reason */}
            <div>
              <label className="block text-xs font-bold text-slate-800 mb-1">
                Mandatory Correction Reason *
              </label>
              <textarea
                rows={2}
                required
                minLength={5}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Explain why this post-receiving correction is required (e.g., Vendor revised invoice weight from 10 kg to 8 kg after weighbridge recheck)"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-amber-500 focus:border-amber-500"
              />
            </div>

            {/* Explicit Confirmation Checkbox */}
            <label className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={confirmChecked}
                onChange={(e) => setConfirmChecked(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
              />
              <span className="text-xs font-semibold text-amber-950">
                I have compared the original values against the proposed corrected values above and confirm recording this permanent audited correction for Bill #{bill.billNumber}.
              </span>
            </label>
          </div>

          {/* Sticky Footer */}
          <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-600 flex items-center gap-1.5 font-mono">
              <span>
                {currencySymbol}
                {summary.previousTotal.toFixed(2)}
              </span>
              <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
              <span className="font-bold text-slate-900">
                {currencySymbol}
                {summary.correctedTotal.toFixed(2)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  submitting ||
                  summary.changedRowsCount === 0 ||
                  reason.trim().length < 5 ||
                  !confirmChecked
                }
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Applying Correction...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    Confirm &amp; Apply Correction
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
