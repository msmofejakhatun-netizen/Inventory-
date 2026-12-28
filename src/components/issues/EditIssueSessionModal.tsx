import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Loader2,
  Lock,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { Department, IssueSession, Item, UserRole } from '../../types';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import {
  canUserEditDepartmentIssueDate,
  computeIssueEditPlan,
  MAX_ISSUE_CORRECTION_REASON_LENGTH,
  MAX_ISSUE_NOTES_LENGTH,
  MIN_ISSUE_CORRECTION_REASON_LENGTH,
  type IssueEditLineInput,
  type IssueEditPlanResult,
} from '../../utils/issueCorrection';
import {
  formatDateKeyReadable,
  formatQty,
  getLocalDateKey,
  resolveCurrentIssueRate,
  resolveSafeTimeZone,
} from '../../utils/issueManagement';
import { validateDepartmentIssueEditApi } from '../../services/procurementService';
import { editDepartmentIssueTransaction } from '../../services/restaurantService';

interface EditIssueSessionModalProps {
  session: IssueSession | null;
  restaurantId: string;
  currencySymbol: string;
  timezone?: string;
  items: Item[];
  departments: Department[];
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
  hasIssueStockPermission: boolean;
  onClose: () => void;
  onSaved: (summary: { issueNumber: string; stockSummary: string; idempotentReplay: boolean }) => void;
}

interface EditableRowState {
  lineIndex: number;
  originalItemId: string;
  originalItemName: string;
  originalUnit: string;
  originalQuantity: number;
  itemId: string;
  quantityStr: string;
}

function generateIdempotencyKey(sessionId: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `edit_${sessionId.slice(0, 16)}_${rand}`;
}

