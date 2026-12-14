import React from 'react';
import {
  GST_QUICK_RATES,
  type ComputedDocumentTotals,
  type ComputedTaxDiscountLine,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from '../../utils/purchaseTaxDiscount';

interface SupplyTypeSelectorProps {
  value: GstSupplyType;
  onChange: (next: GstSupplyType) => void;
  disabled?: boolean;
  compact?: boolean;
  idPrefix?: string;
}

export const SupplyTypeSelector: React.FC<SupplyTypeSelectorProps> = ({
  value,
  onChange,
  disabled = false,
  compact = false,
  idPrefix = 'gst-supply-type',
}) => {
  return (
    <div
      className={`inline-flex rounded-lg border border-stone-200 bg-stone-100/80 p-0.5 ${
        disabled ? 'opacity-60 pointer-events-none' : ''
      }`}
      role="radiogroup"
      aria-label="GST Supply Type"
    >
      <button
        id={`${idPrefix}-intra`}
        type="button"
        disabled={disabled}
        onClick={() => onChange('INTRA_STATE')}
        className={`${
          compact ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'
        } rounded-md font-semibold transition-colors whitespace-nowrap ${
          value === 'INTRA_STATE'
            ? 'bg-white text-stone-900 shadow-2xs border border-stone-200'
            : 'text-stone-600 hover:text-stone-900'
        }`}
      >
        Intra-State (CGST + SGST)
      </button>
      <button
        id={`${idPrefix}-inter`}
        type="button"
        disabled={disabled}
        onClick={() => onChange('INTER_STATE')}
        className={`${
          compact ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'
        } rounded-md font-semibold transition-colors whitespace-nowrap ${
          value === 'INTER_STATE'
            ? 'bg-white text-stone-900 shadow-2xs border border-stone-200'
            : 'text-stone-600 hover:text-stone-900'
        }`}
      >
        Inter-State (IGST)
      </button>
    </div>
  );
};

export interface ItemTaxDiscountControlValues {
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
}

interface ItemTaxDiscountControlsProps {
  values: ItemTaxDiscountControlValues;
  computed: ComputedTaxDiscountLine;
  supplyType: GstSupplyType;
  currencySymbol?: string;
  disabled?: boolean;
  idPrefix?: string;
  onChange: (patch: Partial<ItemTaxDiscountControlValues>) => void;
}

export const ItemTaxDiscountControls: React.FC<ItemTaxDiscountControlsProps> = ({
  values,
  computed,
  supplyType,
  currencySymbol = '₹',
  disabled = false,
  idPrefix = 'item-tax-disc',
  onChange,
}) => {
  return (
    <div className="rounded-lg border border-stone-200/90 bg-stone-50/70 p-2.5 space-y-2 text-xs">
      {/* Row 1: Toggles + HSN/SAC + Quick Inputs */}
      <div className="flex flex-wrap items-center gap-2.5">
        {/* Discount Toggle + Type + Input */}
        <div className="flex flex-wrap items-center gap-1.5">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-semibold text-stone-700">
            <input
              id={`${idPrefix}-disc-toggle`}
              type="checkbox"
              disabled={disabled}
              checked={values.discountEnabled}
              onChange={(e) =>
                onChange({
                  discountEnabled: e.target.checked,
                  ...(e.target.checked ? {} : { discountValue: 0 }),
                })
              }
              className="h-3.5 w-3.5 rounded border-stone-300 text-amber-600 focus:ring-amber-500"
            />
            <span>Discount</span>
          </label>

          {values.discountEnabled && (
            <div className="inline-flex items-center gap-1">
              <div className="inline-flex rounded-md border border-stone-300 bg-white overflow-hidden">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange({ discountType: 'PERCENT' })}
                  className={`px-2 py-1 text-[11px] font-bold ${
                    values.discountType === 'PERCENT'
                      ? 'bg-amber-600 text-white'
                      : 'text-stone-600 hover:bg-stone-100'
                  }`}
                >
                  %
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange({ discountType: 'FIXED' })}
                  className={`px-2 py-1 text-[11px] font-bold ${
                    values.discountType === 'FIXED'
                      ? 'bg-amber-600 text-white'
                      : 'text-stone-600 hover:bg-stone-100'
                  }`}
                >
                  {currencySymbol}
                </button>
              </div>
              <input
                id={`${idPrefix}-disc-value`}
                type="number"
                inputMode="decimal"
                min={0}
                max={values.discountType === 'PERCENT' ? 100 : undefined}
                step="any"
                disabled={disabled}
                placeholder={values.discountType === 'PERCENT' ? 'e.g. 4.76' : '0.00'}
                value={values.discountValue === 0 ? '' : values.discountValue}
                onChange={(e) => {
                  const raw = e.target.value;
                  const parsed = raw === '' ? 0 : Math.max(0, Number(raw) || 0);
                  onChange({
                    discountValue:
                      values.discountType === 'PERCENT' ? Math.min(100, parsed) : parsed,
                  });
                }}
                className="w-20 px-2 py-1 text-xs font-mono font-bold text-right border border-stone-300 rounded-md bg-white text-stone-900 focus:outline-none focus:border-amber-600 disabled:bg-stone-100"
              />
            </div>
          )}
        </div>

        <span className="hidden sm:inline text-stone-300">|</span>

        {/* GST Toggle + Percentage Input */}
        <div className="flex flex-wrap items-center gap-1.5">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-semibold text-stone-700">
            <input
              id={`${idPrefix}-gst-toggle`}
              type="checkbox"
              disabled={disabled}
              checked={values.gstEnabled}
              onChange={(e) =>
                onChange({
                  gstEnabled: e.target.checked,
                  ...(e.target.checked ? {} : { gstPercent: 0 }),
                })
              }
              className="h-3.5 w-3.5 rounded border-stone-300 text-teal-600 focus:ring-teal-500"
            />
            <span>GST</span>
          </label>

          {values.gstEnabled && (
            <div className="inline-flex items-center gap-1">
              <input
                id={`${idPrefix}-gst-percent`}
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step="any"
                disabled={disabled}
                placeholder="GST %"
                value={values.gstPercent === 0 ? '0' : values.gstPercent}
                onChange={(e) => {
                  const raw = e.target.value;
                  const parsed = raw === '' ? 0 : Math.max(0, Math.min(100, Number(raw) || 0));
                  onChange({ gstPercent: parsed });
                }}
                className="w-16 px-2 py-1 text-xs font-mono font-bold text-right border border-stone-300 rounded-md bg-white text-stone-900 focus:outline-none focus:border-teal-600 disabled:bg-stone-100"
              />
              <span className="text-[11px] font-semibold text-stone-500">%</span>
            </div>
          )}
        </div>

        <span className="hidden sm:inline text-stone-300">|</span>

        {/* HSN / SAC Field */}
        <div className="inline-flex items-center gap-1.5">
          <label
            htmlFor={`${idPrefix}-hsn`}
            className="text-[11px] font-semibold text-stone-500 whitespace-nowrap"
          >
            HSN/SAC:
          </label>
          <input
            id={`${idPrefix}-hsn`}
            type="text"
            maxLength={20}
            disabled={disabled}
            placeholder="Optional"
            value={values.hsnSac}
            onChange={(e) => onChange({ hsnSac: e.target.value })}
            className="w-24 px-2 py-1 text-[11px] font-mono border border-stone-300 rounded-md bg-white text-stone-800 placeholder:text-stone-400 focus:outline-none focus:border-stone-500 disabled:bg-stone-100"
          />
        </div>
      </div>

      {/* Row 2: Quick GST Rate Chips (when GST enabled) */}
      {values.gstEnabled && !disabled && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10px] font-bold uppercase text-stone-500 mr-1">
            Quick GST:
          </span>
          {GST_QUICK_RATES.map((rate) => {
            const isActive = Math.abs((Number(values.gstPercent) || 0) - rate) < 0.001;
            return (
              <button
                key={rate}
                type="button"
                onClick={() => onChange({ gstEnabled: true, gstPercent: rate })}
                className={`px-2 py-0.5 rounded text-[11px] font-mono font-semibold border transition-colors ${
                  isActive
                    ? 'bg-teal-700 text-white border-teal-700'
                    : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'
                }`}
              >
                {rate}%
              </button>
            );
          })}
        </div>
      )}

      {/* Row 3: Live Item Calculation Strip */}
      <div className="pt-1.5 border-t border-stone-200/80 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-stone-600">
          <span>
            Gross: <strong className="text-stone-800">{currencySymbol}{computed.grossAmount.toFixed(2)}</strong>
          </span>
          {computed.discountAmount > 0 && (
            <span className="text-amber-800">
              Disc: <strong>-{currencySymbol}{computed.discountAmount.toFixed(2)}</strong>
            </span>
          )}
          <span>
            Taxable: <strong className="text-stone-900">{currencySymbol}{computed.taxableAmount.toFixed(2)}</strong>
          </span>
          {computed.gstEnabled && computed.gstAmount > 0 ? (
            supplyType === 'INTER_STATE' ? (
              <span className="text-teal-800">
                IGST ({computed.igstPercent}%): <strong>{currencySymbol}{computed.igstAmount.toFixed(2)}</strong>
              </span>
            ) : (
              <span className="text-teal-800">
                CGST ({computed.cgstPercent}%): <strong>{currencySymbol}{computed.cgstAmount.toFixed(2)}</strong>
                {' + '}
                SGST ({computed.sgstPercent}%): <strong>{currencySymbol}{computed.sgstAmount.toFixed(2)}</strong>
              </span>
            )
          ) : (
            <span className="text-stone-400">GST: {currencySymbol}0.00</span>
          )}
        </div>

        <div className="font-bold text-stone-900">
          Final: {currencySymbol}{computed.finalAmount.toFixed(2)}
        </div>
      </div>
    </div>
  );
};

