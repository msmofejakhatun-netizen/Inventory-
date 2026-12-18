import React, { useEffect, useState } from 'react';
import { AlertTriangle, Trash2, X } from 'lucide-react';
import { BILL_VERIFICATION_REMOVAL_REASONS } from '../../utils/billVerification';

interface ReceiveBillRemoveConfirmModalProps {
  isOpen: boolean;
  itemName: string;
  unit: string;
  orderedQty: number;
  newlyReceivedQty: number;
  isAddedDuringVerification: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}

export const ReceiveBillRemoveConfirmModal: React.FC<ReceiveBillRemoveConfirmModalProps> = ({
  isOpen,
  itemName,
  unit,
  orderedQty,
  newlyReceivedQty,
  isAddedDuringVerification,
  onClose,
  onConfirm,
}) => {
  const [selectedReason, setSelectedReason] = useState<string>(BILL_VERIFICATION_REMOVAL_REASONS[0]);
  const [customReason, setCustomReason] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedReason(BILL_VERIFICATION_REMOVAL_REASONS[0]);
    setCustomReason('');
    setErrorMsg(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleConfirm = () => {
    const finalReason =
      selectedReason === 'Other'
        ? customReason.trim()
        : customReason.trim()
        ? `${selectedReason} — ${customReason.trim()}`
        : selectedReason;

    if (!finalReason.trim()) {
      setErrorMsg('Please enter a removal reason.');
      return;
    }
    onConfirm(finalReason.trim());
  };

  return (
    <div
      id="receive-bill-remove-confirm-modal"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-stone-950/60 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-stone-200 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-rose-100 bg-rose-50/70 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="p-2 rounded-lg bg-rose-100 text-rose-700 shrink-0">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-stone-900">
                Remove Item from Bill Verification
              </h3>
              <p className="text-xs text-rose-900 font-semibold mt-0.5">
                Are you sure you want to remove this item from the supplier bill verification?
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-stone-400 hover:text-stone-700 hover:bg-rose-100/70"
            aria-label="Close confirmation modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs">
          {errorMsg && (
            <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-medium">
              {errorMsg}
            </div>
          )}

          {/* Target Item Summary */}
          <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-stone-900 text-sm">{itemName}</span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-stone-200 text-stone-700">
                {isAddedDuringVerification ? 'Added Verification Item' : 'Original PO Item'}
              </span>
            </div>
            <div className="text-[11px] text-stone-600 font-mono">
              {!isAddedDuringVerification && (
                <span>
                  PO Ordered: {orderedQty} {unit} ·{' '}
                </span>
              )}
              <span>
                Current Bill Qty: {newlyReceivedQty} {unit} → <strong>0 {unit}</strong>
              </span>
            </div>
          </div>

          {/* Non-destructive guarantee */}
          <p className="text-[11px] text-stone-600 leading-relaxed">
            {isAddedDuringVerification
              ? 'This added verification line will be excluded from the supplier bill total and stock updates, and logged in the verification audit history.'
              : 'Original PO item & estimates remain preserved intact. Received qty will be set to 0, zero stock will be added, and you can restore this item anytime before confirming.'}
          </p>

          {/* Removal Reason Selector */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-stone-700">
              Reason for Removal *
            </label>
            <div className="flex flex-wrap gap-1.5">
              {BILL_VERIFICATION_REMOVAL_REASONS.map((reason) => {
                const active = selectedReason === reason;
                return (
                  <button
                    key={reason}
                    type="button"
                    onClick={() => {
                      setSelectedReason(reason);
                      setErrorMsg(null);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                      active
                        ? 'bg-rose-600 text-white border-rose-600 shadow-2xs'
                        : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-50'
                    }`}
                  >
                    {reason}
                  </button>
                );
              })}
            </div>
            <input
              id="receive-remove-custom-reason"
              type="text"
              maxLength={200}
              value={customReason}
              onChange={(e) => {
                setCustomReason(e.target.value);
                setErrorMsg(null);
              }}
              placeholder={
                selectedReason === 'Other'
                  ? 'Enter specific removal reason (required)...'
                  : 'Optional additional note for audit trail...'
              }
              className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-rose-500"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-stone-100 bg-stone-50 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-200/70 rounded-lg"
          >
            Cancel
          </button>
          <button
            id="receive-remove-confirm-btn"
            type="button"
            onClick={handleConfirm}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white shadow-2xs transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Remove from Bill
          </button>
        </div>
      </div>
    </div>
  );
};
