import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  FileText,
  Loader2,
  Lock,
  Package,
  Pencil,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  BillCorrectionHeaderChange,
  BillCorrectionRecord,
  DiscountType,
  GstSupplyType,
  Item,
  Purchase,
  PurchaseItemRow,
  RoundOffMode,
  Vendor,
} from '../../types';
import { applyBillCorrectionApi } from '../../services/procurementService';
import {
  calculateWeightedAverageCost,
  getAuthoritativeAvailableStock,
  getAuthoritativeAverageRate,
} from '../../services/calculations';
import { COMMON_INWARD_UNITS, normalizeBillDateKey } from '../../utils/billRecords';
import { findDuplicatePurchaseBill } from '../../utils/invoiceScannerUtils';
import {
  computeDocumentTotalsWithOverallDiscount,
  normalizeSupplyType,
  resolveLegacySafeLineTaxDiscount,
  roundCurrency,
  roundQuantity,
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
  vendors?: Vendor[];
  purchases?: Purchase[];
  items?: Item[];
  timeZone?: string;
  currencySymbol: string;
  actorRoleLabel: 'OWNER' | 'MANAGER' | 'SUPER_ADMIN';
  onClose: () => void;
  onSuccess: (record: BillCorrectionRecord) => void;
}

interface EditableCorrectionRow {
  itemId: string;
  previousItemName: string;
  previousUnit: string;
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

type PaymentStatusOption = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

const PAYMENT_MODES = ['', 'Cash', 'Bank Transfer', 'UPI', 'Card', 'Credit', 'Cheque'];

export const BillCorrectionModal: React.FC<BillCorrectionModalProps> = ({
  restaurantId,
  bill,
  priorCorrections,
  vendors = [],
  purchases = [],
  items = [],
  timeZone,
  currencySymbol,
  actorRoleLabel,
  onClose,
  onSuccess,
}) => {
  const [step, setStep] = useState<'EDIT' | 'PREVIEW'>('EDIT');

  // Baseline is latest correction's state or the current bill document
  const latestCorrection = useMemo(() => {
    if (priorCorrections.length === 0) return null;
    const sorted = [...priorCorrections].sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
    return sorted[sorted.length - 1] || null;
  }, [priorCorrections]);

  const baselineItems: PurchaseItemRow[] = useMemo(() => {
    if (
      latestCorrection &&
      Array.isArray(latestCorrection.correctedItems) &&
      latestCorrection.correctedItems.length > 0
    ) {
      return latestCorrection.correctedItems.filter(
        (it): it is PurchaseItemRow => Boolean(it) && typeof it === 'object'
      );
    }
    return Array.isArray(bill.items)
      ? bill.items.filter((it): it is PurchaseItemRow => Boolean(it) && typeof it === 'object')
      : [];
  }, [bill.items, latestCorrection]);

  const baselineSupplyType: GstSupplyType = useMemo(
    () => normalizeSupplyType(latestCorrection?.supplyType ?? bill.supplyType),
    [bill.supplyType, latestCorrection?.supplyType]
  );

  const baselineOverallDiscount: number = useMemo(() => {
    const raw = roundCurrency(
      Math.max(0, Number(latestCorrection?.correctedOverallDiscount ?? bill.overallDiscountAmount ?? 0) || 0)
    );
    if (raw <= 0) return 0;
    const hasExplicitShares = baselineItems.some((it) => it.overallDiscountShare !== undefined);
    const lineDiscSum = roundCurrency(
      baselineItems.reduce(
        (sum, it) => sum + resolveLegacySafeLineTaxDiscount(it, baselineSupplyType).discountAmount,
        0
      )
    );
    // Avoid double-discounting legacy AI-scanned bills where overall discount was already distributed into item discounts
    if (!latestCorrection && !hasExplicitShares && lineDiscSum >= raw - 0.05) {
      return 0;
    }
    return raw;
  }, [baselineItems, baselineSupplyType, bill.overallDiscountAmount, latestCorrection]);

  const baselineRoundOff: number = useMemo(() => {
    if (
      latestCorrection?.correctedRoundOff !== undefined &&
      Number.isFinite(Number(latestCorrection.correctedRoundOff))
    ) {
      return roundCurrency(Number(latestCorrection.correctedRoundOff));
    }
    return roundCurrency(Number(bill.roundOff) || 0);
  }, [bill.roundOff, latestCorrection?.correctedRoundOff]);

  const baselineRoundOffMode: RoundOffMode = useMemo(() => {
    if (bill.roundOffMode === 'AUTO' || bill.roundOffMode === 'MANUAL' || bill.roundOffMode === 'NONE') {
      return bill.roundOffMode;
    }
    return Math.abs(baselineRoundOff) > 0 ? 'MANUAL' : 'NONE';
  }, [baselineRoundOff, bill.roundOffMode]);

  const baselineVendorId = String(latestCorrection?.correctedVendorId ?? bill.vendorId ?? '').trim();
  const baselineVendorName = String(latestCorrection?.correctedVendorName ?? bill.vendorName ?? '').trim();
  const baselineBillNumber = String(latestCorrection?.correctedBillNumber ?? bill.billNumber ?? '').trim();
  const baselineBillDate = useMemo(
    () =>
      String(latestCorrection?.correctedBillDate || '').trim() ||
      normalizeBillDateKey(bill, timeZone),
    [bill, latestCorrection?.correctedBillDate, timeZone]
  );

  const baselineTotalAmount = roundCurrency(
    latestCorrection
      ? Number(latestCorrection.correctedAmount)
      : Number(bill.correctedTotalAmount ?? bill.netAmount ?? bill.totalAmount ?? 0)
  );
  const baselinePaidAmount = roundCurrency(
    Math.max(
      0,
      latestCorrection?.correctedPaidAmount !== undefined
        ? Number(latestCorrection.correctedPaidAmount) || 0
        : bill.paidAmount !== undefined
        ? Number(bill.paidAmount) || 0
        : String(bill.paymentStatus || '').toUpperCase() === 'PAID'
        ? baselineTotalAmount
        : 0
    )
  );
  const baselinePaymentStatus: PaymentStatusOption =
    Math.max(0, baselineTotalAmount - baselinePaidAmount) <= 0.01 && baselineTotalAmount > 0
      ? 'PAID'
      : baselinePaidAmount > 0
      ? 'PARTIALLY_PAID'
      : 'UNPAID';
  const baselinePaymentMode = String(latestCorrection?.correctedPaymentMode ?? bill.paymentMode ?? '').trim();
  const baselinePaymentReference = String(
    latestCorrection?.correctedPaymentReference ?? bill.paymentReference ?? ''
  ).trim();
  const baselineNotes = String(latestCorrection?.correctedNotes ?? bill.notes ?? '').trim();

  // Editable Header, Tax, Payment & Notes State
  const [vendorId, setVendorId] = useState(baselineVendorId);
  const [vendorName, setVendorName] = useState(baselineVendorName);
  const [billNumber, setBillNumber] = useState(baselineBillNumber);
  const [billDate, setBillDate] = useState(baselineBillDate);
  const [supplyType, setSupplyType] = useState<GstSupplyType>(baselineSupplyType);
  const [overallDiscountAmount, setOverallDiscountAmount] = useState<number>(baselineOverallDiscount);
  const [roundOffMode, setRoundOffMode] = useState<RoundOffMode>(baselineRoundOffMode);
  const [manualRoundOff, setManualRoundOff] = useState<number>(baselineRoundOff);
  const [paymentStatus, setPaymentStatus] = useState<PaymentStatusOption>(baselinePaymentStatus);
  const [paidAmount, setPaidAmount] = useState<number>(baselinePaidAmount);
  const [paymentMode, setPaymentMode] = useState(baselinePaymentMode);
  const [paymentReference, setPaymentReference] = useState(baselinePaymentReference);
  const [notes, setNotes] = useState(baselineNotes);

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
        previousItemName: String(it.itemName || '').trim(),
        previousUnit: String(it.unit || 'Unit').trim(),
        itemName: String(it.itemName || '').trim(),
        unit: String(it.unit || 'Unit').trim(),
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

  const idempotencyKeyRef = useRef<string>(
    `bcorr_${bill.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );

  const itemsById = useMemo(() => {
    const map = new Map<string, Item>();
    items.forEach((it) => {
      if (it?.id) map.set(it.id, it);
    });
    return map;
  }, [items]);

  const sortedVendors = useMemo(
    () =>
      [...vendors].sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || ''))
      ),
    [vendors]
  );

  // Real-time duplicate invoice detection (excludes current bill)
  const duplicateCheck = useMemo(() => {
    if (!billNumber.trim()) {
      return { isDuplicate: false, matchingBill: null, matchType: null, reason: '' };
    }
    return findDuplicatePurchaseBill({
      billNumber: billNumber.trim(),
      vendorId,
      vendorName: vendorName.trim(),
      purchases,
      excludePurchaseId: bill.id,
    });
  }, [bill.id, billNumber, purchases, vendorId, vendorName]);

  const fmt = (val: number) =>
    `${currencySymbol}${roundCurrency(val).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const summary = useMemo(() => {
    const prevDoc = computeDocumentTotalsWithOverallDiscount(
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
        roundOffMode: baselineRoundOffMode,
        manualRoundOff: baselineRoundOff,
        overallDiscountAmount: baselineOverallDiscount,
      }
    );

    const nextDoc = computeDocumentTotalsWithOverallDiscount(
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
        overallDiscountAmount,
      }
    );

    const previousTotal = prevDoc.totals.finalTotal;
    const correctedTotal = nextDoc.totals.finalTotal;
    const differenceAmount = roundCurrency(correctedTotal - previousTotal);

    const effectivePaid = roundCurrency(Math.max(0, Math.min(correctedTotal, paidAmount)));
    const nextRemaining = roundCurrency(Math.max(0, correctedTotal - effectivePaid));
    const derivedPaymentStatus: PaymentStatusOption =
      nextRemaining <= 0.01 && correctedTotal > 0
        ? 'PAID'
        : effectivePaid > 0
        ? 'PARTIALLY_PAID'
        : 'UNPAID';

    const headerChanges: BillCorrectionHeaderChange[] = [];
    if (vendorId !== baselineVendorId || vendorName.trim() !== baselineVendorName) {
      headerChanges.push({
        field: 'vendor',
        label: 'Vendor',
        oldValue: baselineVendorName || baselineVendorId,
        newValue: vendorName.trim() || vendorId,
      });
    }
    if (billNumber.trim() !== baselineBillNumber) {
      headerChanges.push({
        field: 'billNumber',
        label: 'Invoice #',
        oldValue: baselineBillNumber || '—',
        newValue: billNumber.trim() || '—',
      });
    }
    if (billDate.trim() !== baselineBillDate) {
      headerChanges.push({
        field: 'billDate',
        label: 'Invoice Date',
        oldValue: baselineBillDate || '—',
        newValue: billDate.trim() || '—',
      });
    }
    if (supplyType !== baselineSupplyType) {
      headerChanges.push({
        field: 'supplyType',
        label: 'GST Regime',
        oldValue: baselineSupplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)',
        newValue: supplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)',
      });
    }
    if (roundCurrency(nextDoc.appliedOverallDiscount - baselineOverallDiscount) !== 0) {
      headerChanges.push({
        field: 'overallDiscountAmount',
        label: 'Overall Bill Discount',
        oldValue: fmt(baselineOverallDiscount),
        newValue: fmt(nextDoc.appliedOverallDiscount),
      });
    }
    if (roundCurrency(nextDoc.totals.roundOff - prevDoc.totals.roundOff) !== 0) {
      headerChanges.push({
        field: 'roundOff',
        label: 'Round-Off',
        oldValue: fmt(prevDoc.totals.roundOff),
        newValue: fmt(nextDoc.totals.roundOff),
      });
    }
    if (derivedPaymentStatus !== baselinePaymentStatus) {
      headerChanges.push({
        field: 'paymentStatus',
        label: 'Payment Status',
        oldValue: baselinePaymentStatus,
        newValue: derivedPaymentStatus,
      });
    }
    if (roundCurrency(effectivePaid - baselinePaidAmount) !== 0) {
      headerChanges.push({
        field: 'paidAmount',
        label: 'Paid Amount',
        oldValue: fmt(baselinePaidAmount),
        newValue: fmt(effectivePaid),
      });
    }
    if (paymentMode.trim() !== baselinePaymentMode) {
      headerChanges.push({
        field: 'paymentMode',
        label: 'Payment Mode',
        oldValue: baselinePaymentMode || '—',
        newValue: paymentMode.trim() || '—',
      });
    }
    if (paymentReference.trim() !== baselinePaymentReference) {
      headerChanges.push({
        field: 'paymentReference',
        label: 'Payment Reference',
        oldValue: baselinePaymentReference || '—',
        newValue: paymentReference.trim() || '—',
      });
    }
    if (notes.trim() !== baselineNotes) {
      headerChanges.push({
        field: 'notes',
        label: 'Notes',
        oldValue: baselineNotes || '—',
        newValue: notes.trim() || '—',
      });
    }

    const changedRows: Array<{
      index: number;
      row: EditableCorrectionRow;
      prevLine: (typeof prevDoc.lines)[number];
      nextLine: (typeof nextDoc.lines)[number];
      qtyDelta: number;
      rateDelta: number;
      amountDelta: number;
      nameChanged: boolean;
      unitChanged: boolean;
      discountChanged: boolean;
      gstChanged: boolean;
      hsnChanged: boolean;
    }> = [];

    const stockImpactItems: Array<{
      itemId: string;
      itemName: string;
      unit: string;
      stockTreatment: 'ADD_TO_INVENTORY' | 'BILL_RECORD_ONLY';
      qtyDelta: number;
      amountDelta: number;
      rateDelta: number;
      currentStock: number;
      newStock: number;
      currentAvgRate: number;
      newAvgRate: number;
      newLastPurchaseRate: number;
    }> = [];

    rows.forEach((r, idx) => {
      const prevLine = prevDoc.lines[idx];
      const nextLine = nextDoc.lines[idx];
      if (!prevLine || !nextLine) return;
      const qtyDelta = roundQuantity(r.correctedQty - r.previousQty);
      const rateDelta = roundCurrency(r.correctedRate - r.previousRate);
      const amountDelta = roundCurrency(nextLine.finalAmount - prevLine.finalAmount);
      const nameChanged = r.itemName.trim() !== r.previousItemName;
      const unitChanged = r.unit.trim() !== r.previousUnit;
      const discountChanged =
        r.discountEnabled !== r.previousDiscountEnabled ||
        r.discountType !== r.previousDiscountType ||
        roundCurrency(r.discountValue - r.previousDiscountValue) !== 0;
      const gstChanged =
        r.gstEnabled !== r.previousGstEnabled ||
        roundCurrency(r.gstPercent - r.previousGstPercent) !== 0;
      const hsnChanged = sanitizeHsnSac(r.hsnSac) !== sanitizeHsnSac(r.previousHsnSac);

      const lineModified =
        nameChanged ||
        unitChanged ||
        qtyDelta !== 0 ||
        rateDelta !== 0 ||
        amountDelta !== 0 ||
        discountChanged ||
        gstChanged ||
        hsnChanged;

      if (lineModified) {
        changedRows.push({
          index: idx,
          row: r,
          prevLine,
          nextLine,
          qtyDelta,
          rateDelta,
          amountDelta,
          nameChanged,
          unitChanged,
          discountChanged,
          gstChanged,
          hsnChanged,
        });

        const isStockItem = r.stockTreatment === 'ADD_TO_INVENTORY' && !r.isCustomItem;
        if (isStockItem && (qtyDelta !== 0 || amountDelta !== 0 || rateDelta !== 0)) {
          const liveItem = itemsById.get(r.itemId);
          const currentStock = liveItem ? getAuthoritativeAvailableStock(liveItem) : 0;
          const currentAvgRate = liveItem ? getAuthoritativeAverageRate(liveItem) || r.previousRate : r.previousRate;
          const newStock =
            qtyDelta === 0 ? currentStock : roundQuantity(Math.max(0, currentStock + qtyDelta));

          let newAvgRate = currentAvgRate;
          if (qtyDelta > 0) {
            newAvgRate = calculateWeightedAverageCost(
              currentStock,
              currentAvgRate,
              qtyDelta,
              nextLine.effectiveUnitCost
            );
          } else if (qtyDelta < 0 && newStock > 0) {
            newAvgRate = roundCurrency(Math.max(0, currentStock * currentAvgRate + amountDelta) / newStock);
          } else if (qtyDelta === 0 && amountDelta !== 0 && currentStock > 0) {
            newAvgRate = roundCurrency(Math.max(0, currentStock * currentAvgRate + amountDelta) / currentStock);
          }

          stockImpactItems.push({
            itemId: r.itemId,
            itemName: r.itemName.trim() || r.previousItemName,
            unit: r.unit.trim() || r.previousUnit,
            stockTreatment: r.stockTreatment,
            qtyDelta,
            amountDelta,
            rateDelta,
            currentStock,
            newStock,
            currentAvgRate,
            newAvgRate,
            newLastPurchaseRate: nextLine.effectiveUnitCost,
          });
        }
      }
    });

    const hasChanges = changedRows.length > 0 || headerChanges.length > 0 || differenceAmount !== 0;

    return {
      prevDoc,
      nextDoc,
      previousTotal,
      correctedTotal,
      differenceAmount,
      effectivePaid,
      nextRemaining,
      derivedPaymentStatus,
      headerChanges,
      changedRows,
      stockImpactItems,
      hasChanges,
      vendorChanged: vendorId !== baselineVendorId,
      prevRemaining: roundCurrency(Math.max(0, previousTotal - baselinePaidAmount)),
    };
  }, [
    baselineBillDate,
    baselineBillNumber,
    baselineNotes,
    baselineOverallDiscount,
    baselinePaidAmount,
    baselinePaymentMode,
    baselinePaymentReference,
    baselinePaymentStatus,
    baselineRoundOff,
    baselineRoundOffMode,
    baselineSupplyType,
    baselineVendorId,
    baselineVendorName,
    billDate,
    billNumber,
    itemsById,
    manualRoundOff,
    notes,
    overallDiscountAmount,
    paidAmount,
    paymentMode,
    paymentReference,
    roundOffMode,
    rows,
    supplyType,
    vendorId,
    vendorName,
  ]);

  const handleVendorChange = (nextId: string) => {
    setErrorMsg(null);
    setVendorId(nextId);
    const match = vendors.find((v) => v.id === nextId);
    if (match?.name) {
      setVendorName(match.name);
    }
  };

  const handlePaymentStatusChange = (nextStatus: PaymentStatusOption) => {
    setErrorMsg(null);
    setPaymentStatus(nextStatus);
    if (nextStatus === 'PAID') {
      setPaidAmount(summary.correctedTotal);
    } else if (nextStatus === 'UNPAID') {
      setPaidAmount(0);
    } else if (paidAmount <= 0 || paidAmount >= summary.correctedTotal) {
      setPaidAmount(roundCurrency(summary.correctedTotal / 2));
    }
  };

  const updateRowField = (
    index: number,
    field: 'correctedQty' | 'correctedRate' | 'itemName' | 'unit',
    rawVal: string
  ) => {
    setErrorMsg(null);
    setRows((prev) =>
      prev.map((row, idx) => {
        if (idx !== index) return row;
        if (field === 'itemName' || field === 'unit') {
          return { ...row, [field]: rawVal };
        }
        const num = parseFloat(rawVal);
        return {
          ...row,
          [field]: Number.isFinite(num) && num >= 0 ? num : 0,
        };
      })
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

  const validateEditForm = (): string | null => {
    if (!vendorId.trim() || !vendorName.trim()) {
      return 'Please select a valid vendor and enter a vendor name.';
    }
    if (!billNumber.trim()) {
      return 'Bill / Invoice number cannot be empty.';
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(billDate.trim())) {
      return 'Please enter a valid invoice date (YYYY-MM-DD).';
    }
    if (duplicateCheck.isDuplicate) {
      return duplicateCheck.reason;
    }
    if (!Number.isFinite(overallDiscountAmount) || overallDiscountAmount < 0) {
      return 'Overall bill discount cannot be negative.';
    }
    if (overallDiscountAmount > summary.nextDoc.preOverallTaxableSubtotal + 0.01) {
      return `Overall bill discount (${fmt(overallDiscountAmount)}) cannot exceed subtotal after item discounts (${fmt(
        summary.nextDoc.preOverallTaxableSubtotal
      )}).`;
    }
    if (paidAmount < 0 || paidAmount > summary.correctedTotal + 0.01) {
      return `Paid amount (${fmt(paidAmount)}) cannot exceed the revised bill total (${fmt(
        summary.correctedTotal
      )}).`;
    }

    for (const r of rows) {
      if (!r.itemName.trim()) {
        return 'Item name cannot be empty.';
      }
      if (!r.unit.trim()) {
        return `${r.itemName}: Unit cannot be empty.`;
      }
      const validation = validatePurchaseLineTaxDiscountInput(
        {
          quantity: r.correctedQty,
          rate: r.correctedRate,
          discountEnabled: r.discountEnabled,
          discountType: r.discountType,
          discountValue: r.discountValue,
          gstEnabled: r.gstEnabled,
          gstPercent: r.gstPercent,
          hsnSac: r.hsnSac,
        },
        r.itemName
      );
      if (!validation.valid) {
        return validation.errors[0] || `${r.itemName}: Invalid quantity, rate, discount, or GST.`;
      }
    }

    if (!summary.hasChanges) {
      return 'Modify at least one bill field or line item before continuing.';
    }
    return null;
  };

  const handleProceedToPreview = () => {
    const err = validateEditForm();
    if (err) {
      setErrorMsg(err);
      return;
    }
    setErrorMsg(null);
    setStep('PREVIEW');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (step === 'EDIT') {
      handleProceedToPreview();
      return;
    }

    setErrorMsg(null);
    const err = validateEditForm();
    if (err) {
      setErrorMsg(err);
      setStep('EDIT');
      return;
    }

    const trimmedReason = reason.trim();
    if (trimmedReason.length < 5) {
      setErrorMsg('Please enter a clear reason for editing (minimum 5 characters).');
      return;
    }

    if (!confirmChecked) {
      setErrorMsg('Please check the confirmation box before saving bill changes.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await applyBillCorrectionApi({
        restaurantId,
        billId: bill.id,
        vendorId: vendorId.trim(),
        vendorName: vendorName.trim(),
        billNumber: billNumber.trim(),
        billDate: billDate.trim(),
        overallDiscountAmount: roundCurrency(overallDiscountAmount),
        paymentStatus: summary.derivedPaymentStatus,
        paidAmount: summary.effectivePaid,
        paymentMode: paymentMode.trim(),
        paymentReference: paymentReference.trim(),
        notes: notes.trim(),
        correctionReason: trimmedReason,
        confirmCorrection: true,
        idempotencyKey: idempotencyKeyRef.current,
        supplyType,
        roundOffMode,
        manualRoundOff,
        correctedItems: rows.map((r) => ({
          itemId: r.itemId,
          itemName: r.itemName.trim(),
          unit: r.unit.trim(),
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
    } catch (errObj) {
      setErrorMsg(errObj instanceof Error ? errObj.message : 'Failed to save bill changes.');
    } finally {
      setSubmitting(false);
    }
  };

  const roleBadgeLabel =
    actorRoleLabel === 'SUPER_ADMIN'
      ? 'STOQO Super Admin'
      : actorRoleLabel === 'MANAGER'
      ? 'Restaurant Manager'
      : 'Restaurant Owner';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/65 backdrop-blur-xs p-0 sm:p-4">
      <div className="bg-white w-full sm:max-w-5xl max-h-[95vh] sm:max-h-[92vh] rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-200 bg-amber-50/75 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300">
                {step === 'EDIT' ? <Pencil className="w-3.5 h-3.5" /> : <ShieldAlert className="w-3.5 h-3.5" />}
                {step === 'EDIT' ? 'Edit Bill' : 'Step 2: Preview & Confirm'} ({roleBadgeLabel})
              </span>
              <span className="text-xs font-mono font-bold text-slate-700">
                Bill #{baselineBillNumber}
              </span>
              {bill.poNumber && (
                <span className="text-xs font-mono text-slate-500">• PO {bill.poNumber}</span>
              )}
            </div>
            <h3 className="text-base sm:text-lg font-bold text-slate-900 mt-1">
              {step === 'EDIT'
                ? 'Edit Bill Details, Items, GST, Discounts & Payment'
                : 'Review All Changes Before Saving'}
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Original bill snapshot &amp; uploaded attachments remain permanently preserved in the audit trail.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-2 rounded-lg text-slate-500 hover:bg-amber-100 hover:text-slate-900"
            aria-label="Close edit bill modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Step Indicator */}
        <div className="px-4 sm:px-6 py-2 bg-stone-50 border-b border-stone-200 flex items-center gap-3 text-xs">
          <span
            className={`font-bold ${
              step === 'EDIT' ? 'text-[#0D2149]' : 'text-emerald-700'
            }`}
          >
            1. Edit Bill
          </span>
          <ArrowRight className="w-3.5 h-3.5 text-stone-400" />
          <span
            className={`font-bold ${
              step === 'PREVIEW' ? 'text-[#0D2149]' : 'text-stone-400'
            }`}
          >
            2. Preview &amp; Confirm
          </span>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            {step === 'EDIT' ? (
              <>
                {/* Bill Header Details */}
                <section className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wide text-stone-700 flex items-center gap-1.5">
                    <FileText className="w-3.5 h-3.5 text-[#0D2149]" />
                    Invoice &amp; Vendor Details
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Select Vendor
                      </label>
                      <select
                        value={vendorId}
                        onChange={(e) => handleVendorChange(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                      >
                        {!sortedVendors.some((v) => v.id === vendorId) && vendorId && (
                          <option value={vendorId}>{vendorName || vendorId}</option>
                        )}
                        {sortedVendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Vendor Name on Bill
                      </label>
                      <input
                        type="text"
                        value={vendorName}
                        onChange={(e) => {
                          setErrorMsg(null);
                          setVendorName(e.target.value);
                        }}
                        maxLength={150}
                        className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Bill / Invoice Number *
                      </label>
                      <input
                        type="text"
                        value={billNumber}
                        onChange={(e) => {
                          setErrorMsg(null);
                          setBillNumber(e.target.value);
                        }}
                        maxLength={100}
                        className={`w-full px-3 py-2 rounded-lg border bg-white text-xs font-mono font-bold text-stone-900 focus:outline-none ${
                          duplicateCheck.isDuplicate
                            ? 'border-rose-400 focus:border-rose-600'
                            : 'border-stone-300 focus:border-[#0D2149]'
                        }`}
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Invoice Date *
                      </label>
                      <input
                        type="date"
                        value={billDate}
                        onChange={(e) => {
                          setErrorMsg(null);
                          setBillDate(e.target.value);
                        }}
                        className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-mono font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                      />
                    </div>
                  </div>

                  {duplicateCheck.isDuplicate && (
                    <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <span>{duplicateCheck.reason}</span>
                    </div>
                  )}

                  <div className="pt-2 border-t border-stone-200 flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs font-bold text-stone-700">GST Tax Regime</span>
                    <div className="max-w-full overflow-x-auto">
                      <SupplyTypeSelector
                        idPrefix="edit-bill-supply-type"
                        value={supplyType}
                        onChange={(next) => {
                          setErrorMsg(null);
                          setSupplyType(next);
                        }}
                      />
                    </div>
                  </div>
                </section>

                {/* Editable Line Items */}
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold uppercase tracking-wide text-stone-700 flex items-center gap-1.5">
                      <Package className="w-3.5 h-3.5 text-[#0D2149]" />
                      Line Items ({rows.length})
                    </h4>
                    <span className="text-[11px] text-stone-500">
                      Stock items adjust only by delta (rate-only changes keep stock qty unchanged)
                    </span>
                  </div>

                  <datalist id="edit-bill-units-list">
                    {COMMON_INWARD_UNITS.map((u) => (
                      <option key={u} value={u} />
                    ))}
                  </datalist>

                  {rows.length === 0 ? (
                    <div className="p-4 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 text-xs flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                      <span>
                        This bill has no itemized line items available to edit. Close this dialog to view the original bill details.
                      </span>
                    </div>
                  ) : rows.map((row, idx) => {
                    const prevLine = summary.prevDoc.lines[idx];
                    const nextLine = summary.nextDoc.lines[idx];
                    if (!prevLine || !nextLine) return null;
                    const lineDiff = roundCurrency(nextLine.finalAmount - prevLine.finalAmount);
                    const qtyDelta = roundQuantity(row.correctedQty - row.previousQty);
                    const isStockItem = row.stockTreatment === 'ADD_TO_INVENTORY' && !row.isCustomItem;

                    return (
                      <div
                        key={`${row.itemId}_${idx}`}
                        className="p-3.5 sm:p-4 rounded-xl border border-stone-200 bg-white space-y-3 shadow-xs"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="px-2 py-0.5 rounded bg-stone-100 text-stone-600 text-[10px] font-bold">
                              #{idx + 1}
                            </span>
                            {isStockItem ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                Stock Updated
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-stone-100 text-stone-600 border border-stone-200">
                                Bill-Record-Only (No Stock Impact)
                              </span>
                            )}
                            {nextLine.overallDiscountShare > 0 && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                                Bill Disc Share: -{fmt(nextLine.overallDiscountShare)}
                              </span>
                            )}
                          </div>
                          <div className="text-right font-mono text-xs">
                            <span className="text-stone-500">Taxable: {fmt(nextLine.taxableAmount)}</span>
                            <span className="mx-1.5 text-stone-300">|</span>
                            <span className="text-stone-400">{fmt(prevLine.finalAmount)}</span>
                            <span className="mx-1 text-stone-400">→</span>
                            <strong className="text-stone-900">{fmt(nextLine.finalAmount)}</strong>
                            {lineDiff !== 0 && (
                              <span
                                className={`ml-1.5 text-[11px] font-bold ${
                                  lineDiff > 0 ? 'text-amber-700' : 'text-emerald-700'
                                }`}
                              >
                                ({lineDiff > 0 ? '+' : ''}
                                {fmt(lineDiff)})
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                          <div className="sm:col-span-5">
                            <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                              Item Name
                            </label>
                            <input
                              type="text"
                              value={row.itemName}
                              onChange={(e) => updateRowField(idx, 'itemName', e.target.value)}
                              maxLength={150}
                              className="w-full px-2.5 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                            />
                          </div>

                          <div className="sm:col-span-2">
                            <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                              Unit
                            </label>
                            <input
                              type="text"
                              list="edit-bill-units-list"
                              value={row.unit}
                              onChange={(e) => updateRowField(idx, 'unit', e.target.value)}
                              maxLength={30}
                              className="w-full px-2.5 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                            />
                          </div>

                          <div className="sm:col-span-2">
                            <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                              Qty {qtyDelta !== 0 && `(${qtyDelta > 0 ? '+' : ''}${qtyDelta})`}
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="0.001"
                              value={row.correctedQty}
                              onChange={(e) => updateRowField(idx, 'correctedQty', e.target.value)}
                              className="w-full px-2.5 py-2 rounded-lg border border-stone-300 bg-white text-xs font-mono font-bold text-stone-900 text-right focus:outline-none focus:border-[#0D2149]"
                            />
                          </div>

                          <div className="sm:col-span-3">
                            <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                              Purchase Rate ({currencySymbol}/{row.unit || 'unit'})
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={row.correctedRate}
                              onChange={(e) => updateRowField(idx, 'correctedRate', e.target.value)}
                              className="w-full px-2.5 py-2 rounded-lg border border-stone-300 bg-white text-xs font-mono font-bold text-stone-900 text-right focus:outline-none focus:border-[#0D2149]"
                            />
                          </div>
                        </div>

                        <ItemTaxDiscountControls
                          idPrefix={`edit-bill-row-${idx}`}
                          currencySymbol={currencySymbol}
                          supplyType={supplyType}
                          values={{
                            discountEnabled: row.discountEnabled,
                            discountType: row.discountType,
                            discountValue: row.discountValue,
                            gstEnabled: row.gstEnabled,
                            gstPercent: row.gstPercent,
                            hsnSac: row.hsnSac,
                          }}
                          computed={nextLine}
                          onChange={(patch) => updateRowTaxDiscount(idx, patch)}
                        />
                      </div>
                    );
                  })}
                </section>

                {/* Overall Bill Discount & Totals */}
                <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                    <h4 className="text-xs font-bold uppercase tracking-wide text-stone-700">
                      Overall Bill Discount, Payment &amp; Notes
                    </h4>

                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Overall Bill Discount ({currencySymbol}, deducted proportionally before GST)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={overallDiscountAmount}
                        onChange={(e) => {
                          setErrorMsg(null);
                          const val = parseFloat(e.target.value);
                          setOverallDiscountAmount(Number.isFinite(val) && val >= 0 ? val : 0);
                        }}
                        className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-mono font-bold text-stone-900 text-right focus:outline-none focus:border-[#0D2149]"
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <div>
                        <label className="block text-[11px] font-bold text-stone-600 mb-1">
                          Payment Status
                        </label>
                        <select
                          value={paymentStatus}
                          onChange={(e) =>
                            handlePaymentStatusChange(e.target.value as PaymentStatusOption)
                          }
                          className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                        >
                          <option value="UNPAID">Unpaid</option>
                          <option value="PARTIALLY_PAID">Partially Paid</option>
                          <option value="PAID">Paid</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-stone-600 mb-1">
                          Paid Amount ({currencySymbol})
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={paidAmount}
                          onChange={(e) => {
                            setErrorMsg(null);
                            const val = parseFloat(e.target.value);
                            const safe = Number.isFinite(val) && val >= 0 ? val : 0;
                            setPaidAmount(safe);
                            if (safe <= 0) setPaymentStatus('UNPAID');
                            else if (safe >= summary.correctedTotal - 0.01) setPaymentStatus('PAID');
                            else setPaymentStatus('PARTIALLY_PAID');
                          }}
                          className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-mono font-bold text-stone-900 text-right focus:outline-none focus:border-[#0D2149]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-stone-600 mb-1">
                          Payment Mode
                        </label>
                        <select
                          value={paymentMode}
                          onChange={(e) => setPaymentMode(e.target.value)}
                          className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-900 focus:outline-none focus:border-[#0D2149]"
                        >
                          {PAYMENT_MODES.map((m) => (
                            <option key={m || 'none'} value={m}>
                              {m || '— Not specified —'}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-stone-600 mb-1">
                          Payment Reference
                        </label>
                        <input
                          type="text"
                          value={paymentReference}
                          onChange={(e) => setPaymentReference(e.target.value)}
                          maxLength={120}
                          placeholder="UTR / Cheque / Receipt #"
                          className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs text-stone-900 focus:outline-none focus:border-[#0D2149]"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-stone-600 mb-1">
                        Notes
                      </label>
                      <textarea
                        rows={2}
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        maxLength={1000}
                        placeholder="Optional invoice notes or remarks..."
                        className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs text-stone-900 focus:outline-none focus:border-[#0D2149]"
                      />
                    </div>
                  </div>

                  <div className="space-y-3">
                    <PurchaseTotalsSummaryCard
                      currencySymbol={currencySymbol}
                      totals={summary.nextDoc.totals}
                      editableRoundOff={true}
                      onRoundOffModeChange={(mode) => {
                        setErrorMsg(null);
                        setRoundOffMode(mode);
                      }}
                      onManualRoundOffChange={(val) => {
                        setErrorMsg(null);
                        setManualRoundOff(val);
                      }}
                    />
                    <div className="p-3 rounded-xl bg-white border border-stone-200 flex items-center justify-between text-xs font-mono">
                      <div>
                        <span className="block text-[10px] uppercase font-sans font-bold text-stone-500">
                          Previous → Revised Total
                        </span>
                        <span className="text-stone-500">{fmt(summary.previousTotal)}</span>
                        <span className="mx-1.5 text-stone-400">→</span>
                        <strong className="text-stone-900 text-sm">{fmt(summary.correctedTotal)}</strong>
                      </div>
                      <div className="text-right">
                        <span className="block text-[10px] uppercase font-sans font-bold text-stone-500">
                          Remaining Due
                        </span>
                        <strong className="text-rose-700">{fmt(summary.nextRemaining)}</strong>
                      </div>
                    </div>
                  </div>
                </section>
              </>
            ) : (
              /* STEP 2: FULL CHANGE PREVIEW & CONFIRMATION */
              <div className="space-y-4">
                {/* Summary Banner */}
                <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold uppercase text-amber-900">
                      Total Bill Impact
                    </p>
                    <p className="text-xs text-amber-800 mt-0.5">
                      {summary.headerChanges.length} header field change(s) · {summary.changedRows.length} item change(s)
                    </p>
                  </div>
                  <div className="text-right font-mono">
                    <span className="text-sm text-stone-600">{fmt(summary.previousTotal)}</span>
                    <span className="mx-2 text-stone-400">→</span>
                    <span className="text-lg font-extrabold text-stone-900">
                      {fmt(summary.correctedTotal)}
                    </span>
                    <span
                      className={`ml-2 text-xs font-bold ${
                        summary.differenceAmount > 0
                          ? 'text-amber-800'
                          : summary.differenceAmount < 0
                          ? 'text-emerald-700'
                          : 'text-stone-500'
                      }`}
                    >
                      ({summary.differenceAmount >= 0 ? '+' : ''}
                      {fmt(summary.differenceAmount)})
                    </span>
                  </div>
                </div>

                {/* Header / Payment / Notes Changes */}
                {summary.headerChanges.length > 0 && (
                  <div className="border border-stone-200 rounded-xl overflow-hidden">
                    <div className="px-3.5 py-2 bg-stone-50 border-b border-stone-200 text-xs font-bold text-stone-800">
                      Header, Payment &amp; Notes Changes
                    </div>
                    <div className="divide-y divide-stone-100">
                      {summary.headerChanges.map((hc) => (
                        <div
                          key={hc.field}
                          className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <span className="font-bold text-stone-700">{hc.label}</span>
                          <span className="font-mono">
                            <span className="text-stone-500 line-through">{hc.oldValue}</span>
                            <span className="mx-2 text-stone-400">→</span>
                            <strong className="text-[#0D2149]">{hc.newValue}</strong>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Line Item Diff */}
                {summary.changedRows.length > 0 && (
                  <div className="border border-stone-200 rounded-xl overflow-hidden">
                    <div className="px-3.5 py-2 bg-stone-50 border-b border-stone-200 text-xs font-bold text-stone-800">
                      Line Item Changes ({summary.changedRows.length})
                    </div>
                    <div className="divide-y divide-stone-100">
                      {summary.changedRows.map((ch) => (
                        <div key={`${ch.row.itemId}_${ch.index}`} className="p-3 text-xs space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-bold text-stone-900">
                              {ch.nameChanged
                                ? `${ch.row.previousItemName} → ${ch.row.itemName}`
                                : ch.row.itemName}
                            </span>
                            <span className="font-mono">
                              <span className="text-stone-500">{fmt(ch.prevLine.finalAmount)}</span>
                              <span className="mx-1.5 text-stone-400">→</span>
                              <strong className="text-stone-900">{fmt(ch.nextLine.finalAmount)}</strong>
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono text-stone-600">
                            {(ch.qtyDelta !== 0 || ch.unitChanged) && (
                              <span>
                                Qty: {ch.row.previousQty} {ch.row.previousUnit} →{' '}
                                <strong className="text-stone-900">
                                  {ch.row.correctedQty} {ch.row.unit}
                                </strong>
                              </span>
                            )}
                            {ch.rateDelta !== 0 && (
                              <span>
                                Rate: {fmt(ch.row.previousRate)} →{' '}
                                <strong className="text-stone-900">{fmt(ch.row.correctedRate)}</strong>
                              </span>
                            )}
                            {ch.discountChanged && (
                              <span>
                                Item Disc: {fmt(ch.prevLine.discountAmount)} →{' '}
                                <strong className="text-stone-900">{fmt(ch.nextLine.discountAmount)}</strong>
                              </span>
                            )}
                            {ch.gstChanged && (
                              <span>
                                GST: {ch.prevLine.gstPercent}% →{' '}
                                <strong className="text-stone-900">{ch.nextLine.gstPercent}%</strong>
                              </span>
                            )}
                            {ch.hsnChanged && (
                              <span>
                                HSN: {ch.prevLine.hsnSac || '—'} →{' '}
                                <strong className="text-stone-900">{ch.nextLine.hsnSac || '—'}</strong>
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Inventory & Vendor Balance Impact Preview */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="p-3.5 rounded-xl bg-sky-50/70 border border-sky-200 space-y-2 text-xs">
                    <p className="font-bold text-sky-950 flex items-center gap-1.5">
                      <Package className="w-3.5 h-3.5 text-sky-700" />
                      Inventory &amp; WAC Impact
                    </p>
                    {summary.stockImpactItems.length === 0 ? (
                      <p className="text-sky-900 text-[11px]">
                        No stock quantity or WAC changes (header/payment/notes edit or bill-record-only items).
                      </p>
                    ) : (
                      <ul className="space-y-1.5 text-[11px]">
                        {summary.stockImpactItems.map((si) => (
                          <li key={si.itemId} className="bg-white/80 p-2 rounded-lg border border-sky-100">
                            <span className="font-bold text-stone-900 block">{si.itemName}</span>
                            <span className="font-mono text-stone-700">
                              {si.qtyDelta === 0
                                ? `Stock Qty unchanged (${si.currentStock} ${si.unit})`
                                : `Stock: ${si.currentStock} → ${si.newStock} ${si.unit} (${si.qtyDelta > 0 ? '+' : ''}${si.qtyDelta})`}
                            </span>
                            <span className="block font-mono text-sky-800">
                              WAC: {fmt(si.currentAvgRate)} → <strong>{fmt(si.newAvgRate)}</strong>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2 text-xs">
                    <p className="font-bold text-emerald-950 flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5 text-emerald-700" />
                      Vendor Balance Impact
                    </p>
                    {summary.vendorChanged ? (
                      <div className="space-y-1 text-[11px] font-mono text-emerald-950">
                        <p>
                          <strong>{baselineVendorName}:</strong> -{fmt(summary.previousTotal)} purchases, -{fmt(summary.prevRemaining)} due
                        </p>
                        <p>
                          <strong>{vendorName}:</strong> +{fmt(summary.correctedTotal)} purchases, +{fmt(summary.nextRemaining)} due
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-1 text-[11px] font-mono text-emerald-950">
                        <p>
                          <strong>{vendorName}:</strong> Net purchases{' '}
                          {summary.differenceAmount >= 0 ? '+' : ''}
                          {fmt(summary.differenceAmount)}
                        </p>
                        <p>
                          Due change:{' '}
                          {roundCurrency(summary.nextRemaining - summary.prevRemaining) >= 0 ? '+' : ''}
                          {fmt(roundCurrency(summary.nextRemaining - summary.prevRemaining))}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                {/* Mandatory Reason & Confirmation */}
                <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                  <div>
                    <label className="block text-xs font-bold text-stone-800 mb-1">
                      Reason for Editing This Bill * (min 5 characters)
                    </label>
                    <textarea
                      rows={2}
                      value={reason}
                      onChange={(e) => {
                        setErrorMsg(null);
                        setReason(e.target.value);
                      }}
                      maxLength={500}
                      placeholder="e.g., Corrected vendor invoice rate and overall discount per revised tax invoice..."
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-xs text-stone-900 focus:outline-none focus:border-[#0D2149]"
                    />
                  </div>

                  <label className="flex items-start gap-2.5 cursor-pointer text-xs text-stone-800">
                    <input
                      type="checkbox"
                      checked={confirmChecked}
                      onChange={(e) => {
                        setErrorMsg(null);
                        setConfirmChecked(e.target.checked);
                      }}
                      className="mt-0.5 rounded border-stone-300 text-[#0D2149] focus:ring-[#0D2149]"
                    />
                    <span>
                      I confirm these bill edits are accurate. I understand an immutable audit entry will be recorded, original bill details and attachments will remain preserved, and stock/vendor balances will update by delta only.
                    </span>
                  </label>
                </div>

                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center gap-2 text-[11px] text-slate-600">
                  <Lock className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Saved with idempotent protection against duplicate stock transactions and duplicate invoice checks.
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-stone-50 flex flex-wrap items-center justify-between gap-2">
            <div>
              {step === 'PREVIEW' ? (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setErrorMsg(null);
                    setStep('EDIT');
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-xs font-semibold"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back to Edit
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-xs font-semibold"
                >
                  Cancel
                </button>
              )}
            </div>

            <div>
              {step === 'EDIT' ? (
                <button
                  type="button"
                  disabled={rows.length === 0}
                  onClick={handleProceedToPreview}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-5 py-2.5 rounded-lg bg-[#0D2149] hover:bg-[#16336e] disabled:bg-stone-300 text-white text-xs font-bold shadow-xs"
                >
                  <span>Preview Changes &amp; Confirm</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={submitting || !confirmChecked || reason.trim().length < 5}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-stone-300 text-white text-xs font-bold shadow-xs"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving Changes...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Confirm &amp; Save Changes</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