interface PurchaseTotalsSummaryCardProps {
  title?: string;
  subtitle?: string;
  finalTotalLabel?: string;
  totals: ComputedDocumentTotals;
  currencySymbol?: string;
  editableRoundOff?: boolean;
  onRoundOffModeChange?: (mode: RoundOffMode) => void;
  onManualRoundOffChange?: (value: number) => void;
  extraTopRows?: Array<{ label: string; value: string; tone?: 'default' | 'emerald' | 'amber' | 'rose' }>;
  className?: string;
}

export const PurchaseTotalsSummaryCard: React.FC<PurchaseTotalsSummaryCardProps> = ({
  title = 'Bill Summary',
  subtitle,
  finalTotalLabel = 'Final Total',
  totals,
  currencySymbol = '₹',
  editableRoundOff = false,
  onRoundOffModeChange,
  onManualRoundOffChange,
  extraTopRows,
  className = '',
}) => {
  const fmt = (n: number) =>
    `${currencySymbol}${(Number(n) || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  return (
    <div
      className={`rounded-xl border border-stone-200 bg-stone-50/90 p-3.5 sm:p-4 space-y-2 text-xs ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-stone-200">
        <div>
          <h4 className="font-bold text-stone-900 text-xs sm:text-sm">{title}</h4>
          {subtitle && <p className="text-[11px] text-stone-500">{subtitle}</p>}
        </div>
        <span className="text-[11px] font-semibold text-stone-600 font-mono tabular-nums">
          Total Qty: {totals.totalQuantity}
        </span>
      </div>

      <div className="space-y-1.5 font-mono tabular-nums">
        {extraTopRows?.map((row, idx) => (
          <div
            key={idx}
            className={`flex items-center justify-between gap-2 ${
              row.tone === 'emerald'
                ? 'text-emerald-800'
                : row.tone === 'amber'
                ? 'text-amber-800'
                : row.tone === 'rose'
                ? 'text-rose-700'
                : 'text-stone-600'
            }`}
          >
            <span className="font-sans">{row.label}</span>
            <span className="font-semibold">{row.value}</span>
          </div>
        ))}

        <div className="flex items-center justify-between gap-2 text-stone-600">
          <span className="font-sans">Gross Subtotal</span>
          <span>{fmt(totals.grossSubtotal)}</span>
        </div>

        <div className="flex items-center justify-between gap-2 text-amber-800">
          <span className="font-sans">Total Discount</span>
          <span>
            {totals.totalDiscount > 0 ? `-${fmt(totals.totalDiscount)}` : fmt(0)}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-stone-800 font-semibold">
          <span className="font-sans">Taxable Value</span>
          <span>{fmt(totals.taxableValue)}</span>
        </div>

        {totals.supplyType === 'INTER_STATE' ? (
          <div className="flex items-center justify-between gap-2 text-teal-800">
            <span className="font-sans">Total IGST</span>
            <span>{fmt(totals.igstTotal)}</span>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 text-teal-800">
              <span className="font-sans">Total CGST</span>
              <span>{fmt(totals.cgstTotal)}</span>
            </div>
            <div className="flex items-center justify-between gap-2 text-teal-800">
              <span className="font-sans">Total SGST</span>
              <span>{fmt(totals.sgstTotal)}</span>
            </div>
          </>
        )}

        {/* Round Off Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-stone-600 pt-1">
          <div className="flex items-center gap-2 font-sans">
            <span>Round Off</span>
            {editableRoundOff && onRoundOffModeChange && (
              <div className="inline-flex rounded border border-stone-300 bg-white overflow-hidden text-[10px] font-bold">
                {(['AUTO', 'MANUAL', 'NONE'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onRoundOffModeChange(mode)}
                    className={`px-1.5 py-0.5 ${
                      totals.roundOffMode === mode
                        ? 'bg-stone-900 text-white'
                        : 'text-stone-600 hover:bg-stone-100'
                    }`}
                  >
                    {mode === 'AUTO' ? 'Auto' : mode === 'MANUAL' ? 'Manual' : 'Off'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {editableRoundOff && totals.roundOffMode === 'MANUAL' && onManualRoundOffChange ? (
            <input
              type="number"
              step="0.01"
              min={-100}
              max={100}
              value={totals.roundOff}
              onChange={(e) => onManualRoundOffChange(Number(e.target.value) || 0)}
              className="w-24 px-2 py-0.5 text-xs font-mono font-bold text-right border border-stone-300 rounded bg-white text-stone-900"
            />
          ) : (
            <span>
              {totals.roundOff > 0 ? '+' : totals.roundOff < 0 ? '-' : ''}
              {fmt(Math.abs(totals.roundOff))}
            </span>
          )}
        </div>

        {/* Final Total */}
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-stone-300 text-sm font-bold text-stone-950">
          <span className="font-sans">{finalTotalLabel}</span>
          <span>{fmt(totals.finalTotal)}</span>
        </div>
      </div>
    </div>
  );
};