export const EditIssueSessionModal: React.FC<EditIssueSessionModalProps> = ({
  session,
  restaurantId,
  currencySymbol,
  timezone,
  items,
  departments,
  actorUid,
  actorName,
  actorRole,
  hasIssueStockPermission,
  onClose,
  onSaved,
}) => {
  const safeTz = resolveSafeTimeZone(timezone || session?.timezone);
  const todayDateKey = useMemo(() => getLocalDateKey(new Date(), safeTz), [safeTz]);

  const [step, setStep] = useState<'EDIT' | 'CONFIRM'>('EDIT');
  const [rows, setRows] = useState<EditableRowState[]>([]);
  const [departmentId, setDepartmentId] = useState('');
  const [issueDate, setIssueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [correctionReason, setCorrectionReason] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);

  const [validatingServer, setValidatingServer] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [serverWarnings, setServerWarnings] = useState<string[]>([]);
  const [serverSubsequentTxns, setServerSubsequentTxns] = useState<
    Record<string, { count: number; lastAt?: string }>
  >({});
  const [serverValidatedPlan, setServerValidatedPlan] = useState<IssueEditPlanResult | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState('');

  // Reset modal state whenever a new session is opened
  useEffect(() => {
    if (!session) return;
    setStep('EDIT');
    setRows(
      (session.items || []).map((it, idx) => ({
        lineIndex: idx,
        originalItemId: it.itemId,
        originalItemName: it.itemName,
        originalUnit: it.unit,
        originalQuantity: Number(it.quantity) || 0,
        itemId: it.itemId,
        quantityStr: String(Number(it.quantity) || 0),
      }))
    );
    setDepartmentId(session.departmentId || '');
    setIssueDate(session.issueDate || todayDateKey);
    setNotes(session.notes || '');
    setCorrectionReason('');
    setConfirmChecked(false);
    setValidatingServer(false);
    setSaving(false);
    setErrorMsg(null);
    setServerWarnings([]);
    setServerSubsequentTxns({});
    setServerValidatedPlan(null);
    setIdempotencyKey(generateIdempotencyKey(session.id));
  }, [session, todayDateKey]);

  const canEditDate = useMemo(
    () =>
      canUserEditDepartmentIssueDate({
        role: actorRole,
        hasIssueStockPermission,
      }),
    [actorRole, hasIssueStockPermission]
  );

  const itemsById = useMemo(() => {
    const map = new Map<string, Item>();
    for (const item of items) {
      if (item?.id) map.set(item.id, item);
    }
    return map;
  }, [items]);

  const selectableItems = useMemo(() => {
    const referencedIds = new Set(rows.map((r) => r.itemId));
    return items
      .filter((it) => it && it.id && (it.status !== 'inactive' || referencedIds.has(it.id)))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }, [items, rows]);

  const selectedDeptName = useMemo(() => {
    const found = departments.find((d) => d.id === departmentId);
    return found?.name || session?.departmentName || '';
  }, [departments, departmentId, session?.departmentName]);

  const editedLinesInput: IssueEditLineInput[] = useMemo(
    () =>
      rows.map((r) => ({
        lineIndex: r.lineIndex,
        itemId: r.itemId,
        quantity: Number(r.quantityStr),
      })),
    [rows]
  );

  const subsequentTxnMap = useMemo(() => {
    const map = new Map<string, { count: number; lastAt?: string }>();
    for (const [k, v] of Object.entries(serverSubsequentTxns) as Array<
      [string, { count: number; lastAt?: string }]
    >) {
      map.set(k, v);
    }
    return map;
  }, [serverSubsequentTxns]);

  const livePlan = useMemo(() => {
    if (!session) return null;
    return computeIssueEditPlan({
      session,
      editedLines: editedLinesInput,
      updatedDepartmentId: departmentId,
      updatedDepartmentName: selectedDeptName,
      updatedIssueDate: issueDate,
      updatedNotes: notes,
      correctionReason,
      itemsById,
      todayDateKey,
      actorRole,
      hasIssueStockPermission,
      subsequentTxnsByItemId: subsequentTxnMap,
    });
  }, [
    session,
    editedLinesInput,
    departmentId,
    selectedDeptName,
    issueDate,
    notes,
    correctionReason,
    itemsById,
    todayDateKey,
    actorRole,
    hasIssueStockPermission,
    subsequentTxnMap,
  ]);

  if (!session || !livePlan) return null;

  const activePlan = step === 'CONFIRM' && serverValidatedPlan ? serverValidatedPlan : livePlan;
  const allWarnings = Array.from(new Set([...(activePlan.warnings || []), ...serverWarnings]));

  const handleRowItemChange = (lineIndex: number, nextItemId: string) => {
    setRows((prev) =>
      prev.map((row) =>
        row.lineIndex === lineIndex ? { ...row, itemId: nextItemId } : row
      )
    );
    setErrorMsg(null);
  };

  const handleRowQtyChange = (lineIndex: number, nextQtyStr: string) => {
    setRows((prev) =>
      prev.map((row) =>
        row.lineIndex === lineIndex ? { ...row, quantityStr: nextQtyStr } : row
      )
    );
    setErrorMsg(null);
  };

  const handleProceedToConfirm = async () => {
    if (validatingServer) return;
    setErrorMsg(null);
    if (!livePlan.valid) {
      setErrorMsg(livePlan.errors[0] || 'Please fix the highlighted issues before continuing.');
      return;
    }

    setValidatingServer(true);
    try {
      const serverCheck = await validateDepartmentIssueEditApi({
        restaurantId,
        sessionId: session.id,
        isLegacy: Boolean(session.isLegacy),
        legacyIssueId: session.isLegacy ? session.items?.[0]?.issueRecordId : undefined,
        editedLines: editedLinesInput,
        updatedDepartmentId: departmentId,
        updatedDepartmentName: selectedDeptName,
        updatedIssueDate: issueDate,
        updatedNotes: notes,
        correctionReason: correctionReason.trim(),
        todayDateKey,
      });

      setServerWarnings(serverCheck.warnings || []);
      setServerSubsequentTxns(serverCheck.subsequentTxnsByItemId || {});
      setServerValidatedPlan(serverCheck.plan || null);
      setConfirmChecked(false);
      // Generate a fresh idempotency key for this confirmed revision submission
      setIdempotencyKey(generateIdempotencyKey(session.id));
      setStep('CONFIRM');
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to validate this edit with the server.'
      );
    } finally {
      setValidatingServer(false);
    }
  };

  const handleApplyCorrection = async () => {
    if (saving) return;
    if (!confirmChecked) {
      setErrorMsg('Please confirm the stock difference summary before applying this correction.');
      return;
    }
    if (!actorRole) {
      setErrorMsg('Active user role is missing. Please reload and try again.');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const result = await editDepartmentIssueTransaction(restaurantId, {
        sessionId: session.id,
        isLegacy: Boolean(session.isLegacy),
        legacyIssueId: session.isLegacy ? session.items?.[0]?.issueRecordId : undefined,
        editedLines: editedLinesInput,
        updatedDepartmentId: departmentId,
        updatedDepartmentName: selectedDeptName,
        updatedIssueDate: issueDate,
        updatedNotes: notes,
        correctionReason: correctionReason.trim(),
        timezone: safeTz,
        actorUid,
        actorName,
        actorRole,
        hasIssueStockPermission,
        confirmedAuthorizedReview: confirmChecked,
        warningReasonsFromServer: allWarnings,
        subsequentTxnsByItemId: subsequentTxnMap,
        idempotencyKey,
      });

      const adjustments = result.correction.stockAdjustments || [];
      const dateChanged =
        result.correction.originalIssueDate !== result.correction.updatedIssueDate;
      const dateSummary = dateChanged
        ? `Issue date updated (${formatDateKeyReadable(
            result.correction.originalIssueDate
          )} → ${formatDateKeyReadable(result.correction.updatedIssueDate)}).`
        : '';
      const stockSummary =
        adjustments.length > 0
          ? `${dateSummary ? `${dateSummary} ` : ''}${adjustments
              .map(
                (a) =>
                  `${a.itemName}: ${a.stockDelta > 0 ? `+${formatQty(a.stockDelta)} returned` : `${formatQty(Math.abs(a.stockDelta))} deducted`} (${formatQty(a.newStock)} ${a.unit} left)`
              )
              .join(' • ')}`
          : dateChanged
          ? `${dateSummary} Quantities, item rates, totals, and store stock unchanged.`
          : 'Metadata updated (no store stock quantity changed)';

      onSaved({
        issueNumber: session.issueNumber,
        stockSummary,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (err) {
      let friendlyMsg = 'Unable to save this issue correction. Please try again.';
      if (err instanceof Error && err.message) {
        try {
          const parsed = JSON.parse(err.message) as { error?: string };
          friendlyMsg =
            typeof parsed?.error === 'string' && parsed.error.trim()
              ? parsed.error
              : err.message;
        } catch {
          friendlyMsg = err.message;
        }
      }
      if (/^Missing or insufficient permissions\.?$/i.test(friendlyMsg.trim())) {
        friendlyMsg =
          'You do not have access to save this correction. Please confirm you are signed in as an active Restaurant Owner or Manager for this restaurant with an active subscription, then retry.';
      }
      setErrorMsg(friendlyMsg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      id="edit-issue-session-modal"
      isOpen={Boolean(session)}
      onClose={saving || validatingServer ? () => {} : onClose}
      title={
        step === 'EDIT'
          ? `Edit Issued Entry #${session.issueNumber}`
          : `Confirm Stock Adjustment — #${session.issueNumber}`
      }
      subtitle={
        step === 'EDIT'
          ? 'Correct issued item, quantity, department, date, or remarks with automatic store stock adjustment'
          : 'Review original vs. corrected quantities and resulting store stock before applying'
      }
      maxWidth="2xl"
    >
      <div className="space-y-4 text-xs">
        {/* Session Context Strip */}
        <div className="rounded-xl bg-[#0D2149] text-white p-3.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2 py-0.5 rounded bg-[#FF5A1F] font-mono font-extrabold text-[11px]">
              #{session.issueNumber}
            </span>
            <span className="text-slate-200 font-semibold">{session.departmentName}</span>
            <span className="text-slate-400">•</span>
            <span className="font-mono text-slate-200">
              {formatDateKeyReadable(session.issueDate)}
            </span>
            {activePlan.isSignedSession && (
              <span className="px-2 py-0.5 rounded bg-amber-400/20 text-amber-200 border border-amber-400/40 text-[10px] font-bold">
                Signed / Completed Record
              </span>
            )}
            {session.isLegacy && (
              <span className="px-2 py-0.5 rounded bg-white/15 text-slate-200 text-[10px] font-semibold">
                Legacy Record
              </span>
            )}
          </div>
          <span className="text-[11px] font-mono text-slate-300">
            Step {step === 'EDIT' ? '1 of 2 — Edit Details' : '2 of 2 — Final Confirmation'}
          </span>
        </div>

        {/* Inline Error Banner */}
        {errorMsg && (
          <div
            id="edit-issue-error-banner"
            className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-800 flex items-start gap-2"
          >
            <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="font-medium leading-relaxed">{errorMsg}</div>
          </div>
        )}

        {/* Warnings Banner (Signed, Historical, or Subsequent Stock Transactions) */}
        {allWarnings.length > 0 && (
          <div
            id="edit-issue-warning-banner"
            className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-3 text-amber-950 space-y-1.5"
          >
            <div className="flex items-center gap-2 font-bold text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Stock &amp; Historical Record Notice</span>
            </div>
            <ul className="list-disc pl-5 space-y-1 text-[11px] text-amber-900">
              {allWarnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {step === 'EDIT' ? (
          <>
            {/* Department & Issue Date Controls */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="edit-issue-department"
                  className="block text-[11px] font-bold uppercase tracking-wider text-stone-500 mb-1"
                >
                  Department *
                </label>
                <select
                  id="edit-issue-department"
                  value={departmentId}
                  onChange={(e) => {
                    setDepartmentId(e.target.value);
                    setErrorMsg(null);
                  }}
                  className="w-full min-h-[42px] px-3 py-2 rounded-lg border border-stone-200 bg-white text-stone-900 font-semibold text-sm sm:text-xs focus:outline-none focus:border-[#0D2149]"
                >
                  {departments.map((dept) => (
                    <option key={dept.id} value={dept.id}>
                      {dept.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="edit-issue-date"
                  className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-stone-500 mb-1"
                >
                  <span className="inline-flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5 text-[#FF5A1F]" />
                    Issue Date *
                  </span>
                  {!canEditDate && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-stone-400 normal-case">
                      <Lock className="w-3 h-3" />
                      Owner / Manager only
                    </span>
                  )}
                </label>
                <input
                  id="edit-issue-date"
                  type="date"
                  value={issueDate}
                  max={todayDateKey}
                  disabled={!canEditDate}
                  onChange={(e) => {
                    setIssueDate(e.target.value);
                    setErrorMsg(null);
                  }}
                  className="w-full min-h-[42px] px-3 py-2 rounded-lg border border-stone-200 bg-white text-stone-900 font-mono font-semibold text-sm sm:text-xs focus:outline-none focus:border-[#0D2149] disabled:bg-stone-100 disabled:text-stone-500"
                />
              </div>
            </div>

            {/* Issued Items Editor */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#0D2149]">
                  Issued Items ({rows.length})
                </h4>
                <span className="text-[10px] text-stone-500">
                  Store stock adjusts strictly by the difference
                </span>
              </div>

              <div className="rounded-xl border border-stone-200 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-stone-50 border-b border-stone-200 text-[10px] font-bold uppercase tracking-wider text-stone-500">
                      <tr>
                        <th className="py-2.5 px-3">Item</th>
                        <th className="py-2.5 px-3 text-right">Original Qty</th>
                        <th className="py-2.5 px-3 text-right">Corrected Qty *</th>
                        <th className="py-2.5 px-3 text-center">Unit</th>
                        <th className="py-2.5 px-3 text-right">Stock Impact</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {rows.map((row) => {
                        const selectedMaster = itemsById.get(row.itemId);
                        const unit = selectedMaster?.unit || row.originalUnit;
                        const parsedQty = Number(row.quantityStr);
                        const isSwapped = row.itemId !== row.originalItemId;
                        const delta =
                          !isSwapped && Number.isFinite(parsedQty)
                            ? Number((parsedQty - row.originalQuantity).toFixed(2))
                            : 0;
                        const stockDelta = Number((-delta).toFixed(2));

                        return (
                          <tr key={row.lineIndex} className="align-middle hover:bg-stone-50/50">
                            <td className="py-2.5 px-3 min-w-[210px]">
                              <select
                                id={`edit-issue-item-select-${row.lineIndex}`}
                                value={row.itemId}
                                onChange={(e) => handleRowItemChange(row.lineIndex, e.target.value)}
                                className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white text-stone-900 font-semibold text-xs focus:outline-none focus:border-[#0D2149]"
                              >
                                {selectableItems.map((it) => (
                                  <option key={it.id} value={it.id}>
                                    {it.name} (Stock: {formatQty(it.currentStock)} {it.unit})
                                  </option>
                                ))}
                              </select>
                              {isSwapped && (
                                <p className="text-[10px] text-amber-700 font-semibold mt-1">
                                  Swapped from {row.originalItemName} (returns +{formatQty(row.originalQuantity)} {row.originalUnit})
                                </p>
                              )}
                              {(() => {
                                const origItem = session.items?.[row.lineIndex];
                                if (isSwapped && selectedMaster) {
                                  const rateInfo = resolveCurrentIssueRate(selectedMaster);
                                  return rateInfo.isMissing ? (
                                    <p className="text-[10px] text-amber-700 font-semibold mt-0.5">
                                      Warning: Current Rate missing for {selectedMaster.name}
                                    </p>
                                  ) : (
                                    <p className="text-[10px] text-stone-500 font-mono mt-0.5">
                                      Current Rate: {currencySymbol}
                                      {rateInfo.rate.toFixed(2)}/{unit}
                                    </p>
                                  );
                                }
                                if (origItem) {
                                  return (
                                    <p className="text-[10px] text-stone-400 font-mono mt-0.5">
                                      Rate: {currencySymbol}
                                      {Number(origItem.rate || 0).toFixed(2)}/{unit}
                                    </p>
                                  );
                                }
                                return null;
                              })()}
                            </td>

                            <td className="py-2.5 px-3 text-right font-mono text-stone-500 whitespace-nowrap">
                              {formatQty(row.originalQuantity)} {row.originalUnit}
                            </td>

                            <td className="py-2.5 px-3 text-right">
                              <input
                                id={`edit-issue-qty-input-${row.lineIndex}`}
                                type="number"
                                step="0.01"
                                min="0.01"
                                value={row.quantityStr}
                                onChange={(e) => handleRowQtyChange(row.lineIndex, e.target.value)}
                                className="w-24 text-right px-2.5 py-1.5 rounded-lg border border-stone-300 bg-white font-mono font-bold text-stone-900 focus:outline-none focus:border-[#FF5A1F]"
                              />
                            </td>

                            <td className="py-2.5 px-3 text-center font-semibold text-stone-600">
                              {unit}
                            </td>

                            <td className="py-2.5 px-3 text-right whitespace-nowrap">
                              {isSwapped ? (
                                <Badge variant="warning" size="sm">
                                  Item Swap
                                </Badge>
                              ) : stockDelta > 0 ? (
                                <Badge variant="success" size="sm">
                                  +{formatQty(stockDelta)} {unit} Return
                                </Badge>
                              ) : stockDelta < 0 ? (
                                <Badge variant="warning" size="sm">
                                  -{formatQty(Math.abs(stockDelta))} {unit} Deduct
                                </Badge>
                              ) : (
                                <span className="text-[11px] text-stone-400 font-medium">
                                  No change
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
            </div>

            {/* Live Stock Impact Preview */}
            <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#0D2149]">
                  Live Store Stock Preview
                </span>
                <span className="font-mono text-[11px] font-bold text-stone-700">
                  Value: {currencySymbol}
                  {livePlan.originalTotalValue.toFixed(2)} → {currencySymbol}
                  {livePlan.updatedTotalValue.toFixed(2)}
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="text-[10px] uppercase tracking-wider text-stone-500 border-b border-stone-200">
                    <tr>
                      <th className="py-1.5 pr-2">Item</th>
                      <th className="py-1.5 px-2 text-right">Orig. Issued</th>
                      <th className="py-1.5 px-2 text-right">New Issued</th>
                      <th className="py-1.5 px-2 text-right">Stock Diff</th>
                      <th className="py-1.5 px-2 text-right">Current Stock</th>
                      <th className="py-1.5 pl-2 text-right">After Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200/70">
                    {livePlan.stockImpactRows.map((impact) => (
                      <tr
                        key={impact.itemId}
                        className={impact.isInsufficientStock ? 'bg-rose-50/80' : ''}
                      >
                        <td className="py-1.5 pr-2 font-semibold text-stone-900">
                          {impact.itemName}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-stone-500">
                          {formatQty(impact.originalIssuedQty)} {impact.unit}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono font-bold text-stone-900">
                          {formatQty(impact.updatedIssuedQty)} {impact.unit}
                        </td>
                        <td
                          className={`py-1.5 px-2 text-right font-mono font-bold ${
                            impact.stockDelta > 0
                              ? 'text-emerald-700'
                              : impact.stockDelta < 0
                              ? impact.isInsufficientStock
                                ? 'text-rose-700'
                                : 'text-amber-700'
                              : 'text-stone-400'
                          }`}
                        >
                          {impact.stockDelta > 0
                            ? `+${formatQty(impact.stockDelta)} ${impact.unit}`
                            : impact.stockDelta < 0
                            ? `-${formatQty(Math.abs(impact.stockDelta))} ${impact.unit}`
                            : '0'}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-stone-600">
                          {formatQty(impact.currentStock)} {impact.unit}
                        </td>
                        <td
                          className={`py-1.5 pl-2 text-right font-mono font-extrabold ${
                            impact.isInsufficientStock
                              ? 'text-rose-700'
                              : 'text-[#0D2149]'
                          }`}
                        >
                          {formatQty(impact.stockAfterCorrection)} {impact.unit}
                          {impact.isInsufficientStock && ' (Blocked)'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Remarks / Notes & Mandatory Correction Reason */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="edit-issue-notes"
                  className="block text-[11px] font-bold uppercase tracking-wider text-stone-500 mb-1"
                >
                  Remarks / Notes (Optional)
                </label>
                <textarea
                  id="edit-issue-notes"
                  rows={2}
                  maxLength={MAX_ISSUE_NOTES_LENGTH}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional operational remarks for this issue..."
                  className="w-full px-3 py-2 rounded-lg border border-stone-200 bg-white text-stone-900 focus:outline-none focus:border-[#0D2149] resize-none"
                />
              </div>

              <div>
                <label
                  htmlFor="edit-issue-reason"
                  className="block text-[11px] font-bold uppercase tracking-wider text-stone-500 mb-1"
                >
                  Reason for Correction * (Audit Log)
                </label>
                <textarea
                  id="edit-issue-reason"
                  rows={2}
                  maxLength={MAX_ISSUE_CORRECTION_REASON_LENGTH}
                  value={correctionReason}
                  onChange={(e) => {
                    setCorrectionReason(e.target.value);
                    setErrorMsg(null);
                  }}
                  placeholder="e.g., Chef returned 2 kg unused chicken / Wrong quantity typed..."
                  className="w-full px-3 py-2 rounded-lg border border-stone-200 bg-white text-stone-900 focus:outline-none focus:border-[#FF5A1F] resize-none"
                />
                <span className="text-[10px] text-stone-400">
                  Min {MIN_ISSUE_CORRECTION_REASON_LENGTH} characters • permanently logged
                </span>
              </div>
            </div>

            {/* Validation Errors List */}
            {!livePlan.valid && livePlan.errors.length > 0 && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-[11px] text-rose-800 space-y-1">
                {livePlan.errors.map((err, i) => (
                  <p key={i} className="flex items-start gap-1.5 font-medium">
                    <span className="font-bold">•</span>
                    <span>{err}</span>
                  </p>
                ))}
              </div>
            )}

            {/* Step 1 Footer */}
            <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={validatingServer}
                className="min-h-[42px] px-4 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold"
              >
                Cancel
              </button>

              <button
                id="edit-issue-review-btn"
                type="button"
                onClick={handleProceedToConfirm}
                disabled={!livePlan.valid || validatingServer}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e24c16] disabled:bg-stone-300 disabled:cursor-not-allowed text-white font-bold transition-colors"
              >
                {validatingServer ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Validating Live Stock...</span>
                  </>
                ) : (
                  <>
                    <span>Review &amp; Confirm Changes</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </div>
          </>
        ) : (
          /* STEP 2: FINAL CONFIRMATION GATE BEFORE SAVING */
          <div className="space-y-4">
            <div className="rounded-xl border border-[#0D2149]/20 bg-[#0D2149]/[0.03] p-4 space-y-3">
              <div className="flex items-center gap-2 text-[#0D2149] font-extrabold text-sm">
                <ShieldCheck className="w-4 h-4 text-[#FF5A1F]" />
                <span>Stock Adjustment Confirmation Summary</span>
              </div>

              {/* Metadata Changes */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11px] bg-white rounded-lg border border-stone-200 p-3">
                <div>
                  <span className="text-[10px] uppercase font-bold text-stone-400 block">
                    Department
                  </span>
                  <span className="font-bold text-stone-900">
                    {session.departmentId !== activePlan.updatedDepartmentId ||
                    session.departmentName !== activePlan.updatedDepartmentName
                      ? `${session.departmentName} → ${activePlan.updatedDepartmentName}`
                      : activePlan.updatedDepartmentName}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-stone-400 block">
                    Issue Date
                  </span>
                  <span className="font-mono font-bold text-stone-900">
                    {session.issueDate !== activePlan.updatedIssueDate
                      ? `${formatDateKeyReadable(session.issueDate)} → ${formatDateKeyReadable(activePlan.updatedIssueDate)}`
                      : formatDateKeyReadable(activePlan.updatedIssueDate)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-stone-400 block">
                    Correction Reason
                  </span>
                  <span className="font-semibold text-stone-800">{activePlan.correctionReason}</span>
                </div>
              </div>

              {/* Clear Required Summary Table: Original Qty, New Qty, Stock Diff, Stock After */}
              <div className="rounded-xl border border-stone-200 bg-white overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-stone-50 border-b border-stone-200 text-[10px] font-bold uppercase tracking-wider text-stone-600">
                      <tr>
                        <th className="py-2.5 px-3">Item Name</th>
                        <th className="py-2.5 px-3 text-right">Original Issued Qty</th>
                        <th className="py-2.5 px-3 text-right">New Issued Qty</th>
                        <th className="py-2.5 px-3 text-right">Stock Difference</th>
                        <th className="py-2.5 px-3 text-right">Stock Available After</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {activePlan.stockImpactRows.map((impact) => (
                        <tr key={impact.itemId}>
                          <td className="py-2.5 px-3 font-bold text-stone-900">
                            {impact.itemName}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-stone-600">
                            {formatQty(impact.originalIssuedQty)} {impact.unit}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900">
                            {formatQty(impact.updatedIssuedQty)} {impact.unit}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-extrabold">
                            {impact.stockDelta > 0 ? (
                              <span className="text-emerald-700">
                                +{formatQty(impact.stockDelta)} {impact.unit} (Return to Store)
                              </span>
                            ) : impact.stockDelta < 0 ? (
                              <span className="text-[#FF5A1F]">
                                -{formatQty(Math.abs(impact.stockDelta))} {impact.unit} (Deduct from Store)
                              </span>
                            ) : (
                              <span className="text-stone-400">0 (No change)</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-black text-[#0D2149]">
                            {formatQty(impact.stockAfterCorrection)} {impact.unit}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {activePlan.updatedNotes && (
                <div className="text-[11px] text-stone-600 bg-white rounded-lg border border-stone-200 px-3 py-2">
                  <span className="font-bold text-stone-700">Remarks: </span>
                  {activePlan.updatedNotes}
                </div>
              )}

              {/* Explicit Confirmation Checkbox */}
              <label className="flex items-start gap-2.5 p-3 rounded-lg bg-white border border-stone-300 cursor-pointer hover:border-[#0D2149] transition-colors">
                <input
                  id="edit-issue-confirm-checkbox"
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => {
                    setConfirmChecked(e.target.checked);
                    setErrorMsg(null);
                  }}
                  className="mt-0.5 w-4 h-4 accent-[#FF5A1F] rounded"
                />
                <span className="text-xs font-semibold text-stone-800 leading-relaxed">
                  {activePlan.hasStockAdjustment
                    ? 'I confirm that the original issued quantity, corrected quantity, stock difference, and resulting available store stock above are accurate. Record this correction permanently in the audit trail.'
                    : 'I confirm that the updated issue details above are accurate and that item quantities, rates, totals, and store stock balances will remain unchanged. Record this correction permanently in the audit trail.'}
                </span>
              </label>
            </div>

            {/* Step 2 Footer */}
            <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setStep('EDIT');
                  setErrorMsg(null);
                }}
                disabled={saving}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50 font-bold"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back to Edit</span>
              </button>

              <button
                id="edit-issue-confirm-save-btn"
                type="button"
                onClick={handleApplyCorrection}
                disabled={!confirmChecked || saving}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-lg bg-[#0D2149] hover:bg-[#153168] disabled:bg-stone-300 disabled:cursor-not-allowed text-white font-bold transition-colors"
              >
                {saving ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>
                      {activePlan.hasStockAdjustment
                        ? 'Applying Atomic Stock Adjustment...'
                        : 'Saving Issue Correction...'}
                    </span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#FF5A1F]" />
                    <span>Confirm &amp; Save Correction</span>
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
