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
import type {
  BillCorrectionRecord,
  DiscountType,
  GstSupplyType,
  Purchase,
  PurchaseItemRow,
  RoundOffMode,
} from '../../types';
import { applyBillCorrectionApi } from '../../services/procurementService';
import {
  computePurchaseDocumentFromInputs,
  computePurchaseLineTaxDiscount,
  normalizeSupplyType,
  resolveLegacySafeLineTaxDiscount,
  roundCurrency,
  sanitizeHsnSac,
  validatePurchaseLineTaxDiscountInput,
} from '../../utils/purchaseTaxDiscount';
import {
  ItemTaxDiscountControls,
  PurchaseTotalsSummaryCard,
  SupplyTypeSelector,
} from '../purchaseOrders/ItemTaxDiscountEditor';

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
  previousDiscountEnabled: boolean;
  previousDiscountType: DiscountType;
  previousDiscountValue: number;
  previousGstEnabled: boolean;
  previousGstPercent: number;
  previousHsnSac: string;
  correctedQty: number;
  correctedRate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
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
  // Baseline is either the latest prior correction's corrected items/metadata or the original bill
  const latestCorrection = useMemo(() => {
    if (priorCorrections.length === 0) return null;
    const sorted = [...priorCorrections].sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
    return sorted[sorted.length - 1] || null;
  }, [priorCorrections]);

  const baselineSupplyType: GstSupplyType = useMemo(
    () => normalizeSupplyType(latestCorrection?.supplyType ?? bill.supplyType),
    [bill.supplyType, latestCorrection?.supplyType]
  );

  const baselineRoundOff: number = useMemo(() => {
    if (
      latestCorrection?.correctedRoundOff !== undefined &&
      Number.isFinite(Number(latestCorrection.correctedRoundOff))
    ) {
      return roundCurrency(Number(latestCorrection.correctedRoundOff));
    }
    return roundCurrency(Number(bill.roundOff) || 0);
  }, [bill.roundOff, latestCorrection?.correctedRoundOff]);

  const baselineItems: PurchaseItemRow[] = useMemo(() => {
    if (latestCorrection && Array.isArray(latestCorrection.correctedItems) && latestCorrection.correctedItems.length > 0) {
      return latestCorrection.correctedItems;
    }
    return Array.isArray(bill.items) ? bill.items : [];
  }, [bill.items, latestCorrection]);

  const [supplyType, setSupplyType] = useState<GstSupplyType>(baselineSupplyType);
  const [roundOffMode, setRoundOffMode] = useState<RoundOffMode>(() =>
    Math.abs(baselineRoundOff) > 0 ? 'MANUAL' : 'AUTO'
  );
  const [manualRoundOff, setManualRoundOff] = useState<number>(baselineRoundOff);

  const [rows, setRows] = useState<EditableCorrectionRow[]>(() =>
    baselineItems.map((it) => {
      const resolved = resolveLegacySafeLineTaxDiscount(it, baselineSupplyType);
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
        previousQty: resolved.quantity,
        previousRate: resolved.rate,
        previousDiscountEnabled: resolved.discountEnabled,
        previousDiscountType: resolved.discountType,
        previousDiscountValue: resolved.discountValue,
        previousGstEnabled: resolved.gstEnabled,
        previousGstPercent: resolved.gstPercent,
        previousHsnSac: resolved.hsnSac,
        correctedQty: resolved.quantity,
        correctedRate: resolved.rate,
        discountEnabled: resolved.discountEnabled,
        discountType: resolved.discountType,
        discountValue: resolved.discountValue,
        gstEnabled: resolved.gstEnabled,
        gstPercent: resolved.gstPercent,
        hsnSac: resolved.hsnSac,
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
    const prevDoc = computePurchaseDocumentFromInputs(
      rows.map((r) => ({
        quantity: r.previousQty,
        rate: r.previousRate,
        discountEnabled: r.previousDiscountEnabled,
        discountType: r.previousDiscountType,
        discountValue: r.previousDiscountValue,
        gstEnabled: r.previousGstEnabled,
        gstPercent: r.previousGstPercent,
        hsnSac: r.previousHsnSac,
      })),
      {
        supplyType: baselineSupplyType,
        roundOffMode: Math.abs(baselineRoundOff) > 0 ? 'MANUAL' : 'NONE',
        manualRoundOff: baselineRoundOff,
      }
    );

    const nextDoc = computePurchaseDocumentFromInputs(
      rows.map((r) => ({
        quantity: r.correctedQty,
        rate: r.correctedRate,
        discountEnabled: r.discountEnabled,
        discountType: r.discountType,
        discountValue: r.discountValue,
        gstEnabled: r.gstEnabled,
        gstPercent: r.gstPercent,
        hsnSac: r.hsnSac,
      })),
      {
        supplyType,
        roundOffMode,
        manualRoundOff,
      }
    );

    let changedRowsCount = 0;
    const stockImpactItems: Array<{
      itemName: string;
      unit: string;
      qtyDelta: number;
      unitCostDelta: number;
    }> = [];

    rows.forEach((r, idx) => {
      const prevLine = prevDoc.lines[idx];
      const nextLine = nextDoc.lines[idx];
      const qtyDelta = roundCurrency(r.correctedQty - r.previousQty);
      const unitCostDelta = roundCurrency(nextLine.effectiveUnitCost - prevLine.effectiveUnitCost);

      const lineModified =
        qtyDelta !== 0 ||
        roundCurrency(r.correctedRate - r.previousRate) !== 0 ||
        r.discountEnabled !== r.previousDiscountEnabled ||
        r.discountType !== r.previousDiscountType ||
        roundCurrency(r.discountValue - r.previousDiscountValue) !== 0 ||
        r.gstEnabled !== r.previousGstEnabled ||
        roundCurrency(r.gstPercent - r.previousGstPercent) !== 0 ||
        sanitizeHsnSac(r.hsnSac) !== sanitizeHsnSac(r.previousHsnSac) ||
        roundCurrency(nextLine.finalAmount - prevLine.finalAmount) !== 0;

      if (lineModified) {
        changedRowsCount += 1;
        if (r.stockTreatment === 'ADD_TO_INVENTORY' && !r.isCustomItem && (qtyDelta !== 0 || unitCostDelta !== 0)) {
          stockImpactItems.push({
            itemName: r.itemName,
            unit: r.unit,
            qtyDelta,
            unitCostDelta,
          });
        }
      }
    });

    const supplyChanged = supplyType !== baselineSupplyType;
    const roundOffChanged = roundCurrency(nextDoc.totals.roundOff - prevDoc.totals.roundOff) !== 0;
    const hasChanges = changedRowsCount > 0 || supplyChanged || roundOffChanged;

    const previousTotal = prevDoc.totals.finalTotal;
    const correctedTotal = nextDoc.totals.finalTotal;
    const differenceAmount = roundCurrency(correctedTotal - previousTotal);

    return {
      prevDoc,
      nextDoc,
      previousTotal,
      correctedTotal,
      differenceAmount,
      changedRowsCount,
      hasChanges,
      stockImpactItems,
    };
  }, [rows, supplyType, roundOffMode, manualRoundOff, baselineSupplyType, baselineRoundOff]);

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

  const updateRowTaxDiscount = (
    index: number,
    patch: Partial<{
      discountEnabled: boolean;
      discountType: DiscountType;
      discountValue: number;
      gstEnabled: boolean;
      gstPercent: number;
      hsnSac: string;
    }>
  ) => {
    setErrorMsg(null);
    setRows((prev) =>
      prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row))
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!summary.hasChanges) {
      setErrorMsg('Modify at least one item quantity, rate, discount, GST, HSN/SAC, or round-off to create a bill correction.');
      return;
    }

    for (const r of rows) {
      const validation = validatePurchaseLineTaxDiscountInput({
        quantity: r.correctedQty,
        rate: r.correctedRate,
        discountEnabled: r.discountEnabled,
        discountType: r.discountType,
        discountValue: r.discountValue,
        gstEnabled: r.gstEnabled,
        gstPercent: r.gstPercent,
        hsnSac: r.hsnSac,
      });
      if (!validation.valid) {
        setErrorMsg(validation.errors[0] || `${r.itemName}: Invalid quantity, rate, discount, or GST.`);
        return;
      }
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
        supplyType,
        roundOffMode,
        manualRoundOff,
        correctedItems: rows.map((r) => ({
          itemId: r.itemId,
          itemName: r.itemName,
          unit: r.unit,
          quantity: r.correctedQty,
          rate: r.correctedRate,
          stockTreatment: r.stockTreatment,
          isCustomItem: r.isCustomItem,
          discountEnabled: r.discountEnabled,
          discountType: r.discountType,
          discountValue: r.discountValue,
          gstEnabled: r.gstEnabled,
          gstPercent: r.gstPercent,
          hsnSac: sanitizeHsnSac(r.hsnSac),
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
      <div className="bg-white w-full sm:max-w-5xl max-h-[94vh] sm:max-h-[90vh] rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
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
                  <span className="font-mono font-semibold">BILL_CORRECTION_ADJUSTMENT</span> stock transactions if stock quantities or effective landed unit costs changed, and updates vendor due balances automatically.
                </p>
              </div>
            </div>

            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* GST Supply Type Selector */}
            <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl bg-stone-50 border border-stone-200">
              <span className="text-xs font-bold text-stone-700">GST Tax Regime for Corrected Bill</span>
              <SupplyTypeSelector value={supplyType} onChange={setSupplyType} compact />
            </div>

            {/* Side-by-side Original vs Proposed Corrected Values */}
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-700">
                <span>Original Values vs Proposed Corrected Values (Qty, Rate, Discount, GST, HSN)</span>
                <span className="text-[11px] font-semibold text-slate-500">
                  {summary.changedRowsCount} item{summary.changedRowsCount === 1 ? '' : 's'} modified
                </span>
              </div>
              <div className="divide-y divide-slate-200">
                {rows.map((row, idx) => {
                  const prevLine = summary.prevDoc.lines[idx];
                  const nextLine = computePurchaseLineTaxDiscount({
                    quantity: row.correctedQty,
                    rate: row.correctedRate,
                    discountEnabled: row.discountEnabled,
                    discountType: row.discountType,
                    discountValue: row.discountValue,
                    gstEnabled: row.gstEnabled,
                    gstPercent: row.gstPercent,
                    hsnSac: row.hsnSac,
                    supplyType,
                  });
                  const amtDelta = roundCurrency(nextLine.finalAmount - prevLine.finalAmount);
                  const qtyDelta = roundCurrency(row.correctedQty - row.previousQty);
                  const isModified =
                    qtyDelta !== 0 ||
                    roundCurrency(row.correctedRate - row.previousRate) !== 0 ||
                    amtDelta !== 0 ||
                    row.gstEnabled !== row.previousGstEnabled ||
                    row.gstPercent !== row.previousGstPercent ||
                    row.discountEnabled !== row.previousDiscountEnabled ||
                    sanitizeHsnSac(row.hsnSac) !== sanitizeHsnSac(row.previousHsnSac);

                  return (
                    <div
                      key={`${row.itemId}_${idx}`}
                      className={`p-3.5 space-y-2.5 ${isModified ? 'bg-amber-50/45' : 'bg-white'}`}
                    >
                      <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
                        <div className="md:col-span-4">
                          <div className="font-bold text-slate-900 text-xs">{row.itemName}</div>
                          <div className="text-[10px] text-slate-500">
                            Unit: {row.unit} •{' '}
                            {row.stockTreatment === 'BILL_RECORD_ONLY' ? 'Bill Only' : 'Stock Tracked'}
                            {prevLine.hsnSac ? ` • Prev HSN: ${prevLine.hsnSac}` : ''}
                          </div>
                          <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                            Current: {row.previousQty} × {currencySymbol}{row.previousRate.toFixed(2)}
                            {prevLine.discountAmount > 0 ? ` - ${currencySymbol}${prevLine.discountAmount.toFixed(2)}` : ''}
                            {prevLine.gstAmount > 0 ? ` + ${prevLine.gstPercent}% GST` : ''}
                            {' = '}
                            <strong className="text-slate-700">
                              {currencySymbol}{prevLine.finalAmount.toFixed(2)}
                            </strong>
                          </div>
                        </div>

                        <div className="md:col-span-3">
                          <label className="block text-[10px] font-bold uppercase text-slate-500 mb-0.5">
                            Corrected Qty ({row.unit})
                          </label>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={row.correctedQty}
                              onChange={(e) => updateRowField(idx, 'correctedQty', e.target.value)}
                              className="w-24 px-2 py-1.5 text-right text-xs font-mono font-bold border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-amber-500 focus:border-amber-500"
                            />
                            {qtyDelta !== 0 && (
                              <span
                                className={`text-[10px] font-bold ${
                                  qtyDelta > 0 ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {qtyDelta > 0 ? `+${qtyDelta}` : qtyDelta}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="md:col-span-3">
                          <label className="block text-[10px] font-bold uppercase text-slate-500 mb-0.5">
                            Corrected Rate ({currencySymbol})
                          </label>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={row.correctedRate}
                            onChange={(e) => updateRowField(idx, 'correctedRate', e.target.value)}
                            className="w-28 px-2 py-1.5 text-right text-xs font-mono font-bold border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-amber-500 focus:border-amber-500"
                          />
                        </div>

                        <div className="md:col-span-2 text-right font-mono">
                          <span className="block text-[10px] uppercase font-bold text-slate-500">
                            New Final
                          </span>
                          <span className="block text-sm font-bold text-slate-900">
                            {currencySymbol}
                            {nextLine.finalAmount.toFixed(2)}
                          </span>
                          {amtDelta !== 0 && (
                            <span
                              className={`text-[10px] font-bold ${
                                amtDelta > 0 ? 'text-amber-700' : 'text-emerald-700'
                              }`}
                            >
                              {amtDelta > 0 ? '+' : ''}
                              {currencySymbol}
                              {amtDelta.toFixed(2)}
                            </span>
                          )}
                        </div>
                      </div>

                      <ItemTaxDiscountControls
                        quantity={row.correctedQty}
                        rate={row.correctedRate}
                        discountEnabled={row.discountEnabled}
                        discountType={row.discountType}
                        discountValue={row.discountValue}
                        gstEnabled={row.gstEnabled}
                        gstPercent={row.gstPercent}
                        hsnSac={row.hsnSac}
                        supplyType={supplyType}
                        currencySymbol={currencySymbol}
                        compact
                        onChange={(patch) => updateRowTaxDiscount(idx, patch)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Financial Summary & Stock Impact Preview */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <PurchaseTotalsSummaryCard
                title="Proposed Corrected Invoice Totals"
                finalTotalLabel="Proposed Corrected Total"
                totals={summary.nextDoc.totals}
                supplyType={supplyType}
                currencySymbol={currencySymbol}
                roundOffMode={roundOffMode}
                manualRoundOff={manualRoundOff}
                onRoundOffModeChange={setRoundOffMode}
                onManualRoundOffChange={setManualRoundOff}
                extraTopRows={[
                  {
                    label: 'Previous Effective Total',
                    value: `${currencySymbol}${summary.previousTotal.toFixed(2)}`,
                  },
                  {
                    label: 'Net Adjustment (Vendor Due)',
                    value: `${summary.differenceAmount >= 0 ? '+' : ''}${currencySymbol}${summary.differenceAmount.toFixed(2)}`,
                    toneClass:
                      summary.differenceAmount > 0
                        ? 'text-amber-700 font-bold'
                        : summary.differenceAmount < 0
                        ? 'text-emerald-700 font-bold'
                        : 'text-stone-600',
                  },
                ]}
              />

              <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-200 space-y-2 text-xs">
                <p className="font-bold text-indigo-900 uppercase text-[10px] tracking-wider">
                  Inventory Stock &amp; Valuation Impact Preview
                </p>
                {summary.stockImpactItems.length === 0 ? (
                  <p className="text-slate-600">
                    No inventory stock adjustments triggered yet. Modify a stock-tracked item quantity, rate, discount, or GST to preview landed cost &amp; stock impact.
                  </p>
                ) : (
                  <ul className="space-y-1.5 text-indigo-950">
                    {summary.stockImpactItems.map((imp, i) => (
                      <li
                        key={i}
                        className="flex items-center justify-between gap-2 bg-white/80 px-2.5 py-1.5 rounded-lg border border-indigo-100"
                      >
                        <span className="font-semibold truncate">{imp.itemName}</span>
                        <span className="font-mono font-bold shrink-0 text-[11px]">
                          {imp.qtyDelta !== 0
                            ? `${imp.qtyDelta > 0 ? '+' : ''}${imp.qtyDelta} ${imp.unit}`
                            : 'Landed cost update'}
                          {imp.unitCostDelta !== 0 && (
                            <span className="ml-1.5 text-indigo-700">
                              ({imp.unitCostDelta > 0 ? '+' : ''}
                              {currencySymbol}
                              {imp.unitCostDelta.toFixed(2)}/{imp.unit})
                            </span>
                          )}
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
                placeholder="Explain why this post-receiving correction is required (e.g., Supplier issued revised GST/discount credit note or corrected invoice weight)"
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
                  !summary.hasChanges ||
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
