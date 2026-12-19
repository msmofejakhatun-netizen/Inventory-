import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  History,
  ShieldCheck,
  User,
} from 'lucide-react';
import { IssueCorrectionRecord, IssueSession } from '../../types';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import {
  formatDateKeyReadable,
  formatDateTimeInTimeZone,
  formatQty,
} from '../../utils/issueManagement';

interface IssueEditHistoryModalProps {
  session: IssueSession | null;
  corrections: IssueCorrectionRecord[];
  currencySymbol: string;
  timezone?: string;
  onClose: () => void;
}

export const IssueEditHistoryModal: React.FC<IssueEditHistoryModalProps> = ({
  session,
  corrections,
  currencySymbol,
  timezone,
  onClose,
}) => {
  if (!session) return null;

  const sortedCorrections = [...corrections].sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || '')
  );

  return (
    <Modal
      id="issue-edit-history-modal"
      isOpen={Boolean(session)}
      onClose={onClose}
      title={`Edit History — Issue #${session.issueNumber}`}
      subtitle={`Immutable correction audit trail (${sortedCorrections.length} ${
        sortedCorrections.length === 1 ? 'edit' : 'edits'
      })`}
      maxWidth="2xl"
    >
      <div className="space-y-4 text-xs">
        {/* Original Baseline Snapshot (Never Overwritten) */}
        {session.originalSnapshot && (
          <div className="rounded-xl border border-[#0D2149]/20 bg-[#0D2149]/[0.03] p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold uppercase tracking-wider text-[#0D2149] inline-flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#FF5A1F]" />
                Original Issued Record (Before Any Edits)
              </span>
              <span className="text-[10px] font-mono text-stone-500">
                Original Date: {formatDateKeyReadable(session.originalSnapshot.issueDate)} •{' '}
                {session.originalSnapshot.departmentName}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {(session.originalSnapshot.items || []).map((it, idx) => (
                <div
                  key={`${it.itemId}-${idx}`}
                  className="flex items-center justify-between gap-2 bg-white border border-stone-200 rounded-lg px-2.5 py-1.5 text-[11px]"
                >
                  <span className="font-semibold text-stone-800 truncate">{it.itemName}</span>
                  <span className="font-mono font-bold text-[#0D2149] shrink-0 text-right">
                    {formatQty(it.quantity)} {it.unit} @ {currencySymbol}
                    {Number(it.rate || 0).toFixed(2)} ({currencySymbol}
                    {Number(it.value || 0).toFixed(2)})
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Chronological Corrections List */}
        {sortedCorrections.length === 0 ? (
          <div className="rounded-xl border border-stone-200 bg-stone-50 p-8 text-center space-y-2">
            <div className="w-10 h-10 rounded-full bg-white border border-stone-200 mx-auto flex items-center justify-center text-stone-400">
              <History className="w-5 h-5" />
            </div>
            <p className="font-bold text-stone-700">No edits recorded for this issue</p>
            <p className="text-[11px] text-stone-500 max-w-sm mx-auto">
              This Department Issued entry has never been modified since it was originally created.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {sortedCorrections.map((rec, idx) => {
              const revisionNum = sortedCorrections.length - idx;
              const deptChanged = rec.originalDepartmentId !== rec.updatedDepartmentId;
              const dateChanged = rec.originalIssueDate !== rec.updatedIssueDate;
              const notesChanged = (rec.originalNotes || '') !== (rec.updatedNotes || '');
              const isPriceOnly =
                rec.correctionType === 'PRICE_ONLY' ||
                (!rec.stockAdjusted &&
                  Array.isArray(rec.itemDeltas) &&
                  rec.itemDeltas.some(
                    (d) =>
                      Math.abs((Number(d.updatedRate) || 0) - (Number(d.originalRate) || 0)) > 0.0001
                  ));
              const hasAnyRateChange =
                Array.isArray(rec.itemDeltas) &&
                rec.itemDeltas.some(
                  (d) =>
                    Math.abs((Number(d.updatedRate) || 0) - (Number(d.originalRate) || 0)) > 0.0001
                );

              return (
                <div
                  key={rec.id}
                  id={`issue-correction-card-${rec.id}`}
                  className="rounded-xl border border-stone-200 bg-white overflow-hidden shadow-2xs"
                >
                  {/* Card Header */}
                  <div className="bg-stone-50 border-b border-stone-200 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 rounded bg-[#0D2149] text-white font-mono font-bold text-[10px]">
                        Edit #{revisionNum}
                      </span>
                      {isPriceOnly && (
                        <Badge variant="warning" size="sm">
                          Price Only — No Stock Change
                        </Badge>
                      )}
                      <span className="inline-flex items-center gap-1 font-bold text-stone-900">
                        <User className="w-3.5 h-3.5 text-[#FF5A1F]" />
                        {rec.editedByName}
                      </span>
                      <Badge variant="neutral" size="sm">
                        {rec.editedByRole.replace('_', ' ')}
                      </Badge>
                    </div>
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] text-stone-500">
                      <Clock className="w-3 h-3" />
                      {formatDateTimeInTimeZone(rec.createdAt, timezone || session.timezone)}
                    </span>
                  </div>

                  <div className="p-3.5 space-y-3">
                    {/* Correction Reason */}
                    <div className="rounded-lg bg-amber-50/70 border border-amber-200/80 px-3 py-2 text-[11px] text-amber-950">
                      <span className="font-bold uppercase tracking-wider text-[10px] text-amber-800 block mb-0.5">
                        Correction Reason
                      </span>
                      <p className="font-medium">{rec.correctionReason}</p>
                    </div>

                    {/* Metadata Changes (Department / Date / Remarks) */}
                    {(deptChanged || dateChanged || notesChanged) && (
                      <div className="flex flex-wrap gap-2 text-[11px]">
                        {deptChanged && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200">
                            <span className="text-stone-400 font-bold uppercase text-[9px] block">
                              Department Changed
                            </span>
                            <span className="font-semibold text-stone-600 line-through">
                              {rec.originalDepartmentName}
                            </span>{' '}
                            <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                            <span className="font-bold text-[#0D2149]">
                              {rec.updatedDepartmentName}
                            </span>
                          </div>
                        )}
                        {dateChanged && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200">
                            <span className="text-stone-400 font-bold uppercase text-[9px] block">
                              Issue Date Changed
                            </span>
                            <span className="font-mono text-stone-600 line-through">
                              {formatDateKeyReadable(rec.originalIssueDate)}
                            </span>{' '}
                            <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                            <span className="font-mono font-bold text-[#0D2149]">
                              {formatDateKeyReadable(rec.updatedIssueDate)}
                            </span>
                          </div>
                        )}
                        {notesChanged && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200">
                            <span className="text-stone-400 font-bold uppercase text-[9px] block">
                              Remarks Updated
                            </span>
                            <span className="text-stone-800 font-medium">
                              {rec.updatedNotes || '(Cleared)'}
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Item-Level Changes */}
                    {Array.isArray(rec.itemDeltas) && rec.itemDeltas.length > 0 && (
                      <div className="rounded-lg border border-stone-200 overflow-hidden">
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse text-[11px]">
                            <thead className="bg-stone-50 border-b border-stone-200 text-[10px] font-bold uppercase text-stone-500">
                              <tr>
                                <th className="py-1.5 px-2.5">Original Item &amp; Qty</th>
                                <th className="py-1.5 px-2.5">Updated Item &amp; Qty</th>
                                {hasAnyRateChange && (
                                  <th className="py-1.5 px-2.5 text-right">Old → New Price</th>
                                )}
                                <th className="py-1.5 px-2.5 text-right">
                                  {isPriceOnly ? 'Amount Change' : 'Qty Change'}
                                </th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-stone-100">
                              {rec.itemDeltas.map((delta, dIdx) => {
                                const rateDiff = Number(
                                  ((Number(delta.updatedRate) || 0) - (Number(delta.originalRate) || 0)).toFixed(2)
                                );
                                const valueDiff = Number(
                                  ((Number(delta.updatedValue) || 0) - (Number(delta.originalValue) || 0)).toFixed(2)
                                );
                                const changed =
                                  delta.itemChanged ||
                                  Math.abs(delta.updatedQuantity - delta.originalQuantity) > 0.0001 ||
                                  Math.abs(rateDiff) > 0.0001;
                                return (
                                  <tr key={dIdx} className={changed ? 'bg-[#FF5A1F]/[0.03]' : ''}>
                                    <td className="py-1.5 px-2.5 text-stone-600">
                                      <span className="font-semibold text-stone-800">
                                        {delta.originalItemName}
                                      </span>{' '}
                                      <span className="font-mono">
                                        ({formatQty(delta.originalQuantity)} {delta.originalUnit})
                                      </span>
                                    </td>
                                    <td className="py-1.5 px-2.5 text-stone-900">
                                      <span className="font-bold">{delta.updatedItemName}</span>{' '}
                                      <span className="font-mono font-bold">
                                        ({formatQty(delta.updatedQuantity)} {delta.updatedUnit})
                                      </span>
                                    </td>
                                    {hasAnyRateChange && (
                                      <td className="py-1.5 px-2.5 text-right font-mono whitespace-nowrap">
                                        {Math.abs(rateDiff) > 0.0001 ? (
                                          <span>
                                            <span className="text-stone-500 line-through">
                                              {currencySymbol}
                                              {Number(delta.originalRate || 0).toFixed(2)}
                                            </span>{' '}
                                            <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                                            <span className="font-bold text-[#0D2149]">
                                              {currencySymbol}
                                              {Number(delta.updatedRate || 0).toFixed(2)}
                                            </span>
                                          </span>
                                        ) : (
                                          <span className="text-stone-400">
                                            {currencySymbol}
                                            {Number(delta.updatedRate || 0).toFixed(2)}
                                          </span>
                                        )}
                                      </td>
                                    )}
                                    <td className="py-1.5 px-2.5 text-right font-mono font-bold whitespace-nowrap">
                                      {isPriceOnly ? (
                                        Math.abs(valueDiff) < 0.0001 ? (
                                          <span className="text-stone-400">Unchanged</span>
                                        ) : (
                                          <span
                                            className={
                                              valueDiff > 0 ? 'text-amber-700' : 'text-emerald-700'
                                            }
                                          >
                                            {valueDiff > 0 ? '+' : '-'}
                                            {currencySymbol}
                                            {Math.abs(valueDiff).toFixed(2)}
                                          </span>
                                        )
                                      ) : delta.itemChanged ? (
                                        <Badge variant="warning" size="sm">
                                          Swapped
                                        </Badge>
                                      ) : delta.quantityDelta === 0 ? (
                                        <span className="text-stone-400">Unchanged</span>
                                      ) : (
                                        <span
                                          className={
                                            delta.quantityDelta < 0
                                              ? 'text-emerald-700'
                                              : 'text-amber-700'
                                          }
                                        >
                                          {delta.quantityDelta > 0 ? '+' : ''}
                                          {formatQty(delta.quantityDelta)} {delta.updatedUnit}
                                        </span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        {Math.abs(
                          (Number(rec.updatedTotalValue) || 0) -
                            (Number(rec.originalTotalValue) || 0)
                        ) > 0.0001 && (
                          <div className="bg-stone-50 border-t border-stone-200 px-2.5 py-1.5 flex items-center justify-between text-[11px] font-mono">
                            <span className="text-stone-500 font-sans font-semibold">
                              Total Issued Value
                            </span>
                            <span>
                              <span className="text-stone-500 line-through">
                                {currencySymbol}
                                {Number(rec.originalTotalValue || 0).toFixed(2)}
                              </span>{' '}
                              <ArrowRight className="w-3 h-3 inline text-[#FF5A1F]" />{' '}
                              <span className="font-extrabold text-[#0D2149]">
                                {currencySymbol}
                                {Number(rec.updatedTotalValue || 0).toFixed(2)}
                              </span>
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Exact Store Stock Ledger Adjustments */}
                    {Array.isArray(rec.stockAdjustments) && rec.stockAdjustments.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-stone-500 block">
                          Store Stock Ledger Adjustments
                        </span>
                        <div className="grid grid-cols-1 gap-1.5">
                          {rec.stockAdjustments.map((adj, aIdx) => (
                            <div
                              key={`${adj.itemId}-${aIdx}`}
                              className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200 text-[11px]"
                            >
                              <span className="font-bold text-stone-900">{adj.itemName}</span>
                              <div className="flex items-center gap-2 font-mono">
                                <span
                                  className={`font-extrabold ${
                                    adj.stockDelta > 0 ? 'text-emerald-700' : 'text-[#FF5A1F]'
                                  }`}
                                >
                                  {adj.stockDelta > 0
                                    ? `+${formatQty(adj.stockDelta)} ${adj.unit} Returned`
                                    : `-${formatQty(Math.abs(adj.stockDelta))} ${adj.unit} Deducted`}
                                </span>
                                <span className="text-stone-500">
                                  ({formatQty(adj.previousStock)} → {formatQty(adj.newStock)}{' '}
                                  {adj.unit})
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Warnings Logged at Edit Time */}
                    {Array.isArray(rec.warningReasons) && rec.warningReasons.length > 0 && (
                      <div className="text-[10px] text-amber-800 flex items-start gap-1.5 bg-amber-50/50 rounded-lg px-2.5 py-1.5 border border-amber-200/60">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                        <span>Reviewed warning(s): {rec.warningReasons.join(' | ')}</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Footer */}
        <div className="pt-3 border-t border-stone-100 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-[#0D2149] hover:bg-[#153168] text-white text-xs font-bold"
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
};
